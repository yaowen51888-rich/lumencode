import { readFileSync, existsSync } from 'fs';
import { join, dirname, basename } from 'path';
import { BaseParser, num, walkFiles, epochMsToISO } from './base.js';
import { createUsageRecord } from '../models/usage-record.js';

function timestampOf(line) {
  const millis = num(line.params?._meta?.agentTimestampMs);
  if (millis > 0) return epochMsToISO(millis);
  const seconds = num(line.timestamp);
  return seconds > 0 ? epochMsToISO(seconds * 1000) : '';
}

function sessionMeta(updatesPath) {
  const sessionDir = dirname(updatesPath);
  const meta = { sessionId: basename(sessionDir), project: basename(dirname(sessionDir)), defaultModel: '' };
  try { meta.project = decodeURIComponent(meta.project); } catch { /* 保留原始路径段 */ }
  try {
    const summary = JSON.parse(readFileSync(join(sessionDir, 'summary.json'), 'utf8'));
    meta.sessionId = summary.info?.id || meta.sessionId;
    meta.project = summary.info?.cwd || summary.git_root_dir || meta.project;
    meta.defaultModel = summary.current_model_id || '';
  } catch { /* summary 可选 */ }
  return meta;
}

export class GrokParser extends BaseParser {
  getInfo() {
    return { name: 'grok', displayName: 'Grok Build CLI', defaultDir: '~/.grok', envVar: 'GROK_HOME' };
  }

  async detect(config) {
    return this.getDataDirs(config).some(dir => existsSync(join(dir, 'sessions')));
  }

  async parse(config) {
    const records = [];
    const seen = new Set();
    for (const dir of this.getDataDirs(config)) {
      for (const file of walkFiles(join(dir, 'sessions'), (_p, _s, name) => name === 'updates.jsonl')) {
        const meta = sessionMeta(file);
        let lines;
        try { lines = readFileSync(file, 'utf8').split('\n'); } catch { continue; }
        for (const line of lines) {
          if (!line.includes('turn_completed')) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          const update = event.params?.update;
          if (update?.sessionUpdate !== 'turn_completed' || !update.usage) continue;
          const timestamp = timestampOf(event);
          if (!timestamp) continue;
          const modelUsage = update.usage.modelUsage && Object.keys(update.usage.modelUsage).length
            ? update.usage.modelUsage
            : { [meta.defaultModel || 'unknown']: update.usage };
          for (const model of Object.keys(modelUsage).sort()) {
            const usage = modelUsage[model];
            const cacheReadTokens = num(usage.cachedReadTokens);
            const cacheWriteTokens = num(usage.cacheCreationTokens);
            const inputTokens = Math.max(0, num(usage.inputTokens) - cacheReadTokens - cacheWriteTokens);
            const outputTokens = num(usage.outputTokens);
            if (!inputTokens && !outputTokens && !cacheReadTokens && !cacheWriteTokens) continue;
            const eventId = event.params?._meta?.eventId || '';
            const key = eventId ? `${eventId}:${model}` : `${meta.sessionId}:${timestamp}:${model}:${inputTokens}:${outputTokens}:${cacheReadTokens}:${cacheWriteTokens}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const ticks = num(usage.costUsdTicks);
            records.push(createUsageRecord({
              timestamp, tool: 'grok', sessionId: event.params?.sessionId || meta.sessionId,
              model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
              costUSD: ticks > 0 ? ticks / 1e10 : null,
              project: meta.project,
              metadata: { type: 'assistant', eventId, reasoningOutputTokens: num(usage.reasoningTokens) },
            }));
          }
        }
      }
    }
    return records;
  }
}
