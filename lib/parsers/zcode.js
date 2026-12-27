import { existsSync } from 'fs';
import { join } from 'path';
import { BaseParser, num, epochMsToISO } from './base.js';
import { createUsageRecord } from '../models/usage-record.js';
import { openDb, pickTable, columns } from './_sqlite.js';

const REQUIRED_MODEL_COLUMNS = ['id', 'session_id', 'started_at', 'model_id', 'status', 'input_tokens', 'output_tokens'];
const REQUIRED_SESSION_COLUMNS = ['id', 'directory'];

export class ZcodeParser extends BaseParser {
  getInfo() {
    return { name: 'zcode', displayName: 'ZCode', defaultDir: '~/.zcode', envVar: 'ZCODE_HOME' };
  }

  async detect(config) {
    return this.getDataDirs(config).some(dir => existsSync(join(dir, 'cli', 'db', 'db.sqlite')));
  }

  async parse(config) {
    const records = [];
    const seen = new Set();
    for (const dir of this.getDataDirs(config)) {
      for (const record of await this._parseDb(join(dir, 'cli', 'db', 'db.sqlite'))) {
        const key = record.metadata.messageId;
        if (seen.has(key)) continue;
        seen.add(key);
        records.push(record);
      }
    }
    return records;
  }

  async _parseDb(dbPath) {
    if (!existsSync(dbPath)) return [];
    const got = await openDb(dbPath);
    if (!got) return [];
    const { db, close } = got;
    try {
      if (pickTable(db, ['model_usage']) !== 'model_usage' || pickTable(db, ['session']) !== 'session') return [];
      const modelCols = columns(db, 'model_usage');
      const sessionCols = columns(db, 'session');
      if (!REQUIRED_MODEL_COLUMNS.every(c => modelCols.includes(c)) || !REQUIRED_SESSION_COLUMNS.every(c => sessionCols.includes(c))) return [];
      const cacheCreate = modelCols.includes('cache_creation_input_tokens') ? 'm.cache_creation_input_tokens' : '0';
      const cacheRead = modelCols.includes('cache_read_input_tokens') ? 'm.cache_read_input_tokens' : '0';
      const computedTotal = modelCols.includes('computed_total_tokens') ? 'm.computed_total_tokens' : 'm.input_tokens + m.output_tokens';
      const provider = modelCols.includes('provider_id') ? 'm.provider_id' : 'NULL';
      const version = sessionCols.includes('version') ? 's.version' : 'NULL';
      const rows = db.exec(`SELECT m.id, m.session_id, m.started_at, m.model_id, m.input_tokens, m.output_tokens, ${cacheCreate}, ${cacheRead}, ${computedTotal}, ${provider}, s.directory, ${version} FROM model_usage m LEFT JOIN session s ON s.id = m.session_id WHERE m.status = 'completed'`);
      if (!rows[0]) return [];
      const records = [];
      for (const row of rows[0].values) {
        const [id, sessionId, startedAt, model] = row;
        if (!id || !sessionId || typeof model !== 'string' || !model.trim()) continue;
        const timestamp = epochMsToISO(startedAt);
        if (!timestamp) continue;
        const cacheWriteTokens = num(row[6]);
        const cacheReadTokens = num(row[7]);
        const inputTokens = Math.max(0, num(row[4]) - cacheReadTokens - cacheWriteTokens);
        const outputTokens = num(row[5]);
        if (!inputTokens && !outputTokens && !cacheReadTokens && !cacheWriteTokens) continue;
        records.push(createUsageRecord({
          timestamp, tool: 'zcode', sessionId: String(sessionId), model,
          inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
          project: row[10] || '',
          metadata: {
            type: 'assistant', messageId: String(id), provider: row[9] || '',
            computedTotalTokens: num(row[8]), sessionVersion: row[11] || '',
          },
        }));
      }
      return records;
    } catch { return []; }
    finally { try { close(); } catch { /* ignore */ } }
  }
}
