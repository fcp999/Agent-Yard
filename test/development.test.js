import test from 'node:test';
import assert from 'node:assert/strict';

import { develop } from '../development.js';


test('autonomous development stops after two identical failed cycles', async () => {
  let ticket = 0;
  let builderCalls = 0;
  const progress = [];
  const workspaces = {
    list: async () => [],
    read: async () => '',
    propose: async (_id, action) => ({ id: String(++ticket), action }),
    decide: async (id) => ({
      status: 'complete',
      result: Number(id) % 2 === 0 ? 'Tests failed: same assertion' : 'Saved source.js',
    }),
  };
  const generate = async (role) => {
    if (role === 'architect') return 'Implement and test the feature.';
    if (role === 'builder') {
      builderCalls += 1;
      return JSON.stringify({ files: [{ path: 'source.js', content: 'export const value = 1;\n' }], notes: 'same attempt' });
    }
    return JSON.stringify({ pass: false, feedback: 'The same assertion still fails.' });
  };
  const result = await develop({
    task: 'Fix the assertion.', id: 'mission', workspaces, generate,
    onProgress: async event => progress.push(event),
    signal: new AbortController().signal, cycles: 5,
  });
  assert.equal(result.status, 'stalled');
  assert.equal(builderCalls, 2);
  assert.equal(result.history.length, 2);
  assert.equal(result.history[1].noProgress, true);
  assert.match(result.reason, /identical files/);
  assert.ok(progress.length >= 4);
});
