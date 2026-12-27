import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { DshParser } from '../../lib/parsers/dsh.js';

function root() {
  return join(tmpdir(), `lumencode-dsh-${process.pid}-${Date.now()}-${Math.random()}`);
}

function writeSession(base, id, generation, lines) {
  const dir = join(base, 'sessions', 'project', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `session.v${generation}.jsonl`), lines.map(JSON.stringify).join('\n'));
}

const header = { type: 'session', version: 4, id: 'dsh-session', createdAt: 1791968400000, cwd: '/home/user/project' };
const route = { type: 'request/header', seq: 1, time: 1791968400100, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } } } };

test('DshParser - 只读最高 generation，并解析 settled/stream/compaction', async () => {
  const dir = root();
  try {
    writeSession(dir, 'dsh-session', 3, [header, route, { type: 'assistant/message', seq: 99, time: 1791968400000, data: { usage: { inputTokens: 999999, outputTokens: 999999 } } }]);
    writeSession(dir, 'dsh-session', 4, [header, route,
      { type: 'assistant/message', seq: 3, time: 1791968405000, data: { usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 8000, totalTokens: 9500 } } },
      { type: 'assistant/attempt', seq: 4, time: 1791972000000, data: { stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 50, outputTokens: 0 } } }] } },
      { type: 'compaction/summary', seq: 6, time: 1792107000000, data: { provider: 'deepseek-account', model: 'deepseek-flash', usage: { inputTokens: 19000, outputTokens: 800, totalTokens: 19800 } } },
    ]);

    const parser = new DshParser();
    assert.equal(await parser.detect({ dshDir: dir }), true);
    const records = await parser.parse({ dshDir: dir });

    assert.equal(records.length, 3);
    assert.deepEqual(records.map(r => r.inputTokens), [1200, 50, 19000]);
    assert.deepEqual(records.map(r => r.outputTokens), [300, 0, 800]);
    assert.equal(records[0].cacheReadTokens, 8000);
    assert.equal(records[0].model, 'deepseek-v4-pro');
    assert.equal(records[2].model, 'deepseek-flash');
    assert.ok(records.every(r => r.tool === 'dsh' && r.sessionId === 'dsh-session'));
    assert.equal(records[0].project, '/home/user/project');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DshParser - 同毫秒同用量但不同 seq 的独立事件均保留', async () => {
  const dir = root();
  try {
    writeSession(dir, 'dsh-session', 4, [header, route,
      { type: 'assistant/message', seq: 10, time: 1791968405000, data: { usage: { inputTokens: 100, outputTokens: 10 } } },
      { type: 'assistant/message', seq: 11, time: 1791968405000, data: { usage: { inputTokens: 100, outputTokens: 10 } } },
    ]);

    const records = await new DshParser().parse({ dshDir: dir });

    assert.equal(records.length, 2);
    assert.deepEqual(records.map(r => r.metadata.seq), [10, 11]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DshParser - fork 继承标记前的记录不计入', async () => {
  const dir = root();
  try {
    writeSession(dir, 'dsh-session', 4, [header, route,
      { type: 'assistant/message', seq: 1, time: 1791968405000, data: { usage: { inputTokens: 500, outputTokens: 50 } } },
      { type: 'session/end-seed', seq: 2, time: 1791968406000, data: { inherited: true } },
      { type: 'assistant/message', seq: 3, time: 1791968407000, data: { usage: { inputTokens: 100, outputTokens: 10 } } },
    ]);

    const records = await new DshParser().parse({ dshDir: dir });

    assert.equal(records.length, 1);
    assert.equal(records[0].inputTokens, 100);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
