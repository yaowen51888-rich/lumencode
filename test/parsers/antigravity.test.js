import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { AntigravityParser } from '../../lib/parsers/antigravity.js';

function varint(value) {
  const bytes = [];
  let n = BigInt(value);
  do {
    const byte = Number(n & 0x7fn);
    n >>= 7n;
    bytes.push(byte | (n ? 0x80 : 0));
  } while (n);
  return Uint8Array.from(bytes);
}

function fieldVarint(number, value) {
  return concat(varint(number << 3), varint(value));
}

function fieldBytes(number, value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return concat(varint((number << 3) | 2), varint(bytes.length), bytes);
}

function concat(...parts) {
  const size = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function timestamp(seconds) {
  return concat(fieldVarint(1, seconds));
}

function usage(messageId, output = 20) {
  return concat(
    fieldVarint(2, 100), fieldVarint(3, output), fieldVarint(4, 10), fieldVarint(5, 30),
    fieldBytes(7, messageId), fieldVarint(9, 5),
  );
}

function generation(idx, messageId, output = 20, model = 'Gemini 2.5 Pro') {
  const chat = concat(
    ...(model ? [fieldBytes(19, model)] : []),
    fieldBytes(4, usage(messageId, output)),
    fieldBytes(9, fieldBytes(4, timestamp(1793491260 + idx))),
    fieldBytes(17, fieldBytes(2, usage(messageId, output))), // primary 的 retry 镜像，不应重复计数
  );
  return concat(fieldBytes(1, chat));
}

test('AntigravityParser - 解码 gen/steps，镜像去重、跨表去重和模型继承', async () => {
  const root = join(tmpdir(), `lumencode-antigravity-${process.pid}-${Date.now()}`);
  const conversations = join(root, 'conversations');
  mkdirSync(conversations, { recursive: true });
  const SQL = await (await import('sql.js')).default();
  const db = new SQL.Database();
  db.run('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  db.run('CREATE TABLE steps (idx INTEGER, metadata BLOB)');
  db.run('INSERT INTO gen_metadata VALUES (?, ?)', [1, generation(1, 'message-1', 20)]);
  db.run('INSERT INTO gen_metadata VALUES (?, ?)', [2, generation(2, 'message-1', 30)]); // 同 id 较大快照替代
  db.run('INSERT INTO gen_metadata VALUES (?, ?)', [3, generation(3, 'message-2', 40, '')]); // 继承上一模型
  const step = concat(
    fieldBytes(9, usage('message-2', 40)), // 与 generation 3 同 id，不重复
    fieldBytes(24, fieldBytes(12, 'Gemini 2.5 Flash')),
    fieldBytes(8, timestamp(1793491263)),
  );
  db.run('INSERT INTO steps VALUES (?, ?)', [1, step]);
  writeFileSync(join(conversations, 'session-a.db'), Buffer.from(db.export()));
  db.close();

  try {
    const parser = new AntigravityParser();
    assert.equal(await parser.detect({ antigravityDir: root }), true);
    const records = await parser.parse({ antigravityDir: root });

    assert.equal(records.length, 2);
    const first = records.find(r => r.metadata.messageId === 'message-1');
    const second = records.find(r => r.metadata.messageId === 'message-2');
    assert.equal(first.outputTokens, 30);
    assert.equal(first.inputTokens, 100);
    assert.equal(first.cacheReadTokens, 30);
    assert.equal(first.cacheWriteTokens, 10);
    assert.equal(first.model, 'gemini-2.5-pro');
    assert.equal(second.outputTokens, 40);
    assert.equal(second.model, 'gemini-2.5-pro');
    assert.ok(records.every(r => r.sessionId === 'session-a' && r.tool === 'antigravity'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('AntigravityParser - 无 ID retry 通过共享 step 身份跨 gen/steps 去重', async () => {
  const root = join(tmpdir(), `lumencode-antigravity-retry-${process.pid}-${Date.now()}`);
  const conversations = join(root, 'conversations');
  mkdirSync(conversations, { recursive: true });
  const SQL = await (await import('sql.js')).default();
  const db = new SQL.Database();
  db.run('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  db.run('CREATE TABLE steps (idx INTEGER, metadata BLOB)');
  const primary = usage('', 20);
  const retry = usage('', 25);
  const chat = concat(
    fieldBytes(19, 'Gemini 2.5 Pro'), fieldBytes(4, primary),
    fieldBytes(9, fieldBytes(4, timestamp(1793491260))),
    fieldBytes(17, fieldBytes(2, retry)),
  );
  db.run('INSERT INTO gen_metadata VALUES (?, ?)', [1, concat(fieldBytes(1, chat), fieldVarint(2, 1))]);
  const step = concat(
    fieldBytes(9, primary), fieldBytes(28, fieldBytes(2, retry)),
    fieldBytes(24, fieldBytes(12, 'Gemini 2.5 Pro')), fieldBytes(8, timestamp(1793491261)),
  );
  db.run('INSERT INTO steps VALUES (?, ?)', [1, step]);
  writeFileSync(join(conversations, 'session-retry.db'), Buffer.from(db.export()));
  db.close();

  try {
    const records = await new AntigravityParser().parse({ antigravityDir: root });
    assert.equal(records.length, 2);
    assert.deepEqual(records.map(r => r.outputTokens).sort((a, b) => a - b), [20, 25]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('AntigravityParser - 无 ID 且同时间同 input/output 的不同内部事件不碰撞', async () => {
  const root = join(tmpdir(), `lumencode-antigravity-collision-${process.pid}-${Date.now()}`);
  const conversations = join(root, 'conversations');
  mkdirSync(conversations, { recursive: true });
  const SQL = await (await import('sql.js')).default();
  const db = new SQL.Database();
  db.run('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  const generationAt = (cacheRead) => {
    const usageWithoutId = concat(fieldVarint(2, 100), fieldVarint(3, 20), fieldVarint(5, cacheRead));
    const chat = concat(fieldBytes(19, 'Gemini 2.5 Pro'), fieldBytes(4, usageWithoutId), fieldBytes(9, fieldBytes(4, timestamp(1793491260))));
    return fieldBytes(1, chat);
  };
  db.run('INSERT INTO gen_metadata VALUES (?, ?)', [1, generationAt(10)]);
  db.run('INSERT INTO gen_metadata VALUES (?, ?)', [2, generationAt(20)]);
  writeFileSync(join(conversations, 'session-collision.db'), Buffer.from(db.export()));
  db.close();

  try {
    const records = await new AntigravityParser().parse({ antigravityDir: root });
    assert.equal(records.length, 2);
    assert.deepEqual(records.map(r => r.cacheReadTokens).sort((a, b) => a - b), [10, 20]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
