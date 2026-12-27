import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startServer } from '../lib/server.js';
import { registerAllParsers } from '../lib/parsers/register.js';

registerAllParsers();

test('GET /api/sessions exposes session economics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lumencode-session-economics-'));
  const oldPort = process.env.LUMENCODE_PORT;
  const oldNoOpen = process.env.LUMENCODE_NO_OPEN;
  fs.writeFileSync(join(root, 'sessions.json'), JSON.stringify([
    {
      sessionId: 'econ-1', model: 'claude-opus-5-5', inputTokens: 0,
      outputTokens: 20, updatedAt: Date.parse('2026-12-27T10:00:00.000Z'), costUsd: 1.25,
    },
    {
      sessionId: 'econ-2', model: 'claude-opus-5-5', inputTokens: 200,
      outputTokens: 30, updatedAt: Date.parse('2026-12-27T11:00:00.000Z'), costUsd: 0.75,
    },
  ]));
  process.env.LUMENCODE_PORT = '0';
  process.env.LUMENCODE_NO_OPEN = '1';
  const config = {
    enabledTools: ['openclaw'], openclawDir: root, repos: [], excludeProjects: [],
    claudeDir: join(root, 'missing-claude'), stepTracking: { enabled: false }, costMode: 'display',
  };
  const server = startServer(config, null, async () => ({ marker: 'report-ready', usageStats: { requestCount: 6 } }), join(root, 'config.json'));
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions?period=daily&date=2026-12-27`);
    const rows = await response.json();
    assert.equal(response.status, 200);
    assert.equal(rows.length, 2);
    const first = rows.find(row => row.id === 'econ-1');
    assert.equal(first.costUSD, 1.25);
    assert.equal(first.cacheSaving, 0);
    assert.equal(first.cacheHitRate, null);
    assert.equal(first.hasUnpricedTokens, false);

    const reportResponse = await fetch(`http://127.0.0.1:${port}/api/report?period=daily&date=2026-12-27`);
    const report = await reportResponse.json();
    assert.equal(reportResponse.status, 200);
    assert.equal(report.marker, 'report-ready', '非 Claude 工具不得被 Claude 目录门禁拦截');
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (oldPort === undefined) delete process.env.LUMENCODE_PORT;
    else process.env.LUMENCODE_PORT = oldPort;
    if (oldNoOpen === undefined) delete process.env.LUMENCODE_NO_OPEN;
    else process.env.LUMENCODE_NO_OPEN = oldNoOpen;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
