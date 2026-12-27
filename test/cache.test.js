import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, readdirSync, utimesSync } from 'fs';
import { join } from 'path';
import { getCachedFileRecords, invalidateFileCache, getFileCacheStats } from '../lib/cache.js';

const testDir = join(process.cwd(), 'test', '__tmp_cache__');
const cacheDir = join(testDir, 'cache');
const sourceDir = join(testDir, 'source');
let previousCacheDir;

function assistantLine(id, output, text = '', toolId = '') {
  return JSON.stringify({
    type: 'assistant', requestRef: `req-${id}`, timestamp: '2026-12-26T10:00:00Z', sessionId: 's1',
    message: {
      id, role: 'assistant', model: 'claude-opus-5-5',
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...(toolId ? [{ type: 'tool_use', id: toolId, name: 'Read', input: { file_path: `${toolId}.js` } }] : []),
      ],
    },
    usage: { input_tokens: 100, output_tokens: output },
  }) + '\n';
}

function writeSource(name, content) {
  const filePath = join(sourceDir, name);
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

test.beforeEach(() => {
  previousCacheDir = process.env.LUMENCODE_CACHE_DIR;
  rmSync(testDir, { recursive: true, force: true });
  mkdirSync(sourceDir, { recursive: true });
  process.env.LUMENCODE_CACHE_DIR = cacheDir;
  invalidateFileCache();
});

test.afterEach(() => {
  if (previousCacheDir === undefined) delete process.env.LUMENCODE_CACHE_DIR;
  else process.env.LUMENCODE_CACHE_DIR = previousCacheDir;
  rmSync(testDir, { recursive: true, force: true });
});

test('cache - 清空内存后从磁盘快照恢复且不读源文件', () => {
  const filePath = writeSource('disk.jsonl', assistantLine('msg-disk', 10));
  assert.equal(getCachedFileRecords(filePath).length, 1);

  invalidateFileCache();
  const records = getCachedFileRecords(filePath);

  assert.equal(records.length, 1);
  assert.equal(records[0].outputTokens, undefined, 'normalized record 使用 tokens.output');
  assert.equal(records[0].tokens.output, 10);
  assert.deepEqual(getFileCacheStats(), { memoryHits: 0, diskHits: 1, appendReads: 0, fullReads: 0, bytesRead: 0 });
});

test('cache - 追加文件只读新增字节', () => {
  const first = assistantLine('msg-append-1', 10);
  const second = assistantLine('msg-append-2', 20);
  const filePath = writeSource('append.jsonl', first);
  getCachedFileRecords(filePath);

  writeFileSync(filePath, second, { flag: 'a', encoding: 'utf8' });
  const records = getCachedFileRecords(filePath);
  const stats = getFileCacheStats();

  assert.equal(records.length, 2);
  assert.equal(stats.appendReads, 1);
  assert.equal(stats.bytesRead, Buffer.byteLength(first) + Buffer.byteLength(second));
});

test('cache - 文件缩小时放弃 offset 并全量重读', () => {
  const filePath = writeSource('truncate.jsonl', assistantLine('msg-old-1', 10) + assistantLine('msg-old-2', 20));
  getCachedFileRecords(filePath);

  writeFileSync(filePath, assistantLine('msg-new', 30), 'utf8');
  const records = getCachedFileRecords(filePath);

  assert.equal(records.length, 1);
  assert.equal(records[0].messageId, 'msg-new');
  assert.equal(getFileCacheStats().fullReads, 2);
});

test('cache - 同大小但 mtime 改变时全量重读', () => {
  const filePath = writeSource('rewrite.jsonl', assistantLine('msg-old', 10));
  getCachedFileRecords(filePath);

  writeFileSync(filePath, assistantLine('msg-new', 10), 'utf8');
  const future = new Date(Date.now() + 5000);
  utimesSync(filePath, future, future);
  const records = getCachedFileRecords(filePath);

  assert.equal(records[0].messageId, 'msg-new');
  assert.equal(getFileCacheStats().fullReads, 2);
});

test('cache - 尾部半行下次连同追加内容重读', () => {
  const complete = assistantLine('msg-complete', 10);
  const partial = '{"type":"assistant","message":{"id":"msg-partial"';
  const filePath = writeSource('partial.jsonl', complete + partial);
  assert.equal(getCachedFileRecords(filePath).length, 1);

  writeFileSync(filePath, ',"role":"assistant","content":[]},"usage":{"output_tokens":20}}\n', { flag: 'a', encoding: 'utf8' });
  const records = getCachedFileRecords(filePath);

  assert.equal(records.length, 2);
  assert.equal(records[1].messageId, 'msg-partial');
  assert.equal(records[1].tokens.output, 20);
});

test('cache - 损坏快照回退全量解析', () => {
  const filePath = writeSource('corrupt.jsonl', assistantLine('msg-corrupt', 10));
  getCachedFileRecords(filePath);
  const snapshot = readdirSync(cacheDir).find(f => f.endsWith('.json'));
  writeFileSync(join(cacheDir, snapshot), '{broken', 'utf8');

  invalidateFileCache();
  const records = getCachedFileRecords(filePath);

  assert.equal(records.length, 1);
  assert.equal(records[0].messageId, 'msg-corrupt');
  assert.equal(getFileCacheStats().fullReads, 1);
});

test('cache - 同一 Claude 响应跨追加合并且不重复 tool_use', () => {
  const filePath = writeSource('stream.jsonl', assistantLine('msg-stream', 10, '分析', 'tool-1'));
  getCachedFileRecords(filePath);

  writeFileSync(filePath, assistantLine('msg-stream', 30, '完成', 'tool-2') + assistantLine('msg-stream', 30, '完成', 'tool-2'), { flag: 'a', encoding: 'utf8' });
  const records = getCachedFileRecords(filePath);

  assert.equal(records.length, 1);
  assert.equal(records[0].text, '分析完成完成');
  assert.equal(records[0].tokens.output, 30);
  assert.deepEqual(records[0].toolCalls.map(t => t.id), ['tool-1', 'tool-2']);
});
