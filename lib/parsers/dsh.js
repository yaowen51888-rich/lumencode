import { readFileSync, existsSync } from 'fs';
import { join, dirname, basename } from 'path';
import { BaseParser, num, walkFiles, epochMsToISO } from './base.js';
import { createUsageRecord } from '../models/usage-record.js';

function sessionGeneration(filePath) {
  const match = basename(filePath).match(/^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/);
  return match ? { generation: Number(match[1] || 1), compressed: !!match[2] } : null;
}

function latestSessionFiles(root) {
  const latest = new Map();
  for (const file of walkFiles(join(root, 'sessions'), (path) => sessionGeneration(path) !== null)) {
    const generation = sessionGeneration(file).generation;
    const dir = dirname(file);
    const previous = latest.get(dir);
    if (!previous || generation > previous.generation || (generation === previous.generation && file < previous.file)) {
      latest.set(dir, { file, generation });
    }
  }
  return [...latest.values()].map(v => v.file);
}

async function readDshText(filePath) {
  const data = readFileSync(filePath);
  if (!filePath.endsWith('.zstd')) return data.toString('utf8');
  const { Decompress } = await import('fzstd');
  const chunks = [];
  try {
    const decoder = new Decompress(chunk => chunks.push(chunk));
    // 正在写入的日志可能含不完整 frame；保留已经解出的完整部分。
    decoder.push(data, false);
  } catch { /* 保留坏帧前的输出 */ }
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
}

function streamUsage(stream) {
  let usage = null;
  for (const item of stream || []) {
    if (item?.chunk?.type === 'usage' && item.chunk.usage) usage = item.chunk.usage;
  }
  return usage;
}

export class DshParser extends BaseParser {
  getInfo() {
    return { name: 'dsh', displayName: 'DeepSeek Harness', defaultDir: '~/.dsh', envVar: 'DSH_HOME' };
  }

  async detect(config) {
    return this.getDataDirs(config).some(dir => existsSync(join(dir, 'sessions')));
  }

  async parse(config) {
    const records = [];
    const seen = new Set();
    for (const dir of this.getDataDirs(config)) {
      for (const file of latestSessionFiles(dir)) {
        const parsed = await this._parseFile(file);
        for (const record of parsed) {
          const key = `${record.sessionId}:${record.metadata.seq ?? record.timestamp}:${record.model}:${record.inputTokens}:${record.outputTokens}:${record.cacheReadTokens}:${record.cacheWriteTokens}`;
          if (seen.has(key)) continue;
          seen.add(key);
          records.push(record);
        }
      }
    }
    return records;
  }

  async _parseFile(filePath) {
    const records = [];
    let sessionId = basename(dirname(filePath));
    let createdAt = '';
    let project = '';
    let model = '';
    let provider = '';
    try {
      const text = await readDshText(filePath);
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const data = event.data || {};
        if (event.type === 'session') {
          sessionId = event.id || sessionId;
          createdAt = epochMsToISO(event.createdAt);
          project = event.cwd || '';
          continue;
        }
        if (event.type === 'request/header' || event.type === 'request/context') {
          const route = data.header?.config || data;
          if (route.model) {
            model = route.model;
            provider = route.provider || '';
          }
          continue;
        }
        if (event.type === 'session/end-seed' && data.inherited) {
          records.length = 0;
          continue;
        }
        const isAssistant = event.type === 'assistant/message' || event.type === 'assistant/attempt';
        const isCompaction = event.type === 'compaction/summary';
        if (!isAssistant && !isCompaction) continue;
        const usage = data.usage || streamUsage(data.stream);
        if (!usage) continue;
        const timestamp = epochMsToISO(event.time) || createdAt;
        if (!timestamp) continue;
        const inputTokens = num(usage.inputTokens);
        const cacheReadTokens = num(usage.cacheReadTokens);
        const cacheWriteTokens = num(usage.cacheWriteTokens);
        let outputTokens = num(usage.outputTokens);
        if (usage.outputTokens === undefined && usage.inputTokens !== undefined) {
          outputTokens = Math.max(0, num(usage.totalTokens) - inputTokens - cacheReadTokens - cacheWriteTokens);
        }
        if (!inputTokens && !outputTokens && !cacheReadTokens && !cacheWriteTokens) continue;
        records.push(createUsageRecord({
          timestamp, tool: 'dsh', sessionId,
          model: (isCompaction ? data.model : model) || '',
          inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
          project,
          metadata: {
            type: 'assistant',
            seq: event.seq,
            provider: (isCompaction ? data.provider : provider) || '',
            compacted: isCompaction,
          },
        }));
      }
    } catch { /* 单个日志失败不影响其他会话 */ }
    return records;
  }
}
