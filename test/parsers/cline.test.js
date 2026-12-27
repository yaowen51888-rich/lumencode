import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { ClineParser } from '../../lib/parsers/cline.js';

function root(name) {
  return join(tmpdir(), `lumencode-cline-${name}-${process.pid}-${Date.now()}`);
}

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

test('ClineParser - extension api_req_started 完整记录与无效记录过滤', async () => {
  const dir = root('extension');
  const file = join(dir, 'tasks', 'task-a', 'ui_messages.json');
  writeJson(file, [
    { ts: 1790856000000, type: 'say', say: 'api_req_started', modelInfo: { modelId: 'claude-sonnet-4-20250514' }, text: JSON.stringify({ tokensIn: 100, tokensOut: 20, cacheReads: 5, cacheWrites: 10, cost: 0.001 }) },
    { ts: 1790856000001, type: 'say', say: 'api_req_started', partial: true, modelInfo: { modelId: 'claude-sonnet-4-20250514' }, text: JSON.stringify({ tokensIn: 500, tokensOut: 50, cacheReads: 10, cacheWrites: 10 }) },
    { ts: 1790856000002, type: 'say', say: 'api_req_started', modelInfo: { modelId: 'UNKNOWN' }, text: JSON.stringify({ tokensIn: 500, tokensOut: 50, cacheReads: 10, cacheWrites: 10 }) },
    { ts: 1790856000003, type: 'say', say: 'deleted_api_reqs', modelInfo: { modelId: 'claude-sonnet-4-20250514' }, text: JSON.stringify({ tokensIn: 15, tokensOut: 5, cacheReads: 1, cacheWrites: 2 }) },
    { ts: 1790856000004, type: 'say', say: 'api_req_started', modelInfo: { modelId: 'claude-sonnet-4-20250514' }, text: JSON.stringify({ tokensIn: 0, tokensOut: 0, cacheReads: 0, cacheWrites: 0 }) },
  ]);
  try {
    const parser = new ClineParser();
    assert.equal(await parser.detect({ clineDir: dir }), true);
    const records = await parser.parse({ clineDir: dir });
    assert.equal(records.length, 1);
    assert.equal(records[0].sessionId, 'task:task-a');
    assert.equal(records[0].inputTokens, 100);
    assert.equal(records[0].outputTokens, 20);
    assert.equal(records[0].cacheReadTokens, 5);
    assert.equal(records[0].cacheWriteTokens, 10);
    assert.equal(records[0].costUSD, 0.001);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ClineParser - CLI 输入扣缓存并跳过不一致 counters', async () => {
  const dir = root('cli');
  const file = join(dir, 'data', 'sessions', 'session-a', 'session-a.messages.json');
  writeJson(file, { version: 1, sessionId: 'session-a', messages: [
    { role: 'assistant', ts: 1793491260000, id: 'a1', modelInfo: { id: 'claude-sonnet-4-20250514' }, metrics: { inputTokens: 100, outputTokens: 15, cacheReadTokens: 25, cacheWriteTokens: 10, cost: 0 } },
    { role: 'assistant', ts: 1793491260000, id: 'a2', modelInfo: { id: 'claude-sonnet-4-20250514' }, metrics: { inputTokens: 120, outputTokens: 16, cacheReadTokens: 20, cacheWriteTokens: 10, cost: 0.0002 } },
    { role: 'assistant', ts: 1793491320000, id: 'missing', modelInfo: { id: 'claude-sonnet-4-20250514' }, metrics: { inputTokens: 10, outputTokens: 2, cacheWriteTokens: 1 } },
    { role: 'assistant', ts: 1793491440000, id: 'invalid', modelInfo: { id: 'claude-sonnet-4-20250514' }, metrics: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 2 } },
    { role: 'assistant', ts: 1793491500000, id: 'zero', modelInfo: { id: 'claude-sonnet-4-20250514' }, metrics: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  ] });
  try {
    const records = await new ClineParser().parse({ clineDir: dir });
    assert.equal(records.length, 2);
    assert.deepEqual(records.map(r => r.inputTokens), [65, 90]);
    assert.deepEqual(records.map(r => r.cacheReadTokens), [25, 20]);
    assert.deepEqual(records.map(r => r.costUSD), [0, 0.0002]);
    assert.ok(records.every(r => r.sessionId === 'cli:session-a'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
