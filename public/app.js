const $ = (selector) => document.querySelector(selector);
const task = $('#task');
const model = $('#model');
const launch = $('#launch');
const errorBox = $('#error');
const dialog = $('#settings-dialog');
let settings = { endpoint: '', model: '', models: {}, timeoutSeconds: 180 };
let activeRunId = null;
let selectedRun = null;
let presetList = [];

async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function setConnection(ok, message) {
  $('#connection-label').textContent = message;
  $('.pulse').style.background = ok ? 'var(--lime)' : '#e5a74f';
  $('.pulse').style.boxShadow = ok ? '0 0 9px var(--lime)' : '0 0 9px #e5a74f';
}

function roleModels() {
  return Object.fromEntries([...document.querySelectorAll('.role-model')].map((select) => [select.dataset.role, select.value]));
}

function applyPreset(id) {
  const preset = presetList.find((item) => item.id === id);
  if (!preset) return;
  for (const role of preset.roles) {
    const card = document.querySelector(`[data-role-name="${role.id}"]`)?.closest('.agent-card');
    if (!card) continue;
    card.querySelector('[data-role-name]').textContent = role.name;
    card.querySelector('[data-role-description]').textContent = role.description;
  }
}

function populateModels(models, preferred = '') {
  const roleSelects = [...document.querySelectorAll('.role-model')];
  model.innerHTML = '';
  for (const item of models) model.add(new Option(item.name, item.id));
  if (!models.length) {
    model.add(new Option('No models found', ''));
    for (const select of roleSelects) select.innerHTML = '<option value="">No models found</option>';
    settings.model = ''; settings.models = {}; setConnection(true, 'Connected • no models found'); return;
  }
  const fallback = models.find((item) => item.id === preferred) || models[0];
  model.value = fallback.id; settings.model = fallback.id;
  for (const select of roleSelects) {
    const assigned = settings.models?.[select.dataset.role];
    for (const item of models) select.add(new Option(item.name, item.id));
    select.value = models.some((item) => item.id === assigned) ? assigned : fallback.id;
  }
  settings.models = roleModels(); setConnection(true, `Connected • ${models.length} model${models.length === 1 ? '' : 's'}`);
}

async function loadPresets() {
  const result = await api('/api/presets'); presetList = result.presets;
  const select = $('#preset'); select.innerHTML = '';
  for (const item of presetList) select.add(new Option(item.name, item.id));
  select.value = 'general'; applyPreset(select.value);
}

async function loadModels(preferred = '') { const list = await api('/api/models'); populateModels(list.models || [], preferred); }

async function loadSettings() {
  settings = await api('/api/settings'); $('#endpoint').value = settings.endpoint; $('#timeout').value = settings.timeoutSeconds;
  try { await loadModels(settings.model); }
  catch (err) { model.innerHTML = '<option value="">Connection unavailable</option>'; document.querySelectorAll('.role-model').forEach((select) => { select.innerHTML = '<option value="">Connection unavailable</option>'; }); setConnection(false, 'Ollama unavailable: ' + settings.endpoint); errorBox.textContent = err.message; errorBox.hidden = false; }
}

function statusClass(status) { return ['error', 'cancelled'].includes(status) ? 'failed' : ''; }

function renderRun(run, scroll = false) {
  if (!run) return;
  const changedMission = selectedRun?.id !== run.id;
  selectedRun = run; $('#results').hidden = false;
  $('#workspace-section').hidden = false;
  if (changedMission) void refreshWorkspace().catch(e => { $('#workspace-status').textContent = e.message; });
  const usedModels = [...new Set([...(run.agents || []).map((agent) => agent.model), run.model].filter(Boolean))];
  const metricsList = [
    ...(run.rounds || []).flatMap(round => [...(round.agents || []), round.coordinator].filter(item => item?.metrics).map(item => item.metrics)),
    ...(run.modelCalls || []),
  ];
  const promptTokens = metricsList.reduce((sum, metrics) => sum + (metrics.promptTokens || 0), 0);
  const outputTokens = metricsList.reduce((sum, metrics) => sum + (metrics.outputTokens || 0), 0);
  const tokenLabel = promptTokens || outputTokens ? ` · ${promptTokens.toLocaleString()} prompt / ${outputTokens.toLocaleString()} output tokens` : '';
  $('#run-meta').textContent = `${presetList.find((preset) => preset.id === run.preset)?.name || 'General'} crew · ${usedModels.join(', ')}${tokenLabel} · ${new Date(run.createdAt).toLocaleString()}`;
  $('#run-status').textContent = run.status.toUpperCase();
  $('#run-status').style.color = ['complete', 'partial'].includes(run.status) ? 'var(--lime)' : run.status === 'running' || run.status === 'cancelling' ? '#b5d1ff' : '#ffb582';
  const progress = run.progress || { completed: 0, total: 4, message: run.status };
  $('#progress-bar').style.width = `${Math.min(100, progress.completed / Math.max(1, progress.total) * 100)}%`;
  $('#progress-message').textContent = progress.message || '';
  const grid = $('#result-grid'); grid.innerHTML = '';
  const rounds = run.rounds?.length ? run.rounds : [{ number: 1, agents: run.agents || [], coordinator: run.coordinator, status: run.status }];
  for (const round of rounds) {
    const label = document.createElement('h3'); label.className = 'round-title'; label.textContent = `Round ${round.number}${round.number === 1 ? ' · Original mission' : ' · Follow-up'}`; grid.append(label);
    for (const agent of round.agents || []) {
      const article = document.createElement('article'); article.className = 'result-card';
      const title = document.createElement('h3');
      const metrics = agent.metrics ? ` · ${agent.metrics.api} · ${agent.metrics.attempts} attempt${agent.metrics.attempts === 1 ? '' : 's'}` : '';
      title.textContent = `${agent.name} · ${agent.model || run.model} · ${agent.status.toUpperCase()}${metrics}`;
      const answer = document.createElement('div'); answer.className = `answer ${statusClass(agent.status)}`; answer.textContent = agent.answer || (agent.status === 'running' ? 'Working…' : 'Waiting to start…');
      article.append(title, answer); grid.append(article);
    }
    if (round.coordinator) {
      const article = document.createElement('article'); article.className = 'result-card coordinator-card';
      const title = document.createElement('h3');
      const metrics = round.coordinator.metrics ? ` · ${round.coordinator.metrics.api} · ${round.coordinator.metrics.attempts} attempt${round.coordinator.metrics.attempts === 1 ? '' : 's'}` : '';
      title.textContent = `Coordinator · ${round.coordinator.model || run.model} · ${round.coordinator.status.toUpperCase()}${metrics}`;
      const answer = document.createElement('div'); answer.className = `answer ${statusClass(round.coordinator.status)}`; answer.textContent = round.coordinator.answer || (round.coordinator.status === 'running' ? 'Reconciling the crew’s responses…' : 'Waiting for crew responses…');
      article.append(title, answer); grid.append(article);
    }
  }
  const canContinue = ['complete', 'partial'].includes(run.status) && rounds.length < 4;
  $('#round-actions').hidden = !canContinue;
  $('#follow-up-button').disabled = !!activeRunId;
  $('#cancel-run').hidden = !['running', 'cancelling'].includes(run.status);
  $('#resume-run').hidden = run.status !== 'interrupted';
  launch.disabled = !!activeRunId;
  launch.querySelector('span').textContent = activeRunId ? 'Crew is thinking…' : 'Launch the crew';
  const liveAgents = (run.agents || []);
  document.querySelectorAll('.agent-state').forEach((el, i) => {
    const agent = liveAgents[i]; el.textContent = agent?.status?.toUpperCase() || (run.status === 'running' ? 'QUEUED' : 'IDLE');
    el.style.color = agent?.status === 'complete' ? 'var(--lime)' : agent?.status === 'running' ? '#b5d1ff' : '';
  });
  if (scroll) $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderHistory(runs) {
  const box = $('#history'); box.innerHTML = '';
  if (!runs.length) { box.innerHTML = '<div class="empty-history">Your missions will show up here.</div>'; return; }
  for (const run of runs) {
    const row = document.createElement('div'); row.className = 'history-row'; row.tabIndex = 0;
    const title = document.createElement('div'); title.className = 'history-task'; title.textContent = run.task;
    const usedModels = [...new Set((run.agents || []).map((agent) => agent.model).filter(Boolean))];
    const meta = document.createElement('div'); meta.className = 'history-meta'; meta.textContent = `${new Date(run.createdAt).toLocaleString()} · ${usedModels.join(', ') || run.model}`;
    const badge = document.createElement('div'); badge.className = 'history-badge'; badge.textContent = run.status.toUpperCase();
    row.append(title, meta, badge);
    row.addEventListener('click', async () => { try { renderRun((await api(`/api/runs/${run.id}`)).run, true); } catch (err) { errorBox.textContent = err.message; errorBox.hidden = false; } });
    row.addEventListener('keydown', (event) => { if (event.key === 'Enter') row.click(); }); box.append(row);
  }
}

async function refreshHistory() { renderHistory((await api('/api/runs')).runs); }

async function persistAssignments() {
  settings.model = model.value; settings.models = roleModels();
  settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ endpoint: settings.endpoint, model: settings.model, models: settings.models, timeoutSeconds: settings.timeoutSeconds }) });
}

async function watchRun(id, scroll = false) {
  activeRunId = id;
  let first = true;
  while (activeRunId === id) {
    const { run } = await api(`/api/runs/${id}`);
    renderRun(run, scroll && first); first = false; await refreshHistory();
    if (!['running', 'cancelling'].includes(run.status)) { activeRunId = null; renderRun(run); break; }
    await new Promise((resolve) => setTimeout(resolve, 900));
  }
}

function markdownForRun(run) {
  const lines = [`# Agent Yard mission`, '', `**Created:** ${new Date(run.createdAt).toLocaleString()}`, `**Crew:** ${presetList.find((preset) => preset.id === run.preset)?.name || 'General'}`, `**Status:** ${run.status}`, '', '## Mission', '', run.task, ''];
  for (const round of run.rounds || []) {
    lines.push(`## Round ${round.number}`, '', ...(round.number > 1 ? [`**Follow-up:** ${round.prompt}`, ''] : []));
    for (const agent of round.agents || []) lines.push(`### ${agent.name} (${agent.model || run.model})`, '', agent.answer || `_${agent.status}_`, '');
    if (round.coordinator) lines.push(`### Coordinator (${round.coordinator.model || run.model})`, '', round.coordinator.answer || `_${round.coordinator.status}_`, '');
  }
  return `${lines.join('\n')}\n`;
}

function exportMarkdown() {
  if (!selectedRun) return;
  const blob = new Blob([markdownForRun(selectedRun)], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob); const link = document.createElement('a');
  link.href = url; link.download = `agent-yard-${selectedRun.id.slice(0, 8)}.md`; link.click(); URL.revokeObjectURL(url);
}

launch.addEventListener('click', async () => {
  errorBox.hidden = true; const brief = task.value.trim();
  if (!brief) { errorBox.textContent = 'Write a mission brief first.'; errorBox.hidden = false; task.focus(); return; }
  if (!model.value || Object.values(roleModels()).some((value) => !value)) { errorBox.textContent = 'Choose a model for the Coordinator and each role.'; errorBox.hidden = false; return; }
  try {
    await persistAssignments();
    const { run } = await api('/api/runs', { method: 'POST', body: JSON.stringify({ task: brief, preset: $('#preset').value, model: model.value, models: roleModels() }) });
    await watchRun(run.id, true);
  } catch (err) { activeRunId = null; errorBox.textContent = err.message; errorBox.hidden = false; }
});

$('#cancel-run').addEventListener('click', async () => {
  if (!activeRunId) return;
  try { await api(`/api/runs/${activeRunId}/cancel`, { method: 'POST', body: '{}' }); } catch (err) { errorBox.textContent = err.message; errorBox.hidden = false; }
});

$('#resume-run').addEventListener('click', async () => {
  if (!selectedRun || selectedRun.status !== 'interrupted') return;
  const button = $('#resume-run');
  button.disabled = true; button.textContent = 'Resuming unfinished roles…';
  try {
    await api('/api/runs/' + encodeURIComponent(selectedRun.id) + '/resume', { method: 'POST', body: '{}' });
    await watchRun(selectedRun.id);
  } catch (err) {
    errorBox.textContent = err.message; errorBox.hidden = false;
  } finally {
    button.disabled = false; button.textContent = 'Resume unfinished roles';
  }
});

$('#follow-up-button').addEventListener('click', async () => {
  const prompt = $('#follow-up').value.trim();
  if (!selectedRun || !prompt) return;
  try {
    const { run } = await api(`/api/runs/${selectedRun.id}/follow-up`, { method: 'POST', body: JSON.stringify({ prompt }) });
    $('#follow-up').value = ''; await watchRun(run.id, true);
  } catch (err) { errorBox.textContent = err.message; errorBox.hidden = false; }
});

$('#export-markdown').addEventListener('click', exportMarkdown);
$('#preset').addEventListener('change', () => applyPreset($('#preset').value));
$('#settings-open').addEventListener('click', () => { $('#settings-message').textContent = ''; $('#settings-message').style.color = 'var(--lime)'; dialog.showModal(); });
$('#save-settings').addEventListener('click', async () => {
  const message = $('#settings-message'); message.textContent = 'Saving…'; message.style.color = 'var(--lime)';
  try {
    const result = await api('/api/models', { method: 'POST', body: JSON.stringify({ endpoint: $('#endpoint').value }) });
    const available = result.models;
    const desiredModel = available.some(item => item.id === model.value) ? model.value : available[0].id;
    const selected = Object.fromEntries(Object.entries(roleModels()).map(([role, chosen]) =>
      [role, available.some(item => item.id === chosen) ? chosen : desiredModel]));
    const next = await api('/api/settings', { method: 'PUT', body: JSON.stringify({
      endpoint: result.endpoint, model: desiredModel, models: selected, timeoutSeconds: $('#timeout').value
    }) });
    settings = next;
    populateModels(available, next.model);
    $('#endpoint').value = next.endpoint;
    message.textContent = 'Connected to ' + result.endpoint + ' (' + available.length + ' models via ' + result.api + '). Settings saved.';
    setConnection(true, 'Ollama: ' + result.endpoint);
    errorBox.hidden = true;
  } catch (err) {
    message.textContent = 'Not saved: ' + err.message;
    message.style.color = '#ffad9e';
  }
});
$('#test-connection').addEventListener('click', async () => {
  const message = $('#settings-message'); message.textContent = 'Checking Ollama…'; message.style.color = 'var(--lime)';
  try { const list = await api('/api/models', { method: 'POST', body: JSON.stringify({ endpoint: $('#endpoint').value }) }); message.textContent = `Connected. Found ${list.models.length} model${list.models.length === 1 ? '' : 's'}.`; }
  catch (err) { message.textContent = err.message; message.style.color = '#ffad9e'; }
});
$('#refresh-models').addEventListener('click', async () => {
  const button = $('#refresh-models'); button.textContent = '↻ Checking…';
  try { await loadModels(model.value); errorBox.hidden = true; }
  catch (err) { setConnection(false, 'Ollama unavailable'); errorBox.textContent = err.message; errorBox.hidden = false; }
  finally { button.textContent = '↻ Refresh models'; }
});
$('#clear-history').addEventListener('click', async () => {
  if (!confirm('Clear locally saved mission history?')) return;
  try { await api('/api/runs', { method: 'DELETE' }); renderHistory([]); $('#results').hidden = true; selectedRun = null; }
  catch (err) { errorBox.textContent = err.message; errorBox.hidden = false; }
});

model.addEventListener('change', async () => {
  settings.model = model.value; document.querySelectorAll('.role-model').forEach((select) => { select.value = model.value; }); settings.models = roleModels();
  try { await persistAssignments(); } catch (err) { errorBox.textContent = err.message; errorBox.hidden = false; }
});
document.querySelectorAll('.role-model').forEach((select) => select.addEventListener('change', async () => {
  settings.models = roleModels(); try { await persistAssignments(); } catch (err) { errorBox.textContent = err.message; errorBox.hidden = false; }
}));

Promise.all([loadPresets(), loadSettings()]).then(refreshHistory).catch((err) => { errorBox.textContent = err.message; errorBox.hidden = false; });

async function refreshWorkspace() {
  if (!selectedRun) return;
  const id = selectedRun.id;
  const data = await api('/api/runs/' + encodeURIComponent(id) + '/workspace');
  if (selectedRun?.id !== id) return;
  $('#workspace-files').replaceChildren();
  for (const file of data.files) {
    const line = document.createElement('div'); line.className = 'history-row';
    line.textContent = file.type === 'directory' ? '📁 ' + file.path : '📄 ' + file.path;
    if (file.type === 'file') line.addEventListener('click', () => { $('#workspace-path').value = file.path; $('#workspace-read').click(); });
    $('#workspace-files').append(line);
  }
  const approvals = $('#workspace-approvals'); approvals.replaceChildren();
  for (const approval of data.approvals) {
    const row = document.createElement('div'); row.className = 'history-row';
    const description = document.createElement('pre');
    description.textContent = approval.action + ': ' + (approval.path || approval.command) + '\\n' + (approval.contentPreview || approval.result || '') + '\\nStatus: ' + approval.status;
    row.append(description);
    if (approval.status === 'pending') {
      for (const choice of [true, false]) {
        const button = document.createElement('button'); button.textContent = choice ? 'Approve' : 'Reject'; button.className = choice ? 'save-button' : 'text-button';
        button.addEventListener('click', async () => {
          try { await api('/api/runs/' + encodeURIComponent(id) + '/workspace/approvals/' + approval.id, { method: 'POST', body: JSON.stringify({ approve: choice }) }); await refreshWorkspace(); }
          catch (e) { $('#workspace-status').textContent = e.message; }
        });
        row.append(button);
      }
    }
    approvals.append(row);
  }
}
$('#workspace-refresh').addEventListener('click', () => refreshWorkspace().catch(e => { $('#workspace-status').textContent = e.message; }));
$('#workspace-read').addEventListener('click', async () => {
  if (!selectedRun) return;
  try {
    const data = await api('/api/runs/' + selectedRun.id + '/workspace/file?path=' + encodeURIComponent($('#workspace-path').value));
    $('#workspace-content').value = data.content; $('#workspace-status').textContent = 'Read ' + data.path;
  } catch (e) { $('#workspace-status').textContent = e.message; }
});
async function proposeWorkspace(payload) {
  if (!selectedRun) return;
  try {
    await api('/api/runs/' + selectedRun.id + '/workspace/actions', { method: 'POST', body: JSON.stringify(payload) });
    $('#workspace-status').textContent = 'Action proposed. Review and approve below.';
    await refreshWorkspace();
  } catch (e) { $('#workspace-status').textContent = e.message; }
}
$('#workspace-propose-write').addEventListener('click', () => proposeWorkspace({ action: 'write', path: $('#workspace-path').value, content: $('#workspace-content').value }));
$('#workspace-propose-command').addEventListener('click', () => proposeWorkspace({ action: 'command', command: $('#workspace-command').value }));
