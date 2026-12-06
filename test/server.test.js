import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, fetchModels } from '../server.js';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function waitForRun(base, id) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { run } = await fetch(`${base}/api/runs/${id}`).then((response) => response.json());
    if (!['running', 'cancelling', 'queued'].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Mission did not finish in time.');
}

function mockOllama({ delay = 0 } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'test-model:latest', details: { parameter_size: '8B' } }] }));
    }
    if (req.url === '/api/chat' && req.method === 'POST') {
      let raw = '';
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      requests.push(body);
      const answer = body.messages[0].content.includes('Coordinator') ? `Synthesis ${requests.length}` : `Answer ${requests.length}`;
      return setTimeout(() => {
        if (!res.destroyed) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: { content: answer }, prompt_eval_count: 10, eval_count: 5, total_duration: 2_000_000, load_duration: 250_000, eval_duration: 1_000_000 })); }
      }, delay);
    }
    res.writeHead(404).end();
  });
  return { server, requests };
}

test('mission runs three preset roles, synthesizes, supports follow-up, and saves history', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const ollama = mockOllama();
  const ollamaUrl = await listen(ollama.server);
  const app = createServer({ stateDir });
  const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.server.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });

  const savedSettings = await fetch(`${appUrl}/api/settings`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: ollamaUrl, model: 'test-model:latest', timeoutSeconds: 60 })
  }).then((r) => r.json());
  assert.equal(savedSettings.endpoint, ollamaUrl);
  const models = await fetch(`${appUrl}/api/models`).then((r) => r.json());
  assert.equal(models.models[0].id, 'test-model:latest');
  const presets = await fetch(`${appUrl}/api/presets`).then((r) => r.json());
  assert.deepEqual(presets.presets.map((preset) => preset.id), ['general', 'coding', 'troubleshoot', 'research']);

  const response = await fetch(`${appUrl}/api/runs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'Build a small test feature.', preset: 'coding', model: 'test-model:latest', models: { architect: 'planner:latest', builder: 'coder:latest', reviewer: 'critic:latest' } })
  });
  assert.equal(response.status, 202);
  const { run: started } = await response.json();
  const first = await waitForRun(appUrl, started.id);
  assert.equal(first.status, 'complete');
  assert.equal(first.preset, 'coding');
  assert.equal(first.agents.length, 3);
  assert.equal(first.rounds[0].coordinator.status, 'complete');
  assert.equal(first.agents[0].metrics.promptTokens, 10);
  assert.equal(first.agents[0].metrics.outputTokens, 5);
  assert.equal(first.agents[0].metrics.totalDurationMs, 2);
  assert.equal(ollama.requests.length, 4);
  assert.match(first.agents.map((agent) => agent.name).join(' '), /Planner Builder Tester/);
  assert.deepEqual(new Set(ollama.requests.slice(0, 3).map((request) => request.model)), new Set(['planner:latest', 'coder:latest', 'critic:latest']));

  const followup = await fetch(`${appUrl}/api/runs/${first.id}/follow-up`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'Now identify the smallest safe first implementation.' })
  });
  assert.equal(followup.status, 202);
  const second = await waitForRun(appUrl, first.id);
  assert.equal(second.status, 'complete');
  assert.equal(second.rounds.length, 2);
  assert.match(second.rounds[1].prompt, /Previous coordinator summary/);
  assert.equal(ollama.requests.length, 8);

  const history = await fetch(`${appUrl}/api/runs`).then((r) => r.json());
  assert.equal(history.runs.length, 1);
  assert.equal(history.runs[0].rounds.length, 2);
  await fetch(`${appUrl}/api/runs`, { method: 'DELETE' });
  const empty = await fetch(`${appUrl}/api/runs`).then((r) => r.json());
  assert.equal(empty.runs.length, 0);
});

test('mission can be cancelled while agents are working', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const ollama = mockOllama({ delay: 100 });
  const ollamaUrl = await listen(ollama.server);
  const app = createServer({ stateDir });
  const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.server.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const started = await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: 'Cancel this test.', model: 'test-model' }) }).then((r) => r.json());
  const cancel = await fetch(`${appUrl}/api/runs/${started.run.id}/cancel`, { method: 'POST' });
  assert.equal(cancel.status, 200);
  const final = await waitForRun(appUrl, started.run.id);
  assert.equal(final.status, 'cancelled');
  assert.equal(final.rounds[0].coordinator.status, 'cancelled');
});

test('duplicate active mission submission reuses the existing run', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const ollama = mockOllama({ delay: 100 });
  const ollamaUrl = await listen(ollama.server);
  const app = createServer({ stateDir });
  const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.server.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const payload = JSON.stringify({ task: 'Do this once.', model: 'test-model' });
  const first = await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload }).then(r => r.json());
  const second = await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload }).then(r => r.json());
  assert.equal(second.deduplicated, true);
  assert.equal(second.run.id, first.run.id);
  await waitForRun(appUrl, first.run.id);
  assert.equal(ollama.requests.length, 4);
});

test('launch beyond the worker pool queues instead of starting, then runs', async (t) => {
  const previous = process.env.MAX_CONCURRENT_ROUNDS;
  process.env.MAX_CONCURRENT_ROUNDS = '1';
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const ollama = mockOllama({ delay: 60 });
  const ollamaUrl = await listen(ollama.server);
  const app = createServer({ stateDir });
  const appUrl = await listen(app);
  t.after(async () => {
    if (previous === undefined) delete process.env.MAX_CONCURRENT_ROUNDS;
    else process.env.MAX_CONCURRENT_ROUNDS = previous;
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.server.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const launch = (task) => fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task, model: 'test-model' }) }).then((r) => r.json());
  const first = await launch('First mission.');
  const second = await launch('Second mission.');
  assert.equal(second.run.status, 'queued');
  assert.equal(second.run.rounds[0].queue.state, 'queued');
  // A queued mission must not have consumed any model call yet.
  const afterBoth = ollama.requests.length;
  assert.ok(afterBoth <= 4, `queued mission started early (${afterBoth} calls)`);
  const finishedSecond = await waitForRun(appUrl, second.run.id);
  assert.equal(finishedSecond.status, 'complete');
  assert.equal(finishedSecond.rounds[0].queue.state, 'running');
  const finishedFirst = await waitForRun(appUrl, first.run.id);
  assert.equal(finishedFirst.status, 'complete');
});

test('cancelling a queued mission does not start it', async (t) => {
  const previous = process.env.MAX_CONCURRENT_ROUNDS;
  process.env.MAX_CONCURRENT_ROUNDS = '1';
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const ollama = mockOllama({ delay: 80 });
  const ollamaUrl = await listen(ollama.server);
  const app = createServer({ stateDir });
  const appUrl = await listen(app);
  t.after(async () => {
    if (previous === undefined) delete process.env.MAX_CONCURRENT_ROUNDS;
    else process.env.MAX_CONCURRENT_ROUNDS = previous;
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.server.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const launch = (task) => fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task, model: 'test-model' }) }).then((r) => r.json());
  const first = await launch('Blocker mission.');
  const second = await launch('Should be cancelled while queued.');
  assert.equal(second.run.status, 'queued');
  const cancel = await fetch(`${appUrl}/api/runs/${second.run.id}/cancel`, { method: 'POST' }).then((r) => r.json());
  assert.equal(cancel.run.status, 'cancelled');
  await waitForRun(appUrl, first.run.id);
  const afterFirst = ollama.requests.length;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(ollama.requests.length, afterFirst, 'cancelled mission still made calls');
});

test('transient model errors are retried and recover', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  let calls = 0;
  const ollama = http.createServer(async (req, res) => {
    if (req.url === '/api/chat') {
      calls += 1;
      if (calls === 1) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'warming up' })); }
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ message: { content: 'Recovered answer' } }));
    }
    if (req.url === '/api/tags') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [{ name: 'test-model' }] })); }
    res.writeHead(404).end();
  });
  const ollamaUrl = await listen(ollama);
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise(resolve => app.close(resolve)), new Promise(resolve => ollama.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const started = await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: 'Recover transiently.', model: 'test-model' }) }).then(r => r.json());
  const run = await waitForRun(appUrl, started.run.id);
  assert.equal(run.status, 'complete');
  assert.equal(calls, 5);
  assert.ok(run.agents.some(agent => agent.metrics.attempts === 2));
});

test('oversized model answers fail safely without retry amplification', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  let calls = 0;
  const ollama = http.createServer((req, res) => {
    if (req.url === '/api/chat') {
      calls += 1; res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ message: { content: 'x'.repeat(64_001) } }));
    }
    res.statusCode = 404; res.end('{}');
  });
  const ollamaUrl = await listen(ollama);
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise(resolve => app.close(resolve)), new Promise(resolve => ollama.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const started = await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: 'Bound this output.', model: 'test-model' }) }).then(r => r.json());
  const run = await waitForRun(appUrl, started.run.id);
  assert.equal(run.status, 'partial');
  assert.ok(run.agents.every(agent => agent.status === 'error'));
  assert.ok(run.agents.every(agent => /64,000 byte safety limit/.test(agent.answer)));
  assert.equal(calls, 4);
});

test('a dead endpoint opens the circuit instead of hammering every role', async (t) => {
  const previousThreshold = process.env.CIRCUIT_FAILURES;
  const previousCooldown = process.env.CIRCUIT_COOLDOWN_MS;
  process.env.CIRCUIT_FAILURES = '2';
  process.env.CIRCUIT_COOLDOWN_MS = '30000';
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  let calls = 0;
  const ollama = http.createServer((req, res) => {
    if (req.url === '/api/chat') {
      calls += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'upstream down' }));
    }
    res.statusCode = 404; res.end('{}');
  });
  const ollamaUrl = await listen(ollama);
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  t.after(async () => {
    for (const [key, value] of [['CIRCUIT_FAILURES', previousThreshold], ['CIRCUIT_COOLDOWN_MS', previousCooldown]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const launch = (task) => fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task, model: 'test-model' }) }).then((r) => r.json());
  const first = await launch('Dead endpoint test.');
  const firstRun = await waitForRun(appUrl, first.run.id);
  assert.ok(firstRun.agents.every((agent) => /upstream down|paused/.test(agent.answer)));
  const afterFirst = calls;
  assert.ok(afterFirst >= 3, 'expected the first mission to attempt each role');
  const second = await launch('Second mission against the dead endpoint.');
  const secondRun = await waitForRun(appUrl, second.run.id);
  assert.ok(secondRun.agents.some((agent) => /Endpoint paused/.test(agent.answer)), 'circuit did not open');
  // The open circuit must reject without further network retries.
  assert.ok(calls - afterFirst < afterFirst, `circuit allowed ${calls - afterFirst} more calls`);
});

test('a mission stops spending when its token budget is reached', async (t) => {
  const previous = process.env.MISSION_TOKEN_BUDGET;
  process.env.MISSION_TOKEN_BUDGET = '10';
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const ollama = mockOllama();
  // mockOllama reports 15 tokens per call (10 prompt + 5 output).
  const ollamaUrl = await listen(ollama.server);
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  t.after(async () => {
    if (previous === undefined) delete process.env.MISSION_TOKEN_BUDGET;
    else process.env.MISSION_TOKEN_BUDGET = previous;
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.server.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const started = await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: 'Budget test.', model: 'test-model' }) }).then((r) => r.json());
  const run = await waitForRun(appUrl, started.run.id);
  assert.match(run.budgetStopped || '', /token budget reached/i);
  // Roles race in parallel, so a budget smaller than one call's cost stops the
  // remainder before the coordinator; either way no call exceeds the budget.
  assert.ok(ollama.requests.length >= 1 && ollama.requests.length <= 3, `unexpected call count ${ollama.requests.length}`);
  assert.equal(run.coordinator.status, 'error');
  assert.match(run.coordinator.answer, /token budget reached/i);
});

test('restart interruption state is persisted to disk', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const run = { id: '12345678-1234-1234-1234-123456789abc', task: 'unfinished', status: 'running', rounds: [] };
  await writeFile(path.join(stateDir, 'runs.json'), JSON.stringify([run]));
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  const loaded = await fetch(`${appUrl}/api/runs`).then(r => r.json());
  assert.equal(loaded.runs[0].status, 'interrupted');
  await new Promise(resolve => setTimeout(resolve, 20));
  const disk = JSON.parse(await readFile(path.join(stateDir, 'runs.json'), 'utf8'));
  assert.equal(disk[0].status, 'interrupted');
  await new Promise(resolve => app.close(resolve));
});

test('resume re-runs only unfinished roles and preserves completed answers', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const ollama = mockOllama();
  const ollamaUrl = await listen(ollama.server);
  const app = createServer({ stateDir });
  const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.server.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const interrupted = {
    id: '12345678-1234-1234-1234-123456789abc', task: 'Resume me.', model: 'test-model',
    models: { architect: 'test-model', builder: 'test-model', reviewer: 'test-model' },
    preset: 'general', status: 'interrupted', createdAt: new Date().toISOString(),
    agents: [], coordinator: null,
    rounds: [{
      number: 1, prompt: 'Resume me.', status: 'interrupted',
      agents: [
        { id: 'architect', name: 'Architect', model: 'test-model', status: 'complete', answer: 'Architect already done.' },
        { id: 'builder', name: 'Builder', model: 'test-model', status: 'interrupted', answer: '' },
        { id: 'reviewer', name: 'Reviewer', model: 'test-model', status: 'interrupted', answer: '' },
      ],
      coordinator: null,
    }],
  };
  await writeFile(path.join(stateDir, 'runs.json'), JSON.stringify([interrupted]));
  const before = ollama.requests.length;
  const resumed = await fetch(`${appUrl}/api/runs/${interrupted.id}/resume`, { method: 'POST' }).then((r) => r.json());
  assert.ok(['running', 'complete'].includes(resumed.run.status));
  const final = await waitForRun(appUrl, interrupted.id);
  assert.equal(final.status, 'complete');
  assert.equal(final.rounds[0].agents[0].answer, 'Architect already done.');
  assert.ok(final.rounds[0].agents.slice(1).every((agent) => agent.status === 'complete'));
  // Two roles + coordinator = three calls, not the full crew.
  assert.equal(ollama.requests.length - before, 3);
  assert.equal(final.rounds[0].resumeCount, 1);
});

test('resume is rejected for a completed mission', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const ollama = mockOllama();
  const ollamaUrl = await listen(ollama.server);
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.server.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const started = await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: 'Already done.', model: 'test-model' }) }).then((r) => r.json());
  await waitForRun(appUrl, started.run.id);
  const before = ollama.requests.length;
  const response = await fetch(`${appUrl}/api/runs/${started.run.id}/resume`, { method: 'POST' });
  assert.equal(response.status, 409);
  assert.equal(ollama.requests.length, before);
});

test('clearing history during an active mission does not resurrect it', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const ollama = mockOllama({ delay: 100 }); const ollamaUrl = await listen(ollama.server);
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise((resolve) => app.close(resolve)), new Promise((resolve) => ollama.server.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: 'Clear this active mission.', model: 'test-model' }) });
  await fetch(`${appUrl}/api/runs`, { method: 'DELETE' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const history = await fetch(`${appUrl}/api/runs`).then((response) => response.json());
  assert.equal(history.runs.length, 0);
});

test('rejects invalid endpoint schemes and empty missions', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  t.after(async () => { await new Promise((resolve) => app.close(resolve)); await rm(stateDir, { recursive: true, force: true }); });
  const badSettings = await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'file:///etc/passwd' }) });
  assert.equal(badSettings.status, 400);
  const emptyMission = await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: '', model: 'anything' }) });
  assert.equal(emptyMission.status, 400);
});

test('connection probe reports endpoint and API, including OpenAI-compatible fallback', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  const mock = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'cloud-model' }] }));
    res.statusCode = 404; res.end('{}');
  });
  const ollamaUrl = await listen(mock);
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise(resolve => app.close(resolve)), new Promise(resolve => mock.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  const probe = await fetch(appUrl + '/api/models', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: ollamaUrl })
  });
  assert.equal(probe.status, 200);
  const found = await probe.json();
  assert.equal(found.endpoint, ollamaUrl);
  assert.equal(found.api, '/v1/models');
  assert.equal(found.models[0].id, 'cloud-model');
  const bad = await fetch(appUrl + '/api/models', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'http://127.0.0.1:1' })
  });
  assert.equal(bad.status, 502);
  const details = await bad.json();
  assert.match(details.error, /127\.0\.0\.1:1/);
  assert.match(details.error, /No models discovered/);
});

test('a hung Ollama discovery route does not block compatible fallback', async t => {
  const mock = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') {
      const timer = setTimeout(() => { if (!res.destroyed) res.end(JSON.stringify({ models: [] })); }, 200);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fallback-model' }] }));
    res.statusCode = 404; res.end('{}');
  });
  const base = await listen(mock);
  t.after(() => { mock.closeAllConnections(); return new Promise(resolve => mock.close(resolve)); });
  const found = await fetchModels({ endpoint: base }, { routeTimeoutMs: 20, totalTimeoutMs: 200 });
  assert.equal(found.api, '/v1/models');
  assert.equal(found.models[0].id, 'fallback-model');
});

test('missions use OpenAI-compatible chat when Ollama chat is unavailable', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'agent-yard-test-'));
  let chatCalls = 0;
  const mock = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'cloud-model' }] }));
    if (req.url === '/api/chat') { res.statusCode = 404; return res.end('{}'); }
    if (req.url === '/v1/chat/completions') {
      chatCalls += 1;
      let raw = ''; for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      assert.equal(request.model, 'cloud-model');
      return res.end(JSON.stringify({ choices: [{ message: { content: `Compatible answer ${chatCalls}` } }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }));
    }
    res.statusCode = 404; res.end('{}');
  });
  const ollamaUrl = await listen(mock);
  const app = createServer({ stateDir }); const appUrl = await listen(app);
  t.after(async () => {
    await Promise.all([new Promise(resolve => app.close(resolve)), new Promise(resolve => mock.close(resolve))]);
    await rm(stateDir, { recursive: true, force: true });
  });
  await fetch(`${appUrl}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: ollamaUrl }) });
  const started = await fetch(`${appUrl}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: 'Use compatible chat.', model: 'cloud-model' }) }).then(r => r.json());
  const run = await waitForRun(appUrl, started.run.id);
  assert.equal(run.status, 'complete');
  assert.equal(chatCalls, 4);
  assert.equal(run.agents[0].metrics.api, '/v1/chat/completions');
  assert.equal(run.agents[0].metrics.totalTokens, 10);
});
