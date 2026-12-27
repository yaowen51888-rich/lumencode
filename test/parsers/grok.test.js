import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { GrokParser } from '../../lib/parsers/grok.js';

test('GrokParser - 完成 turn 按模型拆分缓存与成本，非完成事件忽略', async () => {
  const root = join(tmpdir(), `lumencode-grok-${process.pid}-${Date.now()}`);
  const sessionDir = join(root, 'sessions', 'project', 'session-dir');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'summary.json'), JSON.stringify({ info: { id: 'grok-session', cwd: 'D:/repo' }, current_model_id: 'grok-4.5-build' }));
  const lines = [
    { timestamp: 1793491260, params: { sessionId: 'grok-session', update: { sessionUpdate: 'in_progress' } } },
    { timestamp: 1793491260, params: { sessionId: 'grok-session', _meta: { eventId: 'event-1', agentTimestampMs: 1793491265000 }, update: { sessionUpdate: 'turn_completed', usage: { modelUsage: {
      'grok-4.5-build': { inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, cacheCreationTokens: 10, reasoningTokens: 5, costUsdTicks: 25000000 },
      'grok-4.1-build': { inputTokens: 50, outputTokens: 10, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, costUsdTicks: 0 },
    } } } } },
    { timestamp: 1793491260, params: { sessionId: 'grok-session', _meta: { eventId: 'event-1', agentTimestampMs: 1793491265000 }, update: { sessionUpdate: 'turn_completed', usage: { modelUsage: {
      'grok-4.5-build': { inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, cacheCreationTokens: 10, reasoningTokens: 5, costUsdTicks: 25000000 },
    } } } } },
  ];
  writeFileSync(join(sessionDir, 'updates.jsonl'), lines.map(JSON.stringify).join('\n'));

  try {
    const parser = new GrokParser();
    assert.equal(await parser.detect({ grokDir: root }), true);
    const records = await parser.parse({ grokDir: root });

    assert.equal(records.length, 2);
    const first = records.find(r => r.model === 'grok-4.5-build');
    const second = records.find(r => r.model === 'grok-4.1-build');
    assert.equal(first.inputTokens, 60);
    assert.equal(first.cacheReadTokens, 30);
    assert.equal(first.cacheWriteTokens, 10);
    assert.equal(first.outputTokens, 20);
    assert.equal(first.metadata.reasoningOutputTokens, 5);
    assert.equal(first.costUSD, 0.0025);
    assert.equal(first.timestamp, '2026-11-01T00:01:05.000Z');
    assert.equal(first.project, 'D:/repo');
    assert.equal(second.costUSD, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
