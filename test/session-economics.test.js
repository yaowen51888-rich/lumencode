import test from 'node:test';
import assert from 'node:assert/strict';
import { groupBySessions, selectSessionEconomics } from '../lib/aggregate.js';

const assistant = (id, values = {}) => ({
  timestamp: '2026-12-27T10:00:00.000Z', tool: 'claude', sessionId: id,
  model: 'claude-opus-5-5', inputTokens: 100, outputTokens: 20,
  cacheReadTokens: 300, cacheWriteTokens: 100,
  costUSD: 1, project: 'D:/repo', metadata: { type: 'assistant' }, ...values,
});

const economicSession = (id, costUSD, totalTokens, endTime) => ({
  id, costUSD, totalTokens, endTime, startTime: endTime,
  project: 'D:/repo', requests: 1, models: ['claude-opus-5-5'], primaryTool: 'claude',
  cacheSaving: 0, cacheHitRate: null, hasUnpricedTokens: false, _records: [{ private: true }],
});

test('session economics aggregates attached child into root', () => {
  const [root] = groupBySessions([
    assistant('root', { costUSD: 1.25 }),
    assistant('child', {
      parentSessionId: 'root', costUSD: 0.75,
      inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0,
    }),
  ], { costMode: 'display' });

  assert.equal(root.costUSD, 2);
  assert.equal(root.totalTokens, 740);
  assert.equal(root.cacheHitRate, 400 / 700);
  assert.equal(root.hasUnpricedTokens, false);
  assert.equal('_records' in root, false);
});

test('session economics preserves legitimate zero display cost', () => {
  const [free] = groupBySessions([assistant('free', { costUSD: 0 })], { costMode: 'display' });
  assert.equal(free.costUSD, 0);
  assert.equal(free.hasUnpricedTokens, false);
});

test('session economics marks unknown model estimates', () => {
  const [unknown] = groupBySessions([assistant('unknown', {
    costUSD: null, model: 'definitely-unpriced-session-model-20261227',
  })], { costMode: 'calculate' });
  assert.equal(unknown.costUSD, 0);
  assert.equal(unknown.hasUnpricedTokens, true);
});

test('session economics distinguishes empty cache denominator', () => {
  const [session] = groupBySessions([assistant('empty', {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  })]);
  assert.equal(session.cacheHitRate, null);
});

test('selectSessionEconomics sorts cost, tokens and end time', () => {
  const sessions = [
    economicSession('a', 1, 100, '2026-12-27T10:00:00.000Z'),
    economicSession('b', 1, 200, '2026-12-27T09:00:00.000Z'),
    economicSession('c', 1, 200, '2026-12-27T11:00:00.000Z'),
  ];
  assert.deepEqual(selectSessionEconomics(sessions, 3).map(s => s.id), ['c', 'b', 'a']);
  assert.equal('_records' in selectSessionEconomics(sessions, 1)[0], false);
});

test('selectSessionEconomics limits to five by descending cost', () => {
  const sessions = [1, 1, 1, 2, 3, 4, 5].map((cost, index) =>
    economicSession(`s${index}`, cost, 100 + index, `2026-12-27T0${index}:00:00.000Z`));
  assert.deepEqual(selectSessionEconomics(sessions).map(s => s.id), ['s6', 's5', 's4', 's3', 's2']);
});
