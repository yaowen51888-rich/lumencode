import { readFileSync, statSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { BaseParser, num, walkFiles, epochMsToISO } from './base.js';
import { createUsageRecord } from '../models/usage-record.js';

// ponytail: wire.jsonl 逐文件 mtime 缓存——CC 活动 mtime 抖动会触发 _parsedCache miss，
// 无缓存则每次全量重读+JSON.parse（实测 693ms）。同 cache.js 模式，逻辑零变更。
const _wireFileCache = new Map(); // path → { mtime, records }
const WIRE_CACHE_MAX = 500;

export class KimiParser extends BaseParser {
  getInfo() {
    // envVar: 参考名 KIMI_DATA_DIR 优先，旧名 KIMI_SHARE_DIR 兼容迁移
    return { name: 'kimi', displayName: 'Kimi CLI', defaultDir: '~/.kimi', envVar: ['KIMI_DATA_DIR', 'KIMI_SHARE_DIR'] };
  }

  getDataDirs(config) {
    const dirs = super.getDataDirs(config);
    if (!config.kimiDir && !process.env.KIMI_DATA_DIR && !process.env.KIMI_SHARE_DIR) {
      dirs.push(join(homedir(), '.kimi-code'));
    }
    return dirs;
  }

  async detect(config) {
    return this.getDataDirs(config).some(dir => {
      try { return statSync(join(dir, 'sessions')).isDirectory(); } catch { return false; }
    });
  }

  // 真实结构（实测 ~/.kimi）：sessions/<workdirHash>/<sessionId>/wire.jsonl
  //   wire.jsonl 每行 {timestamp, message:{type:"StatusUpdate", payload:{token_usage:{input_other,output,input_cache_read,input_cache_creation}, message_id, ...}}}
  //   token_usage 为单次调用值（非累积），直接映射；按 message_id 去重。
  //   参考 ccusage adapter/kimi/parser.rs：input_other → input tokens。
  //   model 不在日志中，用 kimi-for-coding 别名（pricing 已映射到 kimi-k2.5）。
  async parse(config, options = {}) {
    const records = [];
    const seen = new Set(); // 按 message_id 去重（旧格式，跨文件/根目录）
    for (const dir of this.getDataDirs(config)) {
      const sessionsDir = join(dir, 'sessions');
      if (!existsSync(sessionsDir)) continue;
      for (const wire of walkFiles(sessionsDir, (f, s, e) => e === 'wire.jsonl')) {
        const fileRecords = this._readWireCached(wire);
        for (const r of fileRecords) {
          const messageId = r.metadata?.messageId;
          if (messageId) {
            if (seen.has(messageId)) continue;
            seen.add(messageId);
          }
          records.push(r);
        }
      }
    }
    return records;
  }

  // mtime 命中返回缓存记录；否则读盘解析并缓存（含 zero-token 过滤，不含全局去重）
  _readWireCached(wirePath) {
    let mtimeMs;
    try { mtimeMs = statSync(wirePath).mtimeMs; }
    catch { return []; }
    const cached = _wireFileCache.get(wirePath);
    if (cached && cached.mtime === mtimeMs) return cached.records;

    const records = this._parseWireFile(wirePath);
    _wireFileCache.set(wirePath, { mtime: mtimeMs, records });
    while (_wireFileCache.size > WIRE_CACHE_MAX) {
      _wireFileCache.delete(_wireFileCache.keys().next().value);
    }
    return records;
  }

  _parseWireFile(wirePath) {
    const sessionId = this._sessionIdFromPath(wirePath);
    const out = [];
    let lines = [];
    try { lines = readFileSync(wirePath, 'utf-8').split('\n').filter(l => l.trim()); }
    catch { return out; }
    for (const line of lines) {
      let obj; try { obj = JSON.parse(line); } catch { continue; }
      if (obj?.type === 'usage.record') {
        // Kimi Code 同时写 turn 单次值与 session 累计值，只保留 turn。
        if (obj.usageScope !== 'turn' || !obj.usage) continue;
        const usage = obj.usage;
        const inputTokens = num(usage.inputOther);
        const outputTokens = num(usage.output);
        const cacheReadTokens = num(usage.inputCacheRead);
        const cacheWriteTokens = num(usage.inputCacheCreation);
        if (!inputTokens && !outputTokens && !cacheReadTokens && !cacheWriteTokens) continue;
        out.push(createUsageRecord({
          timestamp: epochMsToISO(obj.time), tool: 'kimi', sessionId,
          model: (obj.model || 'kimi-for-coding').replace(/^kimi-code\//, ''),
          inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
          costUSD: null, project: '',
          metadata: { type: 'assistant', source: 'usage.record' },
        }));
        continue;
      }
      const msg = obj?.message;
      const usage = msg?.type === 'StatusUpdate' ? msg?.payload?.token_usage : null;
      if (!usage) continue;
      const messageId = msg?.payload?.message_id;
      const inputTokens = num(usage.input_other) + num(usage.input);
      const outputTokens = num(usage.output);
      const cacheReadTokens = num(usage.input_cache_read);
      const cacheWriteTokens = num(usage.input_cache_creation);
      if (!inputTokens && !outputTokens && !cacheReadTokens && !cacheWriteTokens) continue;
      out.push(createUsageRecord({
        timestamp: toISO(obj.timestamp),
        tool: 'kimi', sessionId,
        model: 'kimi-for-coding',
        inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
        costUSD: null, project: '',
        metadata: { type: 'assistant', messageId, source: 'wire.jsonl' },
      }));
    }
    return out;
  }

  // 路径形如 .../sessions/<hash>/<sessionId>[/subagents/...]/wire.jsonl → 取 <sessionId>
  _sessionIdFromPath(wirePath) {
    const parts = wirePath.split(/[/\\]/);
    const idx = parts.lastIndexOf('sessions');
    if (idx >= 0 && idx + 2 < parts.length) return parts[idx + 2];
    return parts[parts.length - 2] || '';
  }

  async getVersion() { return null; }
}

// Kimi wire.jsonl timestamp 为 epoch 秒（浮点）；兜底当前时间
function toISO(ts) {
  const n = Number(ts);
  if (!n) return new Date().toISOString();
  return new Date(n * 1000).toISOString();
}
