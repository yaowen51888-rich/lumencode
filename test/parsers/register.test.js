// test/parsers/register.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerAllParsers } from '../../lib/parsers/register.js';
import { getAllParsers } from '../../lib/parsers/index.js';

test('registerAllParsers - 注册全部 20 个 parser', () => {
  registerAllParsers();
  const names = getAllParsers().map(p => p.getInfo().name).sort();
  const expected = ['amp','antigravity','claude','cline','codebuff','codex','copilot','droid','dsh','gemini','goose','grok','hermes','kilo','kimi','openclaw','opencode','pi','qwen','zcode'];
  assert.deepEqual(names, expected);
});
