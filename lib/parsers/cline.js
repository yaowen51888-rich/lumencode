import { readFileSync } from 'fs';
import { join, dirname, basename } from 'path';
import { homedir } from 'os';
import { BaseParser, walkFiles, splitMulti, epochMsToISO } from './base.js';
import { createUsageRecord } from '../models/usage-record.js';

const EDITORS = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium'];
const EXTENSION_DIR = join('User', 'globalStorage', 'saoudrizwan.claude-dev');

function defaultRoots() {
  const home = homedir();
  const bases = [
    process.env.APPDATA || join(process.env.USERPROFILE || home, 'AppData', 'Roaming'),
    join(home, 'Library', 'Application Support'),
    process.env.XDG_CONFIG_HOME || join(home, '.config'),
  ];
  return [join(home, '.cline'), ...bases.flatMap(base => EDITORS.map(editor => join(base, editor, EXTENSION_DIR)))];
}

function sourceFiles(root) {
  const files = [];
  for (const [relative, kind] of [['tasks', 'task'], [join('data', 'tasks'), 'task'], [join('data', 'sessions'), 'cli'], ['sessions', 'cli']]) {
    files.push(...walkFiles(join(root, relative), (_path, _stat, name) => {
      return kind === 'task' ? name === 'ui_messages.json' : name.endsWith('.messages.json');
    }).map(path => ({ path, kind })));
  }
  return files;
}

function validModel(value) {
  return typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'unknown';
}

function countersValid(values) {
  return values.every(v => Number.isSafeInteger(v) && v >= 0);
}

function timestampOf(message) {
  if (message.ts !== undefined) return epochMsToISO(message.ts);
  if (typeof message.timestamp !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(message.timestamp)) return '';
  const date = new Date(message.timestamp);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function costOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export class ClineParser extends BaseParser {
  getInfo() {
    return { name: 'cline', displayName: 'Cline', defaultDir: '~/.cline', envVar: 'CLINE_DATA_DIR' };
  }

  getDataDirs(config) {
    if (config.clineDir) return splitMulti(config.clineDir);
    if (process.env.CLINE_DATA_DIR) return splitMulti(process.env.CLINE_DATA_DIR);
    return [...new Set(defaultRoots())];
  }

  async detect(config) {
    return this.getDataDirs(config).some(root => sourceFiles(root).length > 0);
  }

  async parse(config) {
    const records = [];
    for (const root of this.getDataDirs(config)) {
      for (const { path, kind } of sourceFiles(root)) {
        try {
          const value = JSON.parse(readFileSync(path, 'utf8'));
          records.push(...(kind === 'task' ? this._parseTask(value, path) : this._parseCli(value, path)));
        } catch { /* 单个损坏任务不影响其他任务 */ }
      }
    }
    return records;
  }

  _parseTask(messages, filePath) {
    if (!Array.isArray(messages)) return [];
    const taskId = basename(dirname(filePath));
    const records = [];
    for (const message of messages) {
      if (message?.type !== 'say' || message.say !== 'api_req_started' || message.partial === true) continue;
      if (!validModel(message.modelInfo?.modelId)) continue;
      let usage;
      try { usage = JSON.parse(message.text); } catch { continue; }
      const values = [usage.tokensIn, usage.tokensOut, usage.cacheReads, usage.cacheWrites];
      if (!countersValid(values) || values.every(v => v === 0)) continue;
      const timestamp = timestampOf(message);
      if (!timestamp) continue;
      records.push(createUsageRecord({
        timestamp, tool: 'cline', sessionId: `task:${taskId}`, model: message.modelInfo.modelId,
        inputTokens: values[0], outputTokens: values[1], cacheReadTokens: values[2], cacheWriteTokens: values[3],
        costUSD: costOf(usage.cost), metadata: { type: 'assistant', source: 'extension' },
      }));
    }
    return records;
  }

  _parseCli(value, filePath) {
    if (!Array.isArray(value?.messages)) return [];
    const sessionId = basename(dirname(filePath));
    const records = [];
    for (const message of value.messages) {
      if (message?.role !== 'assistant' || !validModel(message.modelInfo?.id)) continue;
      const metrics = message.metrics || {};
      const values = [metrics.inputTokens, metrics.outputTokens, metrics.cacheReadTokens, metrics.cacheWriteTokens];
      if (!countersValid(values) || values.every(v => v === 0)) continue;
      const inputTokens = values[0] - values[2] - values[3];
      if (inputTokens < 0 || !Number.isSafeInteger(inputTokens)) continue;
      const timestamp = timestampOf(message);
      if (!timestamp) continue;
      records.push(createUsageRecord({
        timestamp, tool: 'cline', sessionId: `cli:${sessionId}`, model: message.modelInfo.id,
        inputTokens, outputTokens: values[1], cacheReadTokens: values[2], cacheWriteTokens: values[3],
        costUSD: costOf(metrics.cost), metadata: { type: 'assistant', source: 'cli', messageId: message.id || '' },
      }));
    }
    return records;
  }
}
