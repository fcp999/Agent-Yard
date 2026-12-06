import test from 'node:test';
import assert from 'node:assert/strict';

import { develop, parseModelJson } from '../development.js';


test('parseModelJson extracts fenced or prose-wrapped objects only', () => {
  assert.deepEqual(parseModelJson('```json\n{"pass":true}\n```'), { pass: true });
  assert.deepEqual(parseModelJson('Here is the result: {"pass":false,"feedback":"x"}'), { pass: false, feedback: 'x' });
  assert.equal(parseModelJson('I could not comply.'), null);
  assert.equal(parseModelJson('[{"pass":true}]'), null);
  assert.equal(parseModelJson(undefined), null);
});


test('reviewer pass completes only when tests also passed', async () => {
  let builderCalls = 0;
  let ticket = 0;
  const workspaces = {
    list: async () => [],
    read: async () => '',
    propose: async (_id, action) => ({ id: action === 'command' ? '3' : '1', action }),
    decide: async (id) => ({
      status: id === '3' ? 'error' : 'complete',
      result: id === '3' ? 'Tests failed: assertion' : 'Saved source.js',
    }),
    // The test must fail even after the source write succeeds.
    decideOverride: true,
  };
  const generate = async (role) => {
    if (role === 'architect') return 'Implement.';
    if (role === 'builder') {
      builderCalls += 1;
      return JSON.stringify({ files: [{ path: 'a.js', content: 'export const a = 1;\n' }] });
    }
    return JSON.stringify({ pass: true, feedback: 'Looks acceptable.' });
  };
  const result = await develop({
    task: 'Test.', id: 'mission', workspaces, generate,
    onProgress: async () => {}, signal: new AbortController().signal, cycles: 2,
  });
  assert.equal(result.status, 'stalled');
  assert.equal(builderCalls, 2);
});


test('malformed builder output fails once without writing files', async () => {
  let tickets = 0;
  const workspaces = {
    list: async () => [],
    read: async () => '',
    propose: async () => { tickets += 1; return { id: '1' }; },
    decide: async () => ({ status: 'complete', result: 'unexpected' }),
  };
  const generate = async (role) => role === 'architect' ? 'Implement.' : 'NOT JSON';
  await assert.rejects(develop({
    task: 'Test.', id: 'mission', workspaces, generate,
    onProgress: async () => {}, signal: new AbortController().signal,
  }), /expected a JSON object/);
  assert.equal(tickets, 0);
});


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
