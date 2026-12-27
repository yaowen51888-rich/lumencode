import { readFileSync, readdirSync, statSync, existsSync } from 'fs';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { BaseParser } from './base.js';
import { createUsageRecord } from '../models/usage-record.js';
import { getCachedFileRecords } from '../cache.js';
import { getProjectDisplayName } from '../aggregate.js';

const gitRootCache = new Map();

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/$/, '');
}

function resolveGitRoot(cwd) {
  const normalized = normalizePath(cwd);
  if (!normalized) return '';
  if (gitRootCache.has(normalized)) return gitRootCache.get(normalized);
  let root = normalized;
  try {
    root = normalizePath(execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: normalized,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim());
  } catch {
    root = normalized;
  }
  gitRootCache.set(normalized, root);
  return root;
}

export class ClaudeParser extends BaseParser {
  getInfo() {
    return {
      name: 'claude',
      displayName: 'Claude Code',
      defaultDir: '~/.claude',
      envVar: 'CLAUDE_CONFIG_DIR',
    };
  }

  async detect(config) {
    const dir = this.getDataDir(config);
    if (!dir) return false;
    try {
      const projectsDir = join(dir, 'projects');
      return statSync(projectsDir).isDirectory();
    } catch {
      return false;
    }
  }

  async parse(config, options = {}) {
    const dir = this.getDataDir(config);
    const { excludeProjects = [] } = options;
    const records = [];

    if (!dir) return records;

    const projectsDir = join(dir, 'projects');
    let dirs;
    try {
      dirs = readdirSync(projectsDir).filter(d => {
        const full = join(projectsDir, d);
        return statSync(full).isDirectory() && !excludeProjects.includes(d);
      });
    } catch {
      return records;
    }

    // includeProjects 过滤交由外层 parseAllEnabledTools 按 basename 统一处理
    // 不在内层按 encoded 路径精确匹配，避免路径编码差异导致 session 全部丢失

    for (const projDir of dirs) {
      const projPath = join(projectsDir, projDir);
      const allEntries = readdirSync(projPath);
      const jsonlFiles = allEntries.filter(f => f.endsWith('.jsonl') && !f.includes('subagents'));

      const projName = getProjectDisplayName(projDir);

      // getCachedFileRecords 为同步阻塞读，Promise.all 此处不产生真并发；
      // 保留 map 结构因 cache 命中后仅 statSync，开销低，未命中串行读在 5min TTL 内仅首次
      const fileResults = await Promise.all(
        jsonlFiles.map(async (file) => {
          const filePath = join(projPath, file);
          const sessionIdFromFile = file.replace(/\.jsonl$/, '');
          const result = [];
          try {
            const fileRecords = getCachedFileRecords(filePath);
            for (const r of fileRecords) {
              result.push(this._convertToUsageRecord(r, projName, sessionIdFromFile));
            }
          } catch (e) { console.warn(`[claude] 读取文件记录失败: ${filePath}`, e.message); }
          return result;
        })
      );
      for (const fr of fileResults) records.push(...fr);

      // 当无主 JSONL 文件时，解析 sessions-index.json 生成会话元数据记录
      if (jsonlFiles.length === 0) {
        const indexRecords = this._parseSessionsIndex(projPath, projName);
        records.push(...indexRecords);
      }

      // subagent 日志在 <project>/<session-uuid>/subagents/，与是否存在主 JSONL 无关，每个项目只扫一次
      const uuidDirs = allEntries.filter(d => {
        const full = join(projPath, d);
        try { return statSync(full).isDirectory() && /^[0-9a-f]{8}-/i.test(d); } catch { return false; }
      });
      for (const uuidDir of uuidDirs) {
        const sessionDir = join(projPath, uuidDir);
        try {
          const subRecords = this._parseSubagentFiles(sessionDir, uuidDir);
          for (const r of subRecords) {
            // subagent 的 sessionId 已确保非空（obj.sessionId 或文件名），fallback 传空避免回退污染父
            records.push(this._convertToUsageRecord(r, projName, ''));
          }
        } catch (e) { console.warn(`[claude] 扫描UUID子目录subagent失败: ${uuidDir}`, e.message); }
      }
    }

    return records;
  }

  _convertToUsageRecord(raw, projectDir, fallbackSessionId = '') {
    // 优先将 cwd 归一到 Git 根目录，避免 monorepo 子目录会话与仓库提交失配
    let projectName = projectDir || '';
    if (raw.cwd) {
      const gitRoot = resolveGitRoot(raw.cwd);
      // 仅当 cwd 推导的 git 根仍真实存在时采用；否则项目已 rename/move（旧 cwd 失效），
      // 回退 Claude 项目目录名，避免旧 session 因旧路径被项目过滤排除 + matcher 失配而断链。
      if (gitRoot && existsSync(gitRoot)) projectName = gitRoot;
    }
    return createUsageRecord({
      timestamp: raw.timestamp || '',
      tool: 'claude',
      sessionId: raw.sessionId || fallbackSessionId || '',
      parentSessionId: raw.parentSessionId || '',
      model: raw.model || '',
      inputTokens: raw.tokens?.input || 0,
      outputTokens: raw.tokens?.output || 0,
      cacheReadTokens: raw.tokens?.cacheRead || 0,
      cacheWriteTokens: raw.tokens?.cacheCreate || 0,
      costUSD: raw.costUSD ?? null,
      project: projectName,
      metadata: {
        type: raw.type,
        role: raw.role,
        text: raw.text,
        toolCalls: raw.toolCalls,
        isSubagent: raw.isSubagent,
        isSidechain: raw.isSidechain,
        speed: raw.speed,
      },
    });
  }

  _parseSubagentFiles(sessionDir, parentSessionId = '') {
    const subagentsDir = join(sessionDir, 'subagents');
    const records = [];
    try {
      if (!statSync(subagentsDir).isDirectory()) return records;
    } catch {
      return records;
    }

    const files = readdirSync(subagentsDir).filter(f => f.endsWith('.jsonl'));
    for (const file of files) {
      const subId = file.replace(/\.jsonl$/, '');
      try {
        const subRecords = getCachedFileRecords(join(subagentsDir, file));
        for (const r of subRecords) {
          // 子代理独立身份：parentSessionId 关联父会话；sessionId 优先取原始值，回退文件名（子 uuid）
          r.isSubagent = true;
          r.parentSessionId = parentSessionId;
          if (!r.sessionId) r.sessionId = subId;
          records.push(r);
        }
      } catch (e) { console.warn(`[claude] 读取subagent文件失败: ${file}`, e.message); }
    }
    return records;
  }

  // 解析 sessions-index.json，从会话索引生成元数据记录
  _parseSessionsIndex(projPath, projName) {
    const indexPath = join(projPath, 'sessions-index.json');
    if (!existsSync(indexPath)) return [];

    const records = [];
    try {
      const raw = JSON.parse(readFileSync(indexPath, 'utf-8'));
      const entries = raw?.entries || [];
      for (const entry of entries) {
        if (!entry.sessionId) continue;
        // 检查对应的 .jsonl 是否还存在，存在则跳过（由主流程解析）
        const jsonlPath = entry.fullPath || join(projPath, entry.sessionId + '.jsonl');
        if (existsSync(jsonlPath)) continue;

        // 从索引条目创建占位 user+assistant 记录，确保会话被统计
        const ts = entry.created || entry.modified || '';
        records.push({
          type: 'user',
          role: 'user',
          timestamp: ts,
          model: '',
          text: entry.firstPrompt || entry.summary || '',
          toolCalls: [],
          sessionId: entry.sessionId,
          cwd: entry.projectPath || '',
          gitBranch: entry.gitBranch || '',
          project: projName || '',
          tokens: { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 },
          isSidechain: false,
          isSubagent: false,
          messageId: '',
          requestId: '',
          costUSD: null,
          isApiError: false,
          speed: 'standard',
          _fromIndex: true,
        });
        if (entry.messageCount > 0) {
          records.push({
            type: 'assistant',
            role: 'assistant',
            timestamp: entry.modified || ts,
            model: '',
            text: '',
            toolCalls: [],
            sessionId: entry.sessionId,
            cwd: entry.projectPath || '',
            gitBranch: entry.gitBranch || '',
            project: projName || '',
            tokens: { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 },
            isSidechain: false,
            isSubagent: false,
            messageId: '',
            requestId: '',
            costUSD: null,
            isApiError: false,
            speed: 'standard',
            _fromIndex: true,
          });
        }
      }
    } catch (e) { console.warn(`[claude] 解析sessions-index失败: ${projPath}`, e.message); }
    return records;
  }

  async getVersion() {
    try {
      const { execSync } = await import('child_process');
      const cmd = process.platform === 'win32' ? 'claude --version' : 'claude --version 2>/dev/null';
      const out = execSync(cmd, { encoding: 'utf8', timeout: 5000 }).trim();
      const m = out.match(/(\d+\.\d+\.\d+)/);
      return m ? m[1] : out.split(' ')[0];
    } catch {
      return null;
    }
  }
}
