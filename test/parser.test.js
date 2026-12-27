import { test } from 'node:test';
import { strictEqual, deepStrictEqual, throws } from 'node:assert/strict';
import { writeFileSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { parseJsonlFile, deriveProjectPaths, mergeClaudeRecords } from '../lib/parser.js';
import { ClaudeParser } from '../lib/parsers/claude.js';
import { collectAllRecords } from '../lib/aggregate.js';

const testDir = join(process.cwd(), 'test', '__tmp_parser__');
const previousCacheDir = process.env.LUMENCODE_CACHE_DIR;

function setupTestDir() {
  process.env.LUMENCODE_CACHE_DIR = join(testDir, 'cache');
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch (e) {
    // Directory might not exist
  }
  mkdirSync(testDir, { recursive: true });
}

function cleanupTestDir() {
  if (previousCacheDir === undefined) delete process.env.LUMENCODE_CACHE_DIR;
  else process.env.LUMENCODE_CACHE_DIR = previousCacheDir;
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch (e) {
    // Ignore cleanup errors
  }
}

function createTestFile(filename, content) {
  const filePath = join(testDir, filename);
  writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

function normalizePath(value) {
  return value.replace(/\\/g, '/').replace(/\/$/, '');
}

function expectedRecord(overrides = {}) {
  return {
    type: '',
    role: '',
    timestamp: '',
    model: '',
    text: '',
    toolCalls: [],
    sessionId: '',
    cwd: '',
    gitBranch: '',
    project: '',
    tokens: { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 },
    isSidechain: false,
    isSubagent: false,
    messageId: '',
    requestId: '',
    costUSD: null,
    isApiError: false,
    speed: 'standard',
    ...overrides,
  };
}

test('parseJsonlFile - 解析用户和助手消息', () => {
  setupTestDir();

  const testData = `{"type": "user", "message": {"role": "user", "content": "Hello there", "model": "gpt-4"}, "timestamp": "2024-01-01T00:00:00Z", "sessionId": "session1", "usage": {"input_tokens": 10, "output_tokens": 5}}
{"type": "assistant", "message": {"role": "assistant", "content": "Hello! How can I help you?", "model": "gpt-4"}, "timestamp": "2024-01-01T00:00:01Z", "sessionId": "session1", "usage": {"input_tokens": 5, "output_tokens": 10}}
`;

  const filePath = createTestFile('test.jsonl', testData);
  const result = parseJsonlFile(filePath);

  deepStrictEqual(result, [
    {
      type: 'user',
      role: 'user',
      timestamp: '2024-01-01T00:00:00Z',
      model: 'gpt-4',
      text: 'Hello there',
      toolCalls: [],
      sessionId: 'session1',
      cwd: '',
      gitBranch: '',
      project: '',
      tokens: {
        input: 10,
        output: 5,
        cacheCreate: 0,
        cacheRead: 0,
      },
      isSidechain: false,
      isSubagent: false,
      messageId: '',
      requestId: '',
      costUSD: null,
      isApiError: false,
      speed: 'standard',
    },
    {
      type: 'assistant',
      role: 'assistant',
      timestamp: '2024-01-01T00:00:01Z',
      model: 'gpt-4',
      text: 'Hello! How can I help you?',
      toolCalls: [],
      sessionId: 'session1',
      cwd: '',
      gitBranch: '',
      project: '',
      tokens: {
        input: 5,
        output: 10,
        cacheCreate: 0,
        cacheRead: 0,
      },
      isSidechain: false,
      isSubagent: false,
      messageId: '',
      requestId: '',
      costUSD: null,
      isApiError: false,
      speed: 'standard',
    },
  ]);

  cleanupTestDir();
});

test('parseJsonlFile - 空文件返回空数组', () => {
  setupTestDir();

  const filePath = createTestFile('empty.jsonl', '');
  const result = parseJsonlFile(filePath);

  strictEqual(result.length, 0);

  cleanupTestDir();
});

test('parseJsonlFile - 损坏JSON行被跳过', () => {
  setupTestDir();

  const testData = `{"type": "user", "message": {"content": "valid"}}
{"type": "invalid json line"
{"type": "assistant", "message": {"content": "another valid"}}
{"type": "user", "message": {"content": "also valid"}}
`;

  const filePath = createTestFile('corrupt.jsonl', testData);
  const result = parseJsonlFile(filePath);

  deepStrictEqual(result, [
    {
      type: 'user',
      role: '',
      timestamp: '',
      model: '',
      text: 'valid',
      toolCalls: [],
      sessionId: '',
      cwd: '',
      gitBranch: '',
      project: '',
      tokens: {
        input: 0,
        output: 0,
        cacheCreate: 0,
        cacheRead: 0,
      },
      isSidechain: false,
      isSubagent: false,
      messageId: '',
      requestId: '',
      costUSD: null,
      isApiError: false,
      speed: 'standard',
    },
    {
      type: 'assistant',
      role: '',
      timestamp: '',
      model: '',
      text: 'another valid',
      toolCalls: [],
      sessionId: '',
      cwd: '',
      gitBranch: '',
      project: '',
      tokens: {
        input: 0,
        output: 0,
        cacheCreate: 0,
        cacheRead: 0,
      },
      isSidechain: false,
      isSubagent: false,
      messageId: '',
      requestId: '',
      costUSD: null,
      isApiError: false,
      speed: 'standard',
    },
    {
      type: 'user',
      role: '',
      timestamp: '',
      model: '',
      text: 'also valid',
      toolCalls: [],
      sessionId: '',
      cwd: '',
      gitBranch: '',
      project: '',
      tokens: {
        input: 0,
        output: 0,
        cacheCreate: 0,
        cacheRead: 0,
      },
      isSidechain: false,
      isSubagent: false,
      messageId: '',
      requestId: '',
      costUSD: null,
      isApiError: false,
      speed: 'standard',
    },
  ]);

  cleanupTestDir();
});

test('parseJsonlFile - Content数组带tool_use被正确解析', () => {
  setupTestDir();

  const testData = `{"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "Let me help you with that"}, {"type": "tool_use", "name": "calculator", "input": {"expression": "2+2"}}], "model": "gpt-4"}, "sessionId": "session1", "usage": {"input_tokens": 15, "output_tokens": 20}}
`;

  const filePath = createTestFile('tool_calls.jsonl', testData);
  const result = parseJsonlFile(filePath);

  deepStrictEqual(result, [
    {
      type: 'assistant',
      role: 'assistant',
      timestamp: '',
      model: 'gpt-4',
      text: 'Let me help you with that',
      toolCalls: [
        {
          name: 'calculator',
          input: { expression: '2+2' }
        }
      ],
      sessionId: 'session1',
      cwd: '',
      gitBranch: '',
      project: '',
      tokens: {
        input: 15,
        output: 20,
        cacheCreate: 0,
        cacheRead: 0,
      },
      isSidechain: false,
      isSubagent: false,
      messageId: '',
      requestId: '',
      costUSD: null,
      isApiError: false,
      speed: 'standard',
    },
  ]);

  cleanupTestDir();
});

test('parseJsonlFile - 系统类型消息被忽略', () => {
  setupTestDir();

  const testData = `{"type": "system", "message": {"content": "System message", "role": "system"}, "usage": {"input_tokens": 5, "output_tokens": 0}}
{"type": "user", "message": {"content": "User message"}, "usage": {"input_tokens": 10, "output_tokens": 5}}
{"type": "system", "message": {"content": "Another system"}, "usage": {"input_tokens": 3, "output_tokens": 2}}
{"type": "assistant", "message": {"content": "Assistant response"}, "usage": {"input_tokens": 8, "output_tokens": 12}}
`;

  const filePath = createTestFile('system_messages.jsonl', testData);
  const result = parseJsonlFile(filePath);

  deepStrictEqual(result, [
    {
      type: 'user',
      role: '',
      timestamp: '',
      model: '',
      text: 'User message',
      toolCalls: [],
      sessionId: '',
      cwd: '',
      gitBranch: '',
      project: '',
      tokens: {
        input: 10,
        output: 5,
        cacheCreate: 0,
        cacheRead: 0,
      },
      isSidechain: false,
      isSubagent: false,
      messageId: '',
      requestId: '',
      costUSD: null,
      isApiError: false,
      speed: 'standard',
    },
    {
      type: 'assistant',
      role: '',
      timestamp: '',
      model: '',
      text: 'Assistant response',
      toolCalls: [],
      sessionId: '',
      cwd: '',
      gitBranch: '',
      project: '',
      tokens: {
        input: 8,
        output: 12,
        cacheCreate: 0,
        cacheRead: 0,
      },
      isSidechain: false,
      isSubagent: false,
      messageId: '',
      requestId: '',
      costUSD: null,
      isApiError: false,
      speed: 'standard',
    },
  ]);

  cleanupTestDir();
});

test('parseJsonlFile - 同 message.id 多行合并 usage 且保留跨行内容', () => {
  setupTestDir();
  try {
    const line = (content) => JSON.stringify({
      type: 'assistant',
      requestRef: 'req-1',
      timestamp: '2026-12-25T10:00:00Z',
      sessionId: 'session-1',
      message: { id: 'msg-1', role: 'assistant', model: 'claude-opus-5-5', content },
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
    });
    const filePath = createTestFile('split-response.jsonl', [
      line([{ type: 'text', text: '先分析' }]),
      line([{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'a.js' } }]),
      line([{ type: 'tool_use', id: 'tool-2', name: 'Edit', input: { file_path: 'a.js' } }]),
    ].join('\n'));

    const result = parseJsonlFile(filePath);

    strictEqual(result.length, 1);
    strictEqual(result[0].messageId, 'msg-1');
    strictEqual(result[0].requestId, 'req-1');
    strictEqual(result[0].text, '先分析');
    deepStrictEqual(result[0].tokens, { input: 100, output: 20, cacheRead: 30, cacheCreate: 40 });
    deepStrictEqual(result[0].toolCalls, [
      { id: 'tool-1', name: 'Read', input: { file_path: 'a.js' } },
      { id: 'tool-2', name: 'Edit', input: { file_path: 'a.js' } },
    ]);
  } finally {
    cleanupTestDir();
  }
});

test('mergeClaudeRecords - 已合并响应可与后续追加记录再次合并', () => {
  const existing = [{
    type: 'assistant', messageId: 'msg-stream', requestId: 'req-1', text: '分析',
    tokens: { input: 100, output: 20, cacheRead: 0, cacheCreate: 0 },
    toolCalls: [{ id: 'tool-1', name: 'Read', input: { file_path: 'a.js' } }],
    costUSD: null,
  }];
  const appended = {
    type: 'assistant', messageId: 'msg-stream', requestId: 'req-1', text: '完成',
    tokens: { input: 100, output: 30, cacheRead: 0, cacheCreate: 0 },
    toolCalls: [
      { id: 'tool-1', name: 'Read', input: { file_path: 'a.js' } },
      { id: 'tool-2', name: 'Edit', input: { file_path: 'a.js' } },
    ],
    costUSD: null,
  };

  const result = mergeClaudeRecords([...existing, appended]);

  strictEqual(result.length, 1);
  strictEqual(result[0].text, '分析完成');
  deepStrictEqual(result[0].tokens, { input: 100, output: 30, cacheRead: 0, cacheCreate: 0 });
  deepStrictEqual(result[0].toolCalls.map(t => t.id), ['tool-1', 'tool-2']);
});

test('parseJsonlFile - 重复 content 中相同 tool_use.id 只保留一次', () => {
  setupTestDir();
  try {
    const line = JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg-duplicate-block',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'a.js' } }],
      },
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    const filePath = createTestFile('duplicate-block.jsonl', `${line}\n${line}`);

    const result = parseJsonlFile(filePath);

    strictEqual(result.length, 1);
    strictEqual(result[0].toolCalls.length, 1);
  } finally {
    cleanupTestDir();
  }
});

test('parseJsonlFile - 同响应 usage 快照不同时取 token 总量最大者', () => {
  setupTestDir();
  try {
    const line = (input, output) => JSON.stringify({
      type: 'assistant',
      message: { id: 'msg-usage', role: 'assistant', content: [] },
      usage: { input_tokens: input, output_tokens: output },
    });
    const filePath = createTestFile('usage-snapshots.jsonl', `${line(100, 20)}\n${line(200, 50)}`);

    const result = parseJsonlFile(filePath);

    strictEqual(result.length, 1);
    deepStrictEqual(result[0].tokens, { input: 200, output: 50, cacheRead: 0, cacheCreate: 0 });
  } finally {
    cleanupTestDir();
  }
});

test('ClaudeParser - 有主 JSONL 时也扫描 UUID 子目录中的 subagent', async () => {
  setupTestDir();
  try {
    const claudeDir = join(testDir, 'claude');
    const sessionId = '12345678-1234-1234-1234-123456789abc';
    const projectLogDir = join(claudeDir, 'projects', 'D--repo');
    mkdirSync(join(projectLogDir, sessionId, 'subagents'), { recursive: true });
    writeFileSync(join(projectLogDir, `${sessionId}.jsonl`), JSON.stringify({
      type: 'assistant', sessionId, timestamp: '2026-12-25T10:00:00Z',
      message: { id: 'msg-main', role: 'assistant', model: 'claude-opus-5-5', content: [] },
      usage: { input_tokens: 100, output_tokens: 10 },
    }), 'utf8');
    writeFileSync(join(projectLogDir, sessionId, 'subagents', 'agent-a.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: '2026-12-25T10:00:01Z',
      message: { id: 'msg-sub', role: 'assistant', model: 'claude-opus-5-5', content: [] },
      usage: { input_tokens: 50, output_tokens: 20 },
    }), 'utf8');

    const records = await new ClaudeParser().parse({ claudeDir });
    const main = records.filter(r => !r.metadata?.isSubagent);
    const sub = records.filter(r => r.metadata?.isSubagent);

    strictEqual(main.length, 1);
    strictEqual(main[0].outputTokens, 10);
    strictEqual(sub.length, 1);
    strictEqual(sub[0].parentSessionId, sessionId);
    strictEqual(sub[0].outputTokens, 20);
  } finally {
    cleanupTestDir();
  }
});

test('ClaudeParser - 无主 JSONL 时仍扫描 UUID 子目录中的 subagent', async () => {
  setupTestDir();
  try {
    const claudeDir = join(testDir, 'claude');
    const sessionId = '22345678-1234-1234-1234-123456789abc';
    const projectLogDir = join(claudeDir, 'projects', 'D--repo');
    mkdirSync(join(projectLogDir, sessionId, 'subagents'), { recursive: true });
    writeFileSync(join(projectLogDir, sessionId, 'subagents', 'agent-b.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: '2026-12-25T10:00:01Z',
      message: { id: 'msg-sub-only', role: 'assistant', model: 'claude-opus-5-5', content: [] },
      usage: { input_tokens: 50, output_tokens: 20 },
    }), 'utf8');

    const records = await new ClaudeParser().parse({ claudeDir });
    const sub = records.filter(r => r.metadata?.isSubagent);

    strictEqual(sub.length, 1);
    strictEqual(sub[0].parentSessionId, sessionId);
    strictEqual(sub[0].outputTokens, 20);
  } finally {
    cleanupTestDir();
  }
});

test('collectAllRecords - 有主 JSONL 时也扫描 UUID 子目录中的 subagent', () => {
  setupTestDir();
  try {
    const claudeDir = join(testDir, 'claude');
    const sessionId = '32345678-1234-1234-1234-123456789abc';
    const projectLogDir = join(claudeDir, 'projects', 'D--repo');
    mkdirSync(join(projectLogDir, sessionId, 'subagents'), { recursive: true });
    writeFileSync(join(projectLogDir, `${sessionId}.jsonl`), JSON.stringify({
      type: 'assistant', sessionId, timestamp: '2026-12-25T10:00:00Z',
      message: { id: 'msg-main', role: 'assistant', model: 'claude-opus-5-5', content: [] },
      usage: { input_tokens: 100, output_tokens: 10 },
    }), 'utf8');
    writeFileSync(join(projectLogDir, sessionId, 'subagents', 'agent-c.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: '2026-12-25T10:00:01Z',
      message: { id: 'msg-sub', role: 'assistant', model: 'claude-opus-5-5', content: [] },
      usage: { input_tokens: 50, output_tokens: 20 },
    }), 'utf8');

    const { records } = collectAllRecords(claudeDir);
    const main = records.filter(r => !r.isSubagent);
    const sub = records.filter(r => r.isSubagent);

    strictEqual(main.length, 1);
    strictEqual(sub.length, 1);
    strictEqual(sub[0].parentSessionId, sessionId);
    strictEqual(sub[0].tokens.output, 20);
  } finally {
    cleanupTestDir();
  }
});

test('deriveProjectPaths - 同一 Git 仓库下的子目录只识别为一个项目', () => {
  setupTestDir();
  try {
    const claudeDir = join(testDir, 'claude');
    const projectLogDir = join(claudeDir, 'projects', 'repo-log');
    const repoDir = join(testDir, 'repo');
    const appDir = join(repoDir, 'apps', 'web');
    const libDir = join(repoDir, 'packages', 'core');

    mkdirSync(projectLogDir, { recursive: true });
    mkdirSync(appDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });

    writeFileSync(join(projectLogDir, 'session.jsonl'), [
      JSON.stringify({ type: 'user', cwd: appDir, message: { content: 'work in app' } }),
      JSON.stringify({ type: 'assistant', cwd: libDir, message: { content: 'work in lib' } }),
    ].join('\n'), 'utf8');

    deepStrictEqual(deriveProjectPaths(claudeDir), [normalizePath(repoDir)]);
  } finally {
    cleanupTestDir();
  }
});

test('ClaudeParser - record.project 归一到 Git 仓库根目录', async () => {
  setupTestDir();
  try {
    const claudeDir = join(testDir, 'claude');
    const projectLogDir = join(claudeDir, 'projects', 'repo-log');
    const repoDir = join(testDir, 'repo');
    const appDir = join(repoDir, 'apps', 'web');

    mkdirSync(projectLogDir, { recursive: true });
    mkdirSync(appDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });

    writeFileSync(join(projectLogDir, 'session.jsonl'), [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-05-14T10:00:00Z',
        cwd: appDir,
        sessionId: 'session-repo-root',
        message: { role: 'user', content: 'work in app' },
      }),
    ].join('\n'), 'utf8');

    const records = await new ClaudeParser().parse({ claudeDir });
    strictEqual(records.length, 1);
    strictEqual(records[0].project, normalizePath(repoDir));
  } finally {
    cleanupTestDir();
  }
});

test('_convertToUsageRecord - 项目 rename 后旧 cwd 失效时回退 Claude 目录名', () => {
  const p = new ClaudeParser();
  // 旧 cwd 指向已被 rename/move 的路径（磁盘不存在）→ 不应采用，回退 projectDir
  const r1 = p._convertToUsageRecord(
    { cwd: 'D:/__renamed_away__', timestamp: '2026-07-08T10:00:00Z', sessionId: 's-old' },
    'lumencode', 's-old',
  );
  strictEqual(r1.project, 'lumencode', '旧 cwd 失效时应回退目录名而非残留旧路径');

  // 现存 cwd → 正常解析为 git 根（真实路径），不走回退（不依赖检出目录名）
  const r2 = p._convertToUsageRecord(
    { cwd: process.cwd(), timestamp: '2026-07-10T10:00:00Z', sessionId: 's-new' },
    'lumencode', 's-new',
  );
  const gitRoot = normalizePath(
    execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(),
  );
  if (r2.project !== gitRoot || r2.project === 'lumencode') {
    throw new Error(`现存 cwd 应解析为 git 根，实际: ${r2.project}`);
  }
});
