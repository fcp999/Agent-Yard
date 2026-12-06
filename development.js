// Executes a finite plan/build/test/review cycle with the existing workspace API.

/**
 * Extract a JSON object from a model answer that may be fenced or surrounded by
 * harmless prose. Returns null when no parseable object can be recovered.
 */
export function parseModelJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text
    .trim()
    .replace(/^\x60\x60\x60(?:json)?\s*/i, '')
    .replace(/\s*\x60\x60\x60$/, '');
  const candidates = [trimmed];
  if (!/^\s*[{\[]/.test(text)) {
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Try the next bounded candidate; no retry against the model yet.
    }
  }
  return null;
}

function validFiles(object) {
  if (!object) {
    throw new Error('Builder response expected a JSON object containing a files array');
  }
  if (!Array.isArray(object.files) || object.files.length > 12) {
    throw new Error('Builder must return up to 12 files');
  }
  for (const file of object.files) {
    if (typeof file?.path !== 'string' || typeof file?.content !== 'string') {
      throw new Error('Invalid file');
    }
  }
  return object;
}

export async function develop({ task, id, workspaces, generate, onProgress, signal, cycles = 3 }) {
  const history = [];
  let previousSignature = null;
  const plan = await generate('architect', task);
  for (let attempt = 1; attempt <= Math.min(5, cycles); attempt++) {
    if (signal.aborted) throw new Error('Mission cancelled');
    const files = (await workspaces.list(id)).filter(f => f.type === 'file').slice(0, 20);
    const existing = await Promise.all(files.map(async f => ({ path: f.path, content: (await workspaces.read(id, f.path)).slice(0, 8000) })));
    const builderText = await generate('builder', JSON.stringify({ task, plan, existing, history,
      format: 'Return JSON only: {"files":[{"path":"relative/path","content":"complete file text"}],"notes":"summary"}' }));
    const obj = validFiles(parseModelJson(builderText));
    const changed = [];
    for (const file of obj.files) {
      const ticket = await workspaces.propose(id, 'write', file);
      const outcome = await workspaces.decide(ticket.id, true);
      if (outcome.status !== 'complete') throw new Error(outcome.result || 'Write failed');
      changed.push(file.path);
    }
    await onProgress({ attempt, action: 'write', files: changed });
    const ticket = await workspaces.propose(id, 'command', { command: 'node-test' });
    const result = await workspaces.decide(ticket.id, true);
    const reviewText = await generate('reviewer', JSON.stringify({ task, plan, changed, result }));
    const review = parseModelJson(reviewText);
    if (typeof review?.pass !== 'boolean') throw new Error('Reviewer must return {"pass":boolean,"feedback":"reason"}');
    const entry = { attempt, files: changed, test: result.status, testOutput: result.result, review };
    history.push(entry);
    await onProgress(entry);
    if (result.status === 'complete' && review.pass === true) return { status: 'complete', plan, history };
    const signature = JSON.stringify({
      files: obj.files.map(file => [file.path, file.content]).sort(([a], [b]) => a.localeCompare(b)),
      test: result.status,
      testOutput: result.result,
      review,
    });
    if (signature === previousSignature) {
      entry.noProgress = true;
      return { status: 'stalled', reason: 'Two consecutive cycles produced identical files, test output, and review.', plan, history };
    }
    previousSignature = signature;
  }
  return { status: 'needs-review', plan, history };
}
