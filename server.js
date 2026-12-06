import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { workspaceManager } from './workspace.js';
import { develop } from './development.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const dataDir = path.join(here, 'data');
const MAX_MODEL_ANSWER_BYTES = 64_000;
const defaultSettings = { endpoint: 'http://127.0.0.1:11434', model: '', models: {}, timeoutSeconds: 180 };
const baseRoles = [
  { id: 'architect', name: 'Architect', mark: '01', description: 'Turns the request into a plan, with the goal and constraints up front.', prompt: 'Analyze the request, identify the goal and constraints, and propose a concise implementation plan.' },
  { id: 'builder', name: 'Builder', mark: '02', description: 'Breaks the request into concrete components, files, and interfaces.', prompt: 'Turn the request into a concrete solution outline with components, interfaces, and implementation details.' },
  { id: 'reviewer', name: 'Reviewer', mark: '03', description: 'Looks for edge cases, ambiguity, and what could go sideways.', prompt: 'Find ambiguity, failure cases, security concerns, and the smallest useful verification plan.' }
];
const presets = {
  general: { name: 'General', roles: baseRoles },
  coding: { name: 'Software build', roles: [
    { ...baseRoles[0], name: 'Planner', description: 'Defines architecture, scope, and interfaces.', prompt: 'Plan the implementation. Identify architecture, files, interfaces, dependencies, and acceptance criteria.' },
    { ...baseRoles[1], name: 'Builder', description: 'Proposes the concrete implementation.', prompt: 'Propose a practical implementation with code structure, edge cases, and specific changes.' },
    { ...baseRoles[2], name: 'Tester', description: 'Challenges the design and defines verification.', prompt: 'Review the proposal for bugs, security risks, missing cases, and meaningful tests.' }
  ] },
  troubleshoot: { name: 'Troubleshooting', roles: [
    { ...baseRoles[0], name: 'Triage Lead', description: 'Frames symptoms and ranks likely causes.', prompt: 'Structure the incident. Separate facts from assumptions and rank likely causes with evidence needed.' },
    { ...baseRoles[1], name: 'Investigator', description: 'Builds a diagnostic path and commands.', prompt: 'Create a step-by-step investigation. Include exact checks, expected results, and what each result means.' },
    { ...baseRoles[2], name: 'Peer Reviewer', description: 'Checks alternative causes and operational risk.', prompt: 'Challenge the leading diagnosis. Find alternate explanations, risky steps, and ways to confirm a fix.' }
  ] },
  research: { name: 'Research', roles: [
    { ...baseRoles[0], name: 'Question Framer', description: 'Defines the question and evidence standard.', prompt: 'Frame the research question, scope, key terms, and what evidence would answer it.' },
    { ...baseRoles[1], name: 'Analyst', description: 'Organizes findings and implications.', prompt: 'Analyze the available information, organize findings, and explain practical implications.' },
    { ...baseRoles[2], name: 'Skeptic', description: 'Looks for weak evidence and missing context.', prompt: 'Look for unsupported claims, counterexamples, uncertainty, and missing evidence.' }
  ] }
};

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return fallback; throw err; }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2));
  const { rename } = await import('node:fs/promises');
  await rename(temp, file);
}

function json(res, status, body) {
  const bytes = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(bytes), 'cache-control': 'no-store' });
  res.end(bytes);
}

async function bodyJson(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 64_000) throw Object.assign(new Error('Request is too large.'), { status: 413 });
  }
  try { return JSON.parse(data || '{}'); }
  catch { throw Object.assign(new Error('Send valid JSON.'), { status: 400 }); }
}

function normalizeEndpoint(value) {
  let url;
  try { url = new URL(String(value).trim()); }
  catch { throw new Error('Endpoint must be a valid http:// or https:// URL.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Endpoint must use HTTP or HTTPS.');
  if (url.username || url.password) throw new Error('Put credentials in the service itself, not in the endpoint URL.');
  return url.toString().replace(/\/$/, '');
}

async function getSettings(stateDir = dataDir) {
  const saved = await readJson(path.join(stateDir, 'settings.json'), {});
  return { ...defaultSettings, ...saved };
}

export async function fetchModels(settings, { routeTimeoutMs = 6000, totalTimeoutMs = 12000 } = {}) {
  const base = normalizeEndpoint(settings.endpoint);
  const diagnostics = [];
  const deadline = Date.now() + totalTimeoutMs;
  try {
    for (const route of ['/api/tags', '/v1/models']) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(routeTimeoutMs, remaining));
      try {
        const response = await fetch(base + route, { signal: controller.signal });
        if (!response.ok) {
          diagnostics.push(route + ': HTTP ' + response.status);
          continue;
        }
        let content;
        try {
          content = await response.json();
        } catch {
          throw new Error(route + ' returned non-JSON content.');
        }
        const found = route === '/api/tags'
          ? (Array.isArray(content.models) ? content.models : []).map(m => ({
              id: m.name || m.model, name: m.name || m.model, size: m.details?.parameter_size || ''
            }))
          : (Array.isArray(content.data) ? content.data : []).map(m => ({
              id: m.id, name: m.id, size: ''
            }));
        const models = found.filter(m => typeof m.id === 'string' && m.id.length);
        if (models.length) return { models, endpoint: base, api: route };
        diagnostics.push(route + ': valid response but no models');
      } catch (error) {
        diagnostics.push(route + ': ' + (controller.signal.aborted ? 'timed out' : error.message));
      } finally {
        clearTimeout(timer);
      }
    }
    throw Object.assign(new Error('No models discovered at ' + base + '. ' + diagnostics.join('; ') +
      '. Check that Ollama is running, the port is reachable from the Agent Yard server, and models are installed.'), { status: 502 });
  } catch (error) {
    if (error.cause?.code) error.message += ' (' + error.cause.code + ')';
    throw error;
  }
}

async function askModel(settings, model, messages, signal, breaker) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(20, Number(settings.timeoutSeconds) || 180) * 1000);
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    let lastError;
    let attempts = 0;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      attempts = attempt;
      try {
        const base = normalizeEndpoint(settings.endpoint);
        let res = await fetch(`${base}/api/chat`, {
          method: 'POST', signal: controller.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model, messages, stream: false, options: { temperature: 0.35 } })
        });
        let dialect = 'ollama';
        if ([404, 405].includes(res.status)) {
          dialect = 'openai';
          res = await fetch(`${base}/v1/chat/completions`, {
            method: 'POST', signal: controller.signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model, messages, stream: false, temperature: 0.35 })
          });
        }
        let data;
        try {
          data = await res.json();
        } catch {
          throw new Error(`The endpoint returned a non-JSON response (HTTP ${res.status}).`);
        }
        if (!res.ok) {
          const remoteError = typeof data.error === 'string' ? data.error : data.error?.message;
          const error = new Error(remoteError || `Model call failed (${res.status}).`);
          error.status = res.status;
          throw error;
        }
        const answer = dialect === 'ollama'
          ? data.message?.content
          : data.choices?.[0]?.message?.content;
        if (!answer) throw new Error('The model returned an empty response.');
        if (typeof answer !== 'string' || Buffer.byteLength(answer) > MAX_MODEL_ANSWER_BYTES) {
          throw new Error(`The model answer exceeds the ${MAX_MODEL_ANSWER_BYTES.toLocaleString()} byte safety limit.`);
        }
        const promptTokens = dialect === 'ollama' ? data.prompt_eval_count : data.usage?.prompt_tokens;
        const outputTokens = dialect === 'ollama' ? data.eval_count : data.usage?.completion_tokens;
        const totalTokens = dialect === 'ollama'
          ? (Number.isFinite(promptTokens) && Number.isFinite(outputTokens) ? promptTokens + outputTokens : null)
          : data.usage?.total_tokens;
        const milliseconds = value => Number.isFinite(value) ? Math.round(value / 1e6 * 1000) / 1000 : null;
        breaker?.onSuccess();
        return { content: answer, metrics: {
          api: dialect === 'ollama' ? '/api/chat' : '/v1/chat/completions',
          attempts,
          promptTokens: Number.isFinite(promptTokens) ? promptTokens : null,
          outputTokens: Number.isFinite(outputTokens) ? outputTokens : null,
          totalTokens: Number.isFinite(totalTokens) ? totalTokens : null,
          totalDurationMs: dialect === 'ollama' ? milliseconds(data.total_duration) : null,
          loadDurationMs: dialect === 'ollama' ? milliseconds(data.load_duration) : null,
          evalDurationMs: dialect === 'ollama' ? milliseconds(data.eval_duration) : null,
        } };
      } catch (error) {
        if (controller.signal.aborted) throw error;
        lastError = error;
        const transient = error.status === 408 || error.status === 429 ||
          (error.status >= 500 && error.status <= 599) || error.name === 'TypeError';
        if (!transient || attempt === 3) {
          if (transient) breaker?.onFailure(error);
          throw error;
        }
        await new Promise((resolve, reject) => {
          const retry = setTimeout(() => {
            controller.signal.removeEventListener('abort', stop);
            resolve();
          }, attempt * 100);
          const stop = () => {
            clearTimeout(retry);
            controller.signal.removeEventListener('abort', stop);
            reject(Object.assign(new Error('Cancelled.'), { name: 'AbortError' }));
          };
          controller.signal.addEventListener('abort', stop, { once: true });
        });
      }
    }
    throw lastError;
  } catch (error) {
    // A timeout that was not a caller cancellation is an endpoint failure.
    if (error?.name === 'AbortError' && !signal?.aborted) breaker?.onFailure(error);
    throw error;
  } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel); }
}

export function createServer({ stateDir = dataDir } = {}) {
  const workspaces = workspaceManager(stateDir);
  const settingsPath = path.join(stateDir, 'settings.json');
  const historyPath = path.join(stateDir, 'runs.json');
  let historyPromise;
  let writeQueue = Promise.resolve();
  const controllers = new Map();
  const deletedRuns = new Set();
  // Bounded execution queue. Every started round holds one of these slots, so
  // launching more missions than the endpoint can serve queues them instead of
  // multiplying concurrent model calls. Slot count is configurable for tests.
  const maxConcurrentRounds = Math.max(1, Number(process.env.MAX_CONCURRENT_ROUNDS) || 3);
  // Endpoint circuit breaker. Consecutive transport/5xx/timeout failures open the
  // circuit for a cooldown, so a dead endpoint is not hammered by every role of
  // every mission. One success closes it again.
  const circuit = { failures: 0, openUntil: 0, lastError: null };
  const circuitThreshold = Math.max(1, Number(process.env.CIRCUIT_FAILURES) || 3);
  // Per-mission budgets. A mission stops spending once either bound is hit; the
  // abort reason is recorded rather than reported as a model failure.
  const missionTokenBudget = Math.max(0, Number(process.env.MISSION_TOKEN_BUDGET) || 400_000);
  const missionWallClockMs = Math.max(0, Number(process.env.MISSION_MAX_SECONDS) * 1000 || 30 * 60_000);
  function budgetExceeded(run) {
    if (!run.startedAt) return null;
    const calls = run.modelCalls || [];
    const spent = calls.reduce((sum, call) => sum + (call.totalTokens || 0), 0);
    // Reserve a conservative estimate for calls that are in flight but have not
    // returned usage yet; otherwise parallel roles all pass the check before any
    // of their token counts are recorded.
    const inflight = run.inflightCalls || 0;
    const estimate = calls.length
      ? Math.ceil(calls.reduce((sum, call) => sum + (call.totalTokens || 0), 0) / calls.length)
      : 0;
    const reserved = spent + inflight * estimate;
    if (missionTokenBudget && (reserved >= missionTokenBudget && inflight > 0 || spent >= missionTokenBudget)) {
      return `Mission token budget reached (${spent} of ${missionTokenBudget}).`;
    }
    const elapsed = Date.now() - Date.parse(run.startedAt);
    if (missionWallClockMs && elapsed >= missionWallClockMs) {
      return `Mission wall-clock budget reached (${Math.round(elapsed / 1000)}s of ${Math.round(missionWallClockMs / 1000)}s).`;
    }
    return null;
  }
  const circuitCooldownMs = Math.max(1000, Number(process.env.CIRCUIT_COOLDOWN_MS) || 60_000);
  const breaker = {
    onSuccess() { circuit.failures = 0; circuit.openUntil = 0; circuit.lastError = null; },
    onFailure(error) {
      circuit.failures += 1;
      circuit.lastError = String(error?.message || error).slice(0, 160);
      if (circuit.failures >= circuitThreshold) circuit.openUntil = Date.now() + circuitCooldownMs;
    },
  };
  const guardedAsk = async (settings, model, messages, signal, run) => {
    if (run) {
      const exceeded = budgetExceeded(run);
      if (exceeded) {
        return Promise.reject(Object.assign(new Error(exceeded), { budgetExceeded: true }));
      }
    }
    if (circuit.openUntil > Date.now()) {
      throw Object.assign(
        new Error(`Endpoint paused after ${circuit.failures} consecutive failures until ${new Date(circuit.openUntil).toISOString()}.`),
        { circuitOpen: true },
      );
    }
    if (run) run.inflightCalls = (run.inflightCalls || 0) + 1;
    try {
      const result = await askModel(settings, model, messages, signal, breaker);
      if (run) {
        run.modelCalls ||= [];
        run.modelCalls.push({ at: new Date().toISOString(), ...result.metrics });
      }
      return result;
    } finally {
      if (run) run.inflightCalls = Math.max(0, (run.inflightCalls || 1) - 1);
    }
  };
  const activeRounds = new Set();
  const waitingRounds = [];
  const pumpQueue = () => {
    while (activeRounds.size < maxConcurrentRounds && waitingRounds.length) {
      const { run, round } = waitingRounds.shift();
      if (deletedRuns.has(run.id)) continue;
      acquireAndStart(run, round);
    }
  };
  function acquireAndStart(run, round) {
    activeRounds.add(run.id);
    // startRound runs after the launcher's save, so its own status write is
    // what becomes visible; never leave a stale queued snapshot in its place.
    round.queue = { state: 'running', startedAt: new Date().toISOString() };
    void startRound(run, round).finally(() => {
      activeRounds.delete(run.id);
      pumpQueue();
    });
  }
  function enqueueRound(run, round) {
    round.queue = { state: 'queued', queuedAt: new Date().toISOString() };
    run.status = 'queued';
    run.progress = { ...(run.progress || {}) };
    waitingRounds.push({ run, round });
    // Position is 1-based behind any round already waiting, excluding this one.
    const position = waitingRounds.findIndex((item) => item.run.id === run.id) + 1;
    round.queue.position = position;
    run.progress.message = position <= maxConcurrentRounds
      ? 'Waiting for a worker slot'
      : `Queued: ${position - maxConcurrentRounds} mission(s) ahead`;
    pumpQueue();
  }
  function cancelQueued(runId) {
    for (let index = waitingRounds.length - 1; index >= 0; index -= 1) {
      if (waitingRounds[index].run.id === runId) return waitingRounds.splice(index, 1)[0];
    }
    return null;
  }
  const getRuns = () => (historyPromise ||= readJson(historyPath, []).then(runs => {
    let changed = false;
    for (const run of runs) {
      if (['running', 'cancelling'].includes(run.status)) {
        run.status = 'interrupted';
        run.error = 'Server restarted. Previous model calls were interrupted; start a follow-up or new mission.';
        run.finishedAt = new Date().toISOString();
        // The round is the unit that carries role state; marking only the run
        // leaves an active round that can be mistaken for resumable work.
        for (const round of run.rounds || []) {
          if (['running', 'cancelling', 'queued'].includes(round.status)) {
            round.status = 'interrupted';
            round.interruptedAt = run.finishedAt;
            for (const agent of round.agents || []) {
              if (['running', 'queued'].includes(agent.status)) agent.status = 'interrupted';
            }
            if (round.coordinator && ['running', 'queued'].includes(round.coordinator.status)) {
              round.coordinator.status = 'interrupted';
            }
          }
        }
        changed = true;
      }
    }
    if (changed) writeQueue = writeQueue.catch(() => {}).then(() => writeJson(historyPath, runs.slice(0, 30)));
    return runs;
  }));
  async function saveRuns() {
    const runs = await getRuns();
    writeQueue = writeQueue.catch(() => {}).then(() => writeJson(historyPath, runs.slice(0, 30)));
    return writeQueue;
  }
  async function saveRun(run) {
    if (deletedRuns.has(run.id)) return;
    const runs = await getRuns();
    const index = runs.findIndex((item) => item.id === run.id);
    if (index < 0) runs.unshift(run); else runs[index] = run;
    runs.splice(30);
    await saveRuns();
  }


  // Re-run only the roles that never completed. Used after an interruption to
  // avoid paying again for successful role calls. A role whose call was cut off
  // has no reliable result, so it is treated as unfinished; completed roles are
  // preserved verbatim.
  async function resumeInterruptedRound(run) {
    const round = (run.rounds || []).at(-1);
    if (!round || round.status !== 'interrupted') {
      throw Object.assign(new Error('Only the latest interrupted round can be resumed.'), { status: 409 });
    }
    const existing = round.agents || [];
    const unfinished = existing.filter((agent) => agent.status !== 'complete');
    if (!unfinished.length && round.coordinator?.status === 'complete') {
      run.status = 'complete'; run.finishedAt = new Date().toISOString();
      await saveRun(run);
      return run;
    }
    if (activeRounds.size >= maxConcurrentRounds) {
      throw Object.assign(new Error('The worker pool is full; resume again when a slot frees.'), { status: 409 });
    }
    activeRounds.add(run.id);
    const controller = new AbortController();
    controllers.set(run.id, controller);
    round.status = 'running';
    round.resumedAt = new Date().toISOString();
    round.resumeCount = (round.resumeCount || 0) + 1;
    run.status = 'running'; run.error = null; run.finishedAt = null;
    await saveRun(run);
    try {
      const settings = await getSettings(stateDir);
      const preset = presets[run.preset] || presets.general;
      await Promise.all(unfinished.map(async (agent) => {
        if (controller.signal.aborted) return;
        const role = preset.roles.find((item) => item.id === agent.id) || agent;
        agent.status = 'running'; agent.answer = '';
        await saveRun(run);
        try {
          const response = await guardedAsk(settings, agent.model, [
            { role: 'system', content: `${role.prompt}\n\nYou are the ${role.name} in a local multi-agent workbench. Be direct and useful. Do not claim to have changed files or run commands.` },
            { role: 'user', content: round.prompt }
          ], controller.signal, run);
          agent.answer = response.content; agent.metrics = response.metrics; agent.status = 'complete';
        } catch (err) {
          agent.status = controller.signal.aborted ? 'cancelled' : 'error';
          agent.answer = controller.signal.aborted ? 'Cancelled.' : err.name === 'AbortError' ? 'Timed out. Increase the timeout or try a smaller model.' : err.message;
        }
        await saveRun(run);
      }));
      if (!controller.signal.aborted) {
        const synthesisContext = round.agents.map((agent) => `## ${agent.name} (${agent.status})\n${agent.answer}`).join('\n\n');
        round.coordinator = round.coordinator?.status === 'complete' && round.coordinator.answer
          ? round.coordinator
          : { name: 'Coordinator', model: run.model, status: 'running', answer: '' };
        await saveRun(run);
        if (round.coordinator.status !== 'complete') {
          try {
            const response = await guardedAsk(settings, run.model, [
              { role: 'system', content: 'You are the Coordinator for Agent Yard. Synthesize independent agent responses into one clear, actionable answer. Start with the recommended outcome, reconcile disagreements, flag unresolved uncertainty, and give concrete next steps. Do not invent facts or claim work was performed.' },
              { role: 'user', content: `Mission: ${run.task}\n\nCurrent round request: ${round.prompt}\n\nAgent responses:\n${synthesisContext}` }
            ], controller.signal, run);
            round.coordinator.answer = response.content; round.coordinator.metrics = response.metrics; round.coordinator.status = 'complete';
          } catch (err) {
            round.coordinator.status = controller.signal.aborted ? 'cancelled' : 'error';
            round.coordinator.answer = controller.signal.aborted ? 'Cancelled.' : err.name === 'AbortError' ? 'Timed out. Increase the timeout or try a smaller model.' : err.message;
          }
        }
        round.status = round.agents.some((agent) => agent.status === 'error') || round.coordinator.status === 'error' ? 'partial' : 'complete';
        run.status = round.status; run.finishedAt = new Date().toISOString();
      }
      await saveRun(run);
      return run;
    } finally { controllers.delete(run.id); activeRounds.delete(run.id); pumpQueue(); }
  }

  async function getRun(id) { return (await getRuns()).find((run) => run.id === id); }

  async function executeRound(run, round, preset, settings, signal) {
    const activeRoles = preset.roles;
    const models = run.models;
    const total = activeRoles.length + 1;
    const update = async () => {
      run.agents = round.agents;
      run.coordinator = round.coordinator;
      run.progress = { completed: [...round.agents, round.coordinator].filter((item) => item?.status === 'complete' || item?.status === 'error').length, total, message: `Round ${round.number}: ${[...round.agents, round.coordinator].filter(Boolean).length} of ${total} complete` };
      await saveRun(run);
    };
    round.agents = activeRoles.map((role) => ({ ...role, model: models[role.id], status: 'queued', answer: '' }));
    round.status = 'running';
    await update();
    await Promise.all(round.agents.map(async (agent, index) => {
      const role = activeRoles[index];
      if (signal.aborted) { agent.status = 'cancelled'; agent.answer = 'Cancelled.'; return update(); }
      agent.status = 'running';
      await update();
      try {
        const response = await guardedAsk(settings, agent.model, [
          { role: 'system', content: `${role.prompt}\n\nYou are the ${role.name} in a local multi-agent workbench. Be direct and useful. Do not claim to have changed files or run commands.` },
          { role: 'user', content: round.prompt }
        ], signal, run);
        agent.answer = response.content;
        agent.metrics = response.metrics;
        agent.status = 'complete';
      } catch (err) {
        agent.status = signal.aborted ? 'cancelled' : 'error';
        if (err.budgetExceeded) run.budgetStopped = err.message;
        agent.answer = signal.aborted ? 'Cancelled.' : err.name === 'AbortError' ? 'Timed out. Increase the timeout or try a smaller model.' : err.message;
      }
      await update();
    }));
    if (signal.aborted) {
      round.status = 'cancelled'; round.coordinator = { name: 'Coordinator', model: run.model, status: 'cancelled', answer: 'Cancelled before synthesis.' };
      run.status = 'cancelled'; run.finishedAt = new Date().toISOString(); return update();
    }
    const synthesisContext = round.agents.map((agent) => `## ${agent.name} (${agent.status})\n${agent.answer}`).join('\n\n');
    round.coordinator = { name: 'Coordinator', model: run.model, status: 'running', answer: '' };
    await update();
    try {
      const response = await guardedAsk(settings, run.model, [
        { role: 'system', content: 'You are the Coordinator for Agent Yard. Synthesize independent agent responses into one clear, actionable answer. Start with the recommended outcome, reconcile disagreements, flag unresolved uncertainty, and give concrete next steps. Do not invent facts or claim work was performed.' },
        { role: 'user', content: `Mission: ${run.task}\n\nCurrent round request: ${round.prompt}\n\nAgent responses:\n${synthesisContext}` }
      ], signal, run);
      round.coordinator.answer = response.content;
      round.coordinator.metrics = response.metrics;
      round.coordinator.status = 'complete';
    } catch (err) {
      round.coordinator.status = signal.aborted ? 'cancelled' : 'error';
      if (err.budgetExceeded) run.budgetStopped = err.message;
      round.coordinator.answer = signal.aborted ? 'Cancelled.' : err.name === 'AbortError' ? 'Timed out. Increase the timeout or try a smaller model.' : err.message;
    }
    round.status = signal.aborted ? 'cancelled' : round.agents.some((agent) => agent.status === 'error') || round.coordinator.status === 'error' ? 'partial' : 'complete';
    run.status = round.status; run.finishedAt = new Date().toISOString();
    await update();
  }

  async function startRound(run, round) {
    const controller = new AbortController();
    controllers.set(run.id, controller);
    try {
      const settings = await getSettings(stateDir);
      if (run.preset === 'coding' && run.autonomous) {
        round.status = 'running';
        const roles = presets.coding.roles;
        const generate = async (role, prompt) => {
          const response = await guardedAsk(settings, run.models[role] || run.model,
            [{ role: 'system', content: role === 'builder'
            ? 'You write complete small source files. Output only valid JSON with files and notes. Never use markdown.'
            : role === 'reviewer'
              ? 'Review the test outcome and implementation. Output only valid JSON: {"pass":boolean,"feedback":"reason"}.'
              : 'Provide a concise implementation plan.' },
             { role: 'user', content: prompt }], controller.signal, run);
          run.modelCalls ||= [];
          run.modelCalls.push({ role, model: run.models[role] || run.model,
            at: new Date().toISOString(), ...response.metrics });
          await saveRun(run);
          return response.content;
        };
        const result = await develop({ task: round.prompt, id: run.id, workspaces, generate,
          signal: controller.signal, cycles: run.maxCycles || 3,
          onProgress: async entry => {
            run.execution ||= [];
            run.execution.push(entry);
            run.progress = { completed: run.execution.length, total: (run.maxCycles || 3) * 2, message: 'Autonomous cycle: ' + (entry.attempt || 1) };
            await saveRun(run);
          } });
        run.development = result;
        round.agents = [];
        round.coordinator = { name: 'Coordinator', model: run.model, status: 'complete',
          answer: result.status === 'complete'
            ? 'Build and tests passed reviewer check. Inspect mission workspace.'
            : result.status === 'stalled'
              ? 'Development stopped because consecutive cycles made no progress. Inspect the repeated failure and change the plan or constraints.'
              : 'Development stopped after bounded retries. Inspect the execution log.' };
        run.agents = round.agents; run.coordinator = round.coordinator;
        round.status = result.status === 'complete' ? 'complete' : 'partial';
        run.status = round.status; run.finishedAt = new Date().toISOString();
        await saveRun(run);
      } else await executeRound(run, round, presets[run.preset] || presets.general, settings, controller.signal);
    }
    catch (err) { run.status = 'error'; run.error = err.message; run.finishedAt = new Date().toISOString(); await saveRun(run); }
    finally { controllers.delete(run.id); }
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      // Workspace tools are available only for missions recorded in this installation.
      const workspaceMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/workspace(?:\/(files|file|actions|approvals)(?:\/([^/]+))?)?$/);
      if (workspaceMatch) {
        const [, runId, operation, ticketId] = workspaceMatch;
        if (!await getRun(runId)) return json(res, 404, { error: 'Mission not found.' });
        if (req.method === 'GET' && !operation) return json(res, 200, { files: await workspaces.list(runId), approvals: workspaces.approvals(runId) });
        if (req.method === 'GET' && operation === 'files') return json(res, 200, { files: await workspaces.list(runId) });
        if (req.method === 'GET' && operation === 'file') return json(res, 200, { path: url.searchParams.get('path'), content: await workspaces.read(runId, url.searchParams.get('path')) });
        if (req.method === 'GET' && operation === 'approvals') return json(res, 200, { approvals: workspaces.approvals(runId) });
        if (req.method === 'POST' && operation === 'actions' && !ticketId) {
          const input = await bodyJson(req);
          return json(res, 202, { approval: await workspaces.propose(runId, input.action, input.action === 'write' ? { path: input.path, content: input.content } : { command: input.command }) });
        }
        if (req.method === 'POST' && operation === 'approvals' && ticketId) {
          const input = await bodyJson(req);
          if (typeof input.approve !== 'boolean') return json(res, 400, { error: 'approve must be true or false' });
          if (!workspaces.approvals(runId).some(a => a.id === ticketId)) return json(res, 404, { error: 'Approval not in this mission' });
          return json(res, 200, { approval: await workspaces.decide(ticketId, input.approve) });
        }
        return json(res, 405, { error: 'Unsupported workspace operation.' });
      }
      if (req.method === 'GET' && url.pathname === '/api/presets') {
        return json(res, 200, { presets: Object.entries(presets).map(([id, preset]) => ({ id, name: preset.name, roles: preset.roles.map(({ id: roleId, name, description }) => ({ id: roleId, name, description })) })) });
      }
      if (req.method === 'GET' && url.pathname === '/api/settings') return json(res, 200, await getSettings(stateDir));
      if (req.method === 'PUT' && url.pathname === '/api/settings') {
        const input = await bodyJson(req);
        let endpoint;
        try { endpoint = normalizeEndpoint(input.endpoint); }
        catch (err) { return json(res, 400, { error: err.message }); }
        const current = await getSettings(stateDir);
        const next = { ...current, endpoint, model: String(input.model || '').trim(), models: Object.fromEntries(baseRoles.map((role) => [role.id, String(input.models?.[role.id] || '').trim()])), timeoutSeconds: Math.min(600, Math.max(20, Number(input.timeoutSeconds) || 180)) };
        await writeJson(settingsPath, next);
        return json(res, 200, next);
      }
      if (req.method === 'POST' && url.pathname === '/api/models') {
        const input = await bodyJson(req);
        try { const settings = await getSettings(stateDir); const endpoint = input.endpoint ? normalizeEndpoint(input.endpoint) : settings.endpoint; return json(res, 200, await fetchModels({ ...settings, endpoint })); }
        catch (err) { return json(res, 502, { error: err.name === 'AbortError' ? 'Ollama did not answer within 12 seconds.' : err.message }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/models') {
        try { return json(res, 200, await fetchModels(await getSettings(stateDir))); }
        catch (err) { return json(res, 502, { error: err.name === 'AbortError' ? 'Ollama did not answer within 12 seconds.' : err.message }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/runs') return json(res, 200, { runs: (await getRuns()).slice(0, 30) });
      if (req.method === 'DELETE' && url.pathname === '/api/runs') {
        for (const controller of controllers.values()) controller.abort();
        const runs = await getRuns();
        for (const run of runs) deletedRuns.add(run.id);
        runs.splice(0); await saveRuns();
        return json(res, 200, { ok: true });
      }
      const cancelMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        const run = await getRun(cancelMatch[1]);
        if (!run) return json(res, 404, { error: 'Mission not found.' });
        const controller = controllers.get(run.id);
        if (controller) { controller.abort(); run.status = 'cancelling'; await saveRun(run); }
        else if (cancelQueued(run.id)) {
          const round = (run.rounds || []).at(-1);
          if (round) { round.status = 'cancelled'; round.queue = { state: 'cancelled' }; }
          run.status = 'cancelled'; run.finishedAt = new Date().toISOString();
          await saveRun(run);
        }
        return json(res, 200, { run });
      }
      const resumeMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/resume$/);
      if (req.method === 'POST' && resumeMatch) {
        const run = await getRun(resumeMatch[1]);
        if (!run) return json(res, 404, { error: 'Mission not found.' });
        if (controllers.has(run.id)) return json(res, 409, { error: 'This mission is already running.' });
        try {
          await resumeInterruptedRound(run);
        } catch (err) {
          return json(res, err.status || 500, { error: err.message });
        }
        if (!['running', 'cancelling'].includes(run.status)) return json(res, 200, { run });
        return json(res, 202, { run });
      }
      const followMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/follow-up$/);
      if (req.method === 'POST' && followMatch) {
        const run = await getRun(followMatch[1]);
        if (!run) return json(res, 404, { error: 'Mission not found.' });
        if (controllers.has(run.id) || !['complete', 'partial'].includes(run.status)) {
          return json(res, 409, { error: run.status === 'interrupted' ? 'This mission was interrupted. Resume it before sending a follow-up.' : 'Wait for the current round to finish first.' });
        }
        if (run.rounds.length >= 4) return json(res, 400, { error: 'A mission can have up to four rounds.' });
        const input = await bodyJson(req);
        const prompt = String(input.prompt || '').trim();
        if (!prompt || prompt.length > 4_000) return json(res, 400, { error: 'Enter a follow-up under 4,000 characters.' });
        const previous = run.rounds.at(-1)?.coordinator?.answer || '';
        const round = { number: run.rounds.length + 1, prompt: `Follow-up request: ${prompt}\n\nPrevious coordinator summary:\n${previous}`, agents: [], coordinator: null, status: 'queued', createdAt: new Date().toISOString() };
        run.rounds.push(round); run.status = 'running'; run.finishedAt = null;
        await saveRun(run); enqueueRound(run, round);
        return json(res, 202, { run });
      }
      const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (req.method === 'GET' && runMatch) {
        const run = await getRun(runMatch[1]);
        return run ? json(res, 200, { run }) : json(res, 404, { error: 'Mission not found.' });
      }
      if (req.method === 'POST' && url.pathname === '/api/runs') {
        const input = await bodyJson(req);
        const task = String(input.task || '').trim();
        const model = String(input.model || '').trim();
        const preset = presets[input.preset] ? input.preset : 'general';
        if (!task) return json(res, 400, { error: 'Describe the job first.' });
        if (task.length > 12_000) return json(res, 400, { error: 'Keep a job under 12,000 characters.' });
        const selectedModels = Object.fromEntries(baseRoles.map((role) => [role.id, String(input.models?.[role.id] || model).trim()]));
        if (!model || Object.values(selectedModels).some((item) => !item)) return json(res, 400, { error: 'Choose a model for the Coordinator and each role.' });
        const autonomous = preset === 'coding' && input.autonomous === true;
        const maxCycles = Math.min(5, Math.max(1, Number(input.maxCycles) || 3));
        const runs = await getRuns();
        const duplicate = runs.find((item) => ['running', 'cancelling', 'queued'].includes(item.status) &&
          item.task === task && item.model === model && item.preset === preset &&
          item.autonomous === autonomous && item.maxCycles === maxCycles &&
          JSON.stringify(item.models) === JSON.stringify(selectedModels));
        if (duplicate) return json(res, 202, { run: duplicate, deduplicated: true });
        const run = { id: randomUUID(), task, model, models: selectedModels, preset, autonomous, maxCycles, status: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), agents: [], coordinator: null, rounds: [], progress: { completed: 0, total: 4, message: 'Starting crew…' } };
        const first = { number: 1, prompt: task, agents: [], coordinator: null, status: 'queued', createdAt: run.createdAt };
        run.rounds.push(first);
        runs.unshift(run); runs.splice(30); await saveRuns();
        await workspaces.dir(run.id);
        enqueueRound(run, first);
        return json(res, 202, { run });
      }
      if (req.method === 'GET' && url.pathname === '/') {
        const html = await readFile(path.join(publicDir, 'index.html'));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': html.length, 'cache-control': 'no-store' });
        return res.end(html);
      }
      if (req.method === 'GET' && url.pathname.startsWith('/')) {
        const name = path.basename(url.pathname);
        if (name === 'app.js' || name === 'styles.css') {
          const file = await readFile(path.join(publicDir, name));
          res.writeHead(200, { 'content-type': name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(file);
        }
      }
      return json(res, 404, { error: 'Not found.' });
    } catch (err) { return json(res, err.status || 500, { error: err.message || 'Unexpected server error.' }); }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createServer();
  const port = Number(process.env.PORT || 4173);
  const host = process.env.HOST || '127.0.0.1';
  server.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' ? '<server-lan-ip>' : host;
    console.log(`Agent Yard is up at http://${displayHost}:${port}`);
  });
}
