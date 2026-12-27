import { readdirSync } from 'fs';
import { join, basename } from 'path';
import { homedir } from 'os';
import { BaseParser, splitMulti, epochMsToISO } from './base.js';
import { createUsageRecord } from '../models/usage-record.js';
import { openDb, pickTable } from './_sqlite.js';

// Antigravity 的 usage 存在 protobuf blob；这里只实现其 wire format，不引入 protobuf 包。
function readVarint(bytes, state) {
  let value = 0n;
  for (let i = 0; i < 10; i++) {
    if (state.offset >= bytes.length) throw new Error('truncated varint');
    const byte = bytes[state.offset++];
    value |= BigInt(byte & 0x7f) << BigInt(i * 7);
    if (!(byte & 0x80)) return value;
  }
  throw new Error('varint overflow');
}

function decodeFields(bytes) {
  const fields = [];
  const state = { offset: 0 };
  while (state.offset < bytes.length) {
    const tag = readVarint(bytes, state);
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (!number) throw new Error('invalid field');
    let value;
    if (wire === 0) value = readVarint(bytes, state);
    else if (wire === 1) {
      if (state.offset + 8 > bytes.length) throw new Error('truncated fixed64');
      state.offset += 8;
    } else if (wire === 5) {
      if (state.offset + 4 > bytes.length) throw new Error('truncated fixed32');
      state.offset += 4;
    } else if (wire === 2) {
      const length = readVarint(bytes, state);
      if (length > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('length overflow');
      const end = state.offset + Number(length);
      if (end > bytes.length) throw new Error('truncated bytes');
      value = bytes.subarray(state.offset, end);
      state.offset = end;
    } else throw new Error('unsupported wire type');
    fields.push({ number, value });
  }
  return fields;
}

function fieldVarint(fields, number) {
  return fields.findLast(f => f.number === number && typeof f.value === 'bigint')?.value;
}

function fieldBytes(fields, number) {
  return fields.find(f => f.number === number && f.value instanceof Uint8Array)?.value;
}

function fieldBytesAll(fields, number) {
  return fields.filter(f => f.number === number && f.value instanceof Uint8Array).map(f => f.value);
}

function fieldText(fields, number) {
  const values = fieldBytesAll(fields, number);
  const value = values[values.length - 1];
  if (!value) return '';
  try { return new TextDecoder().decode(value).trim(); } catch { return ''; }
}

function numberValue(value) {
  if (value === undefined) return 0;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function parseTimestamp(blob) {
  try {
    const fields = decodeFields(blob);
    const seconds = numberValue(fieldVarint(fields, 1));
    if (!seconds) return '';
    const nanos = Math.min(999999999, numberValue(fieldVarint(fields, 2)));
    return epochMsToISO(seconds * 1000 + Math.floor(nanos / 1000000));
  } catch { return ''; }
}

function parseUsage(blob) {
  try {
    const fields = decodeFields(blob);
    return {
      input: numberValue(fieldVarint(fields, 2)),
      output: numberValue(fieldVarint(fields, 3)),
      cacheWrite: numberValue(fieldVarint(fields, 4)),
      cacheRead: numberValue(fieldVarint(fields, 5)),
      reasoning: numberValue(fieldVarint(fields, 9)),
      messageId: fieldText(fields, 7),
      responseId: fieldText(fields, 11),
      providerMessageId: fieldText(fields, 12),
    };
  } catch { return null; }
}

function parseRetries(fields, number, primary) {
  const retries = [];
  for (const blob of fieldBytesAll(fields, number)) {
    try {
      const usageFields = decodeFields(blob);
      const usageBlob = fieldBytes(usageFields, 2);
      const usage = usageBlob ? parseUsage(usageBlob) : null;
      if (usage) retries.push(usage);
    } catch { /* 跳过损坏 retry */ }
  }
  // 上游 retry_infos 会镜像一次 primary；仅去掉第一份完全相同镜像。
  const mirror = primary && retries.findIndex(r => JSON.stringify(r) === JSON.stringify(primary));
  if (mirror >= 0) retries.splice(mirror, 1);
  return retries;
}

function normalizeModel(model, modelId) {
  if (model) {
    return model.toLowerCase().replace(/\s+\((high|medium|low|xhigh)\)$/i, '-$1').replace(/[()]/g, '').replace(/\s+/g, '-');
  }
  const id = numberValue(modelId);
  return id ? `antigravity-model-${id}` : '';
}

function usageIdentities(usage) {
  return [
    usage.messageId && `message:${usage.messageId}`,
    usage.responseId && `response:${usage.responseId}`,
    usage.providerMessageId && `provider-message:${usage.providerMessageId}`,
  ].filter(Boolean);
}

function usageTotal(usage) {
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function addEvent(events, record, usage, identities) {
  const keys = [...new Set(identities)];
  const matches = events.filter(event => keys.some(key => event.identities.includes(key)));
  const total = usageTotal(usage);
  if (matches.some(event => event.total >= total)) return;
  for (const match of matches) events.splice(events.indexOf(match), 1);
  events.push({ record, identities: keys, total });
}

function generationStepIndices(fields) {
  const indices = [];
  for (const field of fields.filter(f => f.number === 2)) {
    if (typeof field.value === 'bigint') indices.push(numberValue(field.value));
    else if (field.value instanceof Uint8Array) {
      const state = { offset: 0 };
      try { while (state.offset < field.value.length) indices.push(numberValue(readVarint(field.value, state))); } catch { break; }
    }
  }
  return indices;
}

function expandPattern(parts) {
  let paths = [parts[0]];
  for (const part of parts.slice(1)) {
    if (part === '*') {
      paths = paths.flatMap(path => {
        try {
          return readdirSync(path, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(path, e.name));
        } catch { return []; }
      });
    } else paths = paths.map(path => join(path, part));
  }
  return paths;
}

function defaultConversationDirs() {
  const home = homedir();
  const profile = process.env.USERPROFILE || home;
  const appData = process.env.APPDATA || join(profile, 'AppData', 'Roaming');
  const config = process.env.XDG_CONFIG_HOME || join(home, '.config');
  const patterns = [
    ...['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup', 'antigravity-acp'].map(name => [home, '.gemini', name, 'conversations']),
    [home, '.config', 'antigravity', 'conversations'],
    [config, 'antigravity', 'conversations'],
    [profile, '.config', 'antigravity', 'conversations'],
    [appData, 'orca', 'agy-sessions', '*', 'conversations'],
    [profile, '.gemini', 'sessions', '*', 'conversations'],
    [home, '.t3', 'userdata', 'providers', 'antigravity', '*', 'antigravity-acp', 'conversations'],
    [home, '.t3', 'dev', 'providers', 'antigravity', '*', 'antigravity-acp', 'conversations'],
  ];
  return [...new Set(patterns.flatMap(expandPattern))];
}

export class AntigravityParser extends BaseParser {
  getInfo() {
    return { name: 'antigravity', displayName: 'Antigravity', defaultDir: '~/.gemini/antigravity', envVar: 'ANTIGRAVITY_DATA_DIR' };
  }

  getDataDirs(config) {
    if (config.antigravityDir || process.env.ANTIGRAVITY_DATA_DIR) {
      return splitMulti(config.antigravityDir || process.env.ANTIGRAVITY_DATA_DIR)
        .map(dir => basename(dir) === 'conversations' ? dir : join(dir, 'conversations'));
    }
    return defaultConversationDirs();
  }

  async detect(config) {
    return this.getDataDirs(config).some(dir => this._dbFiles(dir).length > 0);
  }

  _dbFiles(dir) {
    try { return readdirSync(dir).filter(f => f.endsWith('.db')).map(f => join(dir, f)); }
    catch { return []; }
  }

  async parse(config) {
    const records = [];
    const seen = new Set();
    for (const dir of this.getDataDirs(config)) {
      for (const file of this._dbFiles(dir)) {
        for (const record of await this._parseDb(file)) {
          const key = [
            record.sessionId,
            record.metadata.messageId || record.metadata.responseId || record.metadata.providerMessageId || record.metadata.eventId,
            record.timestamp, record.inputTokens, record.outputTokens, record.cacheReadTokens, record.cacheWriteTokens,
          ].join(':');
          if (seen.has(key)) continue;
          seen.add(key);
          records.push(record);
        }
      }
    }
    return records.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  async _parseDb(filePath) {
    const got = await openDb(filePath);
    if (!got) return [];
    const { db, close } = got;
    const sessionId = basename(filePath, '.db');
    const events = [];
    let latestModel = '';
    try {
      if (pickTable(db, ['gen_metadata']) !== 'gen_metadata') return [];
      let trajectoryTimestamp = '';
      if (pickTable(db, ['trajectory_metadata_blob']) === 'trajectory_metadata_blob') {
        const rows = db.exec('SELECT data FROM trajectory_metadata_blob ORDER BY rowid ASC');
        for (const row of rows[0]?.values || []) {
          try { trajectoryTimestamp ||= parseTimestamp(fieldBytes(decodeFields(row[0]), 2)); } catch { /* ignore */ }
        }
      }

      const generationRows = db.exec('SELECT idx, data FROM gen_metadata ORDER BY idx ASC');
      for (const [idx, blob] of generationRows[0]?.values || []) {
        try {
          const root = decodeFields(blob);
          const chatBlob = fieldBytes(root, 1);
          if (!chatBlob) continue;
          const chat = decodeFields(chatBlob);
          const resolved = normalizeModel(fieldText(chat, 19) || fieldText(chat, 21), fieldVarint(chat, 3));
          if (resolved) latestModel = resolved;
          const primaryBlob = fieldBytes(chat, 4);
          const primary = primaryBlob ? parseUsage(primaryBlob) : null;
          const usages = [...(primary ? [primary] : []), ...parseRetries(chat, 17, primary)];
          const timestamp = (() => { const info = fieldBytes(chat, 9); if (!info) return ''; return parseTimestamp(fieldBytes(decodeFields(info), 4)); })() || trajectoryTimestamp;
          const stepLinks = generationStepIndices(root).map(step => `step:${sessionId}:${step}`);
          usages.forEach((usage, position) => {
            this._appendUsage(events, sessionId, latestModel, timestamp, usage, position, `gen:${sessionId}:${idx}`, stepLinks);
          });
        } catch { /* 跳过单行损坏 blob */ }
      }

      if (pickTable(db, ['steps']) === 'steps') {
        const stepRows = db.exec('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC');
        for (const [idx, blob] of stepRows[0]?.values || []) {
          try {
            const fields = decodeFields(blob);
            let model = latestModel;
            const modelBlob = fieldBytes(fields, 24);
            if (modelBlob) {
              const info = decodeFields(modelBlob);
              model = normalizeModel(fieldText(info, 12) || fieldText(info, 8), fieldVarint(info, 1)) || latestModel;
            }
            const primaryBlob = fieldBytes(fields, 9);
            const primary = primaryBlob ? parseUsage(primaryBlob) : null;
            const usages = [...(primary ? [primary] : []), ...parseRetries(fields, 28, primary)];
            const timestamp = parseTimestamp(fieldBytes(fields, 8) || fieldBytes(fields, 1)) || trajectoryTimestamp;
            usages.forEach((usage, position) => {
              this._appendUsage(events, sessionId, model, timestamp, usage, position, `step:${sessionId}:${idx}`, []);
            });
          } catch { /* 跳过单行损坏 blob */ }
        }
      }
      return events.map(event => event.record);
    } catch { return []; }
    finally { try { close(); } catch { /* ignore */ } }
  }

  _appendUsage(events, sessionId, model, timestamp, usage, position, fallbackId, links) {
    if (!timestamp || !usage || usageTotal(usage) === 0) return;
    const identities = [
      ...usageIdentities(usage),
      ...(position === 0
        ? [fallbackId, ...links]
        : links.length > 0
          ? links.map(link => `${link}:retry:${position}`)
          : [`${fallbackId}:retry:${position}`]),
    ];
    const record = createUsageRecord({
      timestamp, tool: 'antigravity', sessionId, model,
      inputTokens: usage.input, outputTokens: usage.output,
      cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite,
      metadata: {
        type: 'assistant', messageId: usage.messageId, responseId: usage.responseId,
        providerMessageId: usage.providerMessageId, reasoningOutputTokens: usage.reasoning,
        eventId: position === 0 ? fallbackId : `${fallbackId}:retry:${position}`,
      },
    });
    addEvent(events, record, usage, identities);
  }
}
