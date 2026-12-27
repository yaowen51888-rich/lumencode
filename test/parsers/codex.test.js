import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { CodexParser } from '../../lib/parsers/codex.js';

const testDir = join(process.cwd(), 'test', '__tmp_codex__');

function tokenCountEvent(input, output, cached) {
  return JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-12-25T10:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          output_tokens: output,
          cached_input_tokens: cached,
        },
      },
    },
  });
}

function writeSession(lines) {
  rmSync(testDir, { recursive: true, force: true });
  mkdirSync(testDir, { recursive: true });
  const filePath = join(testDir, 'session.jsonl');
  writeFileSync(filePath, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'sess-1', cwd: 'D:/repo' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
    ...lines,
  ].join('\n'), 'utf8');
  return filePath;
}

test('CodexParser - input_tokens 含 cached，输入侧只计未缓存部分', () => {
  const filePath = writeSession([
    tokenCountEvent(100, 20, 60),
    tokenCountEvent(150, 35, 90),
  ]);
  try {
    const assistant = new CodexParser()._parseFile(filePath)
      .filter(r => r.metadata.type === 'assistant');

    assert.equal(assistant.length, 2);
    // 首条：input 100 含 cached 60 → 未缓存 40
    assert.equal(assistant[0].inputTokens, 40);
    assert.equal(assistant[0].cacheReadTokens, 60);
    assert.equal(assistant[0].outputTokens, 20);
    // 增量：input 50 含 cached 30 → 未缓存 20
    assert.equal(assistant[1].inputTokens, 20);
    assert.equal(assistant[1].cacheReadTokens, 30);
    assert.equal(assistant[1].outputTokens, 15);
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
});

test('CodexParser - cached 大于 input 的异常快照不产生负数', () => {
  const filePath = writeSession([tokenCountEvent(50, 10, 80)]);
  try {
    const assistant = new CodexParser()._parseFile(filePath)
      .filter(r => r.metadata.type === 'assistant');

    assert.equal(assistant.length, 1);
    assert.equal(assistant[0].inputTokens, 0);
    assert.equal(assistant[0].cacheReadTokens, 80);
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
});
