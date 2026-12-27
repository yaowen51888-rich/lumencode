import { readdirSync, statSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, openSync, readSync, closeSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { createHash } from 'crypto';
import { parseJsonlText, mergeClaudeRecords } from './parser.js';

const fileCache = new Map();
const CACHE_MAX_FILES = 200;
const CACHE_VERSION = 1;
const stats = { memoryHits: 0, diskHits: 0, appendReads: 0, fullReads: 0, bytesRead: 0 };

function snapshotPath(filePath) {
  const dir = process.env.LUMENCODE_CACHE_DIR || join(homedir(), '.lumencode', 'parse-cache');
  const key = createHash('sha256').update(filePath).digest('hex');
  return join(dir, `${key}.json`);
}

function readSnapshot(filePath) {
  try {
    const value = JSON.parse(readFileSync(snapshotPath(filePath), 'utf8'));
    if (value.version !== CACHE_VERSION || value.path !== filePath || !Array.isArray(value.records)) return null;
    if (!Number.isFinite(value.offset) || !Number.isFinite(value.size) || !Number.isFinite(value.mtimeMs)) return null;
    if (value.offset < 0 || value.size < 0 || value.offset > value.size) return null;
    return value;
  } catch {
    return null;
  }
}

function writeSnapshot(filePath, snapshot) {
  const target = snapshotPath(filePath);
  try {
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot), 'utf8');
    renameSync(tmp, target);
  } catch { /* 缓存不可写不影响报告，下次回退源文件 */ }
}

function readSourceRange(filePath, start, size) {
  const length = size - start;
  if (length <= 0) return '';
  const buffer = Buffer.alloc(length);
  const fd = openSync(filePath, 'r');
  try {
    let read = 0;
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, start + read);
      if (count === 0) break;
      read += count;
    }
    stats.bytesRead += read;
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function parseSource(text) {
  const newline = text.lastIndexOf('\n');
  const complete = newline >= 0 ? text.slice(0, newline + 1) : '';
  const tail = newline >= 0 ? text.slice(newline + 1) : text;
  const committed = parseJsonlText(complete);
  return { committed, tail, completeBytes: Buffer.byteLength(complete, 'utf8') };
}

// ponytail: 仅 Claude JSONL 使用持久 offset；Codex 累计事件需持久化解析状态，确认收益后再接入。
export function getCachedFileRecords(filePath) {
  const { mtimeMs, size } = statSync(filePath);
  const cached = fileCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    stats.memoryHits++;
    return cached.records;
  }

  const snapshot = readSnapshot(filePath);
  let records;
  let committed;
  let tail;
  if (snapshot && snapshot.mtimeMs === mtimeMs && snapshot.size === size) {
    stats.diskHits++;
    committed = snapshot.records;
    tail = snapshot.tail || '';
    records = mergeClaudeRecords([...committed, ...parseJsonlText(tail)]);
  } else {
    const canAppend = snapshot && snapshot.offset > 0 && snapshot.offset <= snapshot.size && size > snapshot.size;
    const start = canAppend ? snapshot.offset : 0;
    const parsed = parseSource(readSourceRange(filePath, start, size));
    if (canAppend) {
      stats.appendReads++;
      committed = mergeClaudeRecords([...snapshot.records, ...parsed.committed]);
    } else {
      stats.fullReads++;
      committed = parsed.committed;
    }
    tail = parsed.tail;
    const offset = start + parsed.completeBytes;
    records = mergeClaudeRecords([...committed, ...parseJsonlText(tail)]);
    writeSnapshot(filePath, { version: CACHE_VERSION, path: filePath, mtimeMs, size, offset, records: committed, tail });
  }

  fileCache.set(filePath, { mtimeMs, size, records });
  while (fileCache.size > CACHE_MAX_FILES) fileCache.delete(fileCache.keys().next().value);
  return records;
}

export function getFileCacheStats() {
  return { ...stats };
}

export function invalidateFileCache() {
  fileCache.clear();
  for (const key of Object.keys(stats)) stats[key] = 0;
}

// 扫描 claudeDir 及其 projects/ 一层的最大 mtime，用于检测日志被追加 / 项目增删。
// Web 与 MCP 共用同一份失效口径，避免长驻客户端（Cursor 等 stdio）读到陈旧缓存。
export function getClaudeDirMaxMtime(claudeDir) {
  if (!claudeDir || !existsSync(claudeDir)) return 0;
  let maxMtime = 0;
  try {
    const scan = (target) => {
      const entries = readdirSync(target, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(target, entry.name);
        const st = statSync(fullPath);
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        // 只深入 projects 目录一层，避免全盘扫描
        if (entry.isDirectory() && entry.name === 'projects') {
          const subEntries = readdirSync(fullPath, { withFileTypes: true });
          for (const sub of subEntries) {
            const subSt = statSync(join(fullPath, sub.name));
            if (subSt.mtimeMs > maxMtime) maxMtime = subSt.mtimeMs;
          }
        }
      }
    };
    scan(claudeDir);
  } catch { /* 忽略无权限等异常 */ }
  return maxMtime;
}
