import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { ZcodeParser } from '../../lib/parsers/zcode.js';

test('ZcodeParser - 读取 completed 使用记录并拆分缓存', async () => {
  const root = join(tmpdir(), `lumencode-zcode-${process.pid}-${Date.now()}`);
  const dbDir = join(root, 'cli', 'db');
  mkdirSync(dbDir, { recursive: true });
  const SQL = await (await import('sql.js')).default();
  const db = new SQL.Database();
  db.run(`CREATE TABLE model_usage (
    id TEXT, session_id TEXT, started_at INTEGER, model_id TEXT, status TEXT,
    input_tokens INTEGER, output_tokens INTEGER,
    cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER,
    computed_total_tokens INTEGER, provider_id TEXT
  )`);
  db.run('CREATE TABLE session (id TEXT, directory TEXT, version TEXT)');
  db.run("INSERT INTO session VALUES ('z-session', 'D:/repo', 'v1')");
  db.run("INSERT INTO model_usage VALUES ('u1', 'z-session', 1793491260000, 'glm-5.4', 'completed', 100, 20, 10, 30, 150, 'zai')");
  db.run("INSERT INTO model_usage VALUES ('u2', 'z-session', 1793491261000, 'glm-5.4', 'running', 999, 99, 0, 0, 1098, 'zai')");
  writeFileSync(join(dbDir, 'db.sqlite'), Buffer.from(db.export()));
  db.close();

  try {
    const parser = new ZcodeParser();
    assert.equal(await parser.detect({ zcodeDir: root }), true);
    const records = await parser.parse({ zcodeDir: root });

    assert.equal(records.length, 1);
    assert.equal(records[0].tool, 'zcode');
    assert.equal(records[0].sessionId, 'z-session');
    assert.equal(records[0].model, 'glm-5.4');
    assert.equal(records[0].inputTokens, 60);
    assert.equal(records[0].outputTokens, 20);
    assert.equal(records[0].cacheWriteTokens, 10);
    assert.equal(records[0].cacheReadTokens, 30);
    assert.equal(records[0].project, 'D:/repo');
    assert.equal(records[0].metadata.provider, 'zai');
    assert.equal(records[0].timestamp, '2026-11-01T00:01:00.000Z');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
