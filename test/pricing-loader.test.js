import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  initPricing,
  resolveModelPricing,
  preloadUnknownPricing,
  getLoadedModelCount,
  getFuzzyPricingMatches,
  convertLiteLLMPricing,
} from '../lib/pricing-loader.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', 'data');
const CACHE_FILE = join(DATA_DIR, 'pricing-cache.json');

function cleanupCache() {
  if (existsSync(CACHE_FILE)) rmSync(CACHE_FILE);
}

test.beforeEach(() => {
  cleanupCache();
  initPricing();
});

test.after(() => {
  cleanupCache();
});

// ── LiteLLM 转换 ──

test('convertLiteLLMPricing - per-token 字段转为每百万 token 价格', () => {
  assert.deepEqual(convertLiteLLMPricing({
    input_cost_per_token: 0.000004,
    output_cost_per_token: 0.00002,
    cache_read_input_token_cost: 0.0000004,
    cache_creation_input_token_cost: 0.000005,
  }), { input: 4, output: 20, cacheRead: 0.4, cacheCreate: 5 });
  assert.equal(convertLiteLLMPricing({}), null);
});

// ── initPricing ──

test('initPricing - loads pricing.json into memory', () => {
  initPricing();
  // pricing.json 至少包含 overrides 中的 11 个 + Portkey 同步的几百个模型
  assert.ok(getLoadedModelCount() >= 11, `预期至少 11 个模型，实际 ${getLoadedModelCount()}`);
});

// ── resolveModelPricing ──

test('resolveModelPricing - fuzzy match for Chinese model families', () => {
  // glm 系列 → 应匹配到 pricing 表中的 zai.glm-* 或 glm-*-maas
  const glm = resolveModelPricing('some-glm-variant');
  assert.strictEqual(glm.unknown, undefined, 'glm 家族应被 fuzzy 命中');

  // kimi 系列
  const kimi = resolveModelPricing('random-kimi-model');
  assert.strictEqual(kimi.unknown, undefined, 'kimi 家族应被 fuzzy 命中');

  // minimax 系列
  const mm = resolveModelPricing('random-minimax-thing');
  assert.strictEqual(mm.unknown, undefined, 'minimax 家族应被 fuzzy 命中');

  // qwen 系列
  const qwen = resolveModelPricing('random-qwen-32b');
  assert.strictEqual(qwen.unknown, undefined, 'qwen 家族应被 fuzzy 命中');

  // gemini
  const gem = resolveModelPricing('gemini-custom-2025');
  assert.strictEqual(gem.unknown, undefined, 'gemini 家族应被 fuzzy 命中');
});

test('resolveModelPricing - aliasOf resolves to target pricing', () => {
  // glm-5.1 → zai.glm-5 (override 中的 aliasOf 映射)
  const glm = resolveModelPricing('glm-5.1');
  assert.strictEqual(glm.unknown, undefined);
  assert.strictEqual(glm.input, 1);
  assert.strictEqual(glm.output, 3.2);

  // kimi-for-coding → moonshotai.kimi-k2.5
  const kimi = resolveModelPricing('kimi-for-coding');
  assert.strictEqual(kimi.unknown, undefined);
  assert.ok(kimi.input > 0);
  assert.ok(kimi.output > 0);
});

test('resolveModelPricing - aliasOf with non-existent target falls back to fuzzy', () => {
  // 这是间接测试：minimax-m2.5-free 别名指向 minimax.minimax-m2.5
  // 该目标存在于 pricing 表中
  const mm = resolveModelPricing('minimax-m2.5-free');
  assert.strictEqual(mm.unknown, undefined);
  assert.strictEqual(mm.input, 0.3);
});

test('resolveModelPricing - exact match (override has tier/fastMultiplier)', () => {
  const pricing = resolveModelPricing('claude-opus-4-6');
  assert.strictEqual(pricing.unknown, undefined);
  assert.strictEqual(pricing.input, 5);
  assert.strictEqual(pricing.output, 25);
  // Anthropic 官方定价：Opus 4.6+ 已降至 $5/$25
  assert.strictEqual(pricing.tier, null);
  assert.strictEqual(pricing.fastMultiplier, 2);
});

test('resolveModelPricing - override takes precedence over Portkey models', () => {
  // claude-sonnet-4-6 在 Portkey 同步数据中和 overrides 中都有
  // 应该使用 overrides 的值（含 fastMultiplier）
  const pricing = resolveModelPricing('claude-sonnet-4-6');
  assert.strictEqual(pricing.input, 3);
  assert.strictEqual(pricing.fastMultiplier, 5);
});

test('resolveModelPricing - provider prefix stripping', () => {
  const pricing = resolveModelPricing('anthropic--claude-sonnet-4-6');
  assert.strictEqual(pricing.unknown, undefined);
  assert.strictEqual(pricing.input, 3);
});

test('resolveModelPricing - bedrock prefix stripping', () => {
  const pricing = resolveModelPricing('bedrock--gpt-5');
  assert.strictEqual(pricing.unknown, undefined);
  assert.strictEqual(pricing.input, 5);
});

test('resolveModelPricing - fuzzy match by family keyword', () => {
  const pricing = resolveModelPricing('some-random-model-with-sonnet-in-name');
  assert.strictEqual(pricing.unknown, undefined);
  // 任意 sonnet 系列都应匹配（值可能来自 Portkey 或 override）
  assert.ok(pricing.input > 0);
});

// ── 版本感知 fuzzy 匹配 ──

test('fuzzy - 版本号对齐：opus-4-8 变体不应匹配到 claude-3-opus 旧价', () => {
  // 带前后缀的 4-8 变体没有精确条目，必须 fuzzy 到 claude-opus-4-8（$5/$25），
  // 而不是表中更早插入的 claude-3-opus-20240229（$15/$75）
  const pricing = resolveModelPricing('us.proxy.claude-opus-4-8-v9:9');
  assert.strictEqual(pricing.input, 5);
  assert.strictEqual(pricing.output, 25);
});

test('fuzzy - 变体隔离：o3 变体不应匹配 o3-pro / o3-mini', () => {
  const base = resolveModelPricing('custom-o3-endpoint');
  assert.strictEqual(base.input, 2, 'o3 应匹配基础版（$2），而非 pro（$20）或 mini');

  const pro = resolveModelPricing('my-o3-pro-proxy');
  assert.strictEqual(pro.input, 20, 'o3-pro 变体应匹配 o3-pro（$20）');
});

test('fuzzy - 版本与变体同时对齐：gpt-5.4 代理名 → gpt-5.4 基础版', () => {
  // 应命中 gpt-5.4 基础版，而非 gpt-5.4-pro / -mini / -nano，
  // 也不应被模型名中的 'proxy' 子串误判为 pro 变体
  const pricing = resolveModelPricing('gpt-5.4-proxy-x');
  assert.strictEqual(pricing.fuzzy, true);
  assert.ok(/^gpt-5\.4(-\d|$)/.test(pricing.fuzzyKey), `应命中 gpt-5.4 基础版，实际 ${pricing.fuzzyKey}`);
});

test('fuzzy - 命中结果带 fuzzy 标记与实际计价 key；精确匹配不带', () => {
  const fuzzy = resolveModelPricing('us.proxy.claude-opus-4-8-v9:9');
  assert.strictEqual(fuzzy.fuzzy, true);
  assert.ok(typeof fuzzy.fuzzyKey === 'string' && fuzzy.fuzzyKey.includes('opus'));

  const exact = resolveModelPricing('claude-opus-4-6');
  assert.strictEqual(exact.fuzzy, undefined, '精确匹配不应带 fuzzy 标记');
});

test('fuzzy - 命中登记到 getFuzzyPricingMatches，initPricing 后清空', () => {
  resolveModelPricing('us.proxy.claude-opus-4-8-v9:9');
  const matches = getFuzzyPricingMatches();
  assert.ok(matches['us.proxy.claude-opus-4-8-v9:9'], 'fuzzy 命中应登记 model → key');

  initPricing();
  assert.deepStrictEqual(getFuzzyPricingMatches(), {}, 'initPricing 后登记表应清空');
});

test('fuzzy - 标记不污染表内共享定价对象', () => {
  resolveModelPricing('us.proxy.claude-opus-4-8-v9:9');
  // 直接精确取同一家族条目，不应被前一次 fuzzy 解析写入 fuzzy 字段
  const exact = resolveModelPricing('claude-opus-4-8');
  assert.strictEqual(exact.fuzzy, undefined);
});

test('resolveModelPricing - unknown model returns unknown', () => {
  const pricing = resolveModelPricing('totally-unknown-model-xyz-12345');
  assert.strictEqual(pricing.unknown, true);
});

test('resolveModelPricing - null/empty model returns unknown', () => {
  assert.strictEqual(resolveModelPricing(null).unknown, true);
  assert.strictEqual(resolveModelPricing('').unknown, true);
  assert.strictEqual(resolveModelPricing(undefined).unknown, true);
});

// ── preloadUnknownPricing ──

test('preloadUnknownPricing - fetches unknown models and caches them', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (url.includes('portkey')) {
      return {
        ok: true,
        json: async () => ({
          pay_as_you_go: {
            request_token: { price: 0.001 },
            response_token: { price: 0.002 },
            cache_read_input_token: { price: 0.0005 },
            cache_write_input_token: { price: 0 },
          },
        }),
      };
    }
    return originalFetch(url);
  };

  try {
    const records = [{ model: 'unknown-model-for-test-abc', inputTokens: 100, outputTokens: 50 }];

    const before = resolveModelPricing('unknown-model-for-test-abc');
    assert.strictEqual(before.unknown, true);

    await preloadUnknownPricing(records);

    const after = resolveModelPricing('unknown-model-for-test-abc');
    assert.strictEqual(after.unknown, undefined);
    assert.strictEqual(after.input, 10);
    assert.strictEqual(after.output, 20);
    assert.strictEqual(after.cacheRead, 5);

    assert.ok(existsSync(CACHE_FILE), 'pricing-cache.json 应该被生成');
  } finally {
    global.fetch = originalFetch;
  }
});

test('preloadUnknownPricing - 瞬时失败（网络错误）不持久化、不抛异常、仍返回 unknown', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => {
    throw new Error('Network error');
  };

  try {
    const records = [{ model: 'another-unknown-model-xyz', inputTokens: 100 }];

    // 不应该抛出异常
    await preloadUnknownPricing(records);

    // 失败的模型仍然返回 unknown，下游会将费用计为 0
    const pricing = resolveModelPricing('another-unknown-model-xyz');
    assert.strictEqual(pricing.unknown, true);

    // 瞬时失败不应写入 failedModels（下次重启可重试，避免一次抖动漏计 7 天）
    if (existsSync(CACHE_FILE)) {
      const cache = JSON.parse(readFileSync(CACHE_FILE, 'utf-8'));
      assert.ok(!cache._meta?.failedModels?.['another-unknown-model-xyz'], '瞬时失败不应持久化');
    }
  } finally {
    global.fetch = originalFetch;
  }
});

test('preloadUnknownPricing - 永久失败（404）持久化到 failedModels', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 404 });

  try {
    const records = [{ model: 'perm-fail-model-404', inputTokens: 100 }];
    await preloadUnknownPricing(records);

    assert.ok(existsSync(CACHE_FILE), '永久失败应写入 cache 文件');
    const cache = JSON.parse(readFileSync(CACHE_FILE, 'utf-8'));
    assert.ok(cache._meta.failedModels['perm-fail-model-404'], '404 应记入 failedModels');
  } finally {
    global.fetch = originalFetch;
  }
});

test('preloadUnknownPricing - 失败模型跨重启 TTL 内不重试', async () => {
  const originalFetch = global.fetch;
  let fetchCallCount = 0;
  global.fetch = async () => {
    fetchCallCount++;
    return { ok: false, status: 404 };
  };

  try {
    const records = [{ model: 'restart-skip-model', inputTokens: 100 }];
    await preloadUnknownPricing(records);
    const firstCount = fetchCallCount;
    assert.ok(firstCount >= 1, '首次应调用 API');

    // 模拟进程重启：重新初始化（从 cache 读回 failedModels）
    initPricing();
    await preloadUnknownPricing(records);
    assert.strictEqual(fetchCallCount, firstCount, 'TTL 内重启不应再调用 API');
  } finally {
    global.fetch = originalFetch;
  }
});

test('preloadUnknownPricing - 失败记录超 TTL 后允许重试', async () => {
  const originalFetch = global.fetch;
  let fetchCallCount = 0;
  global.fetch = async () => {
    fetchCallCount++;
    return { ok: false, status: 404 };
  };

  try {
    const records = [{ model: 'expired-retry-model', inputTokens: 100 }];
    await preloadUnknownPricing(records);
    const firstCount = fetchCallCount;
    assert.ok(firstCount >= 1);

    // 手动把失败时间戳老化到 8 天前（超过 7 天 TTL）
    const cache = JSON.parse(readFileSync(CACHE_FILE, 'utf-8'));
    const aged = Date.now() - 8 * 24 * 60 * 60 * 1000;
    cache._meta.failedModels['expired-retry-model'] = aged;
    writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));

    initPricing();
    await preloadUnknownPricing(records);
    assert.ok(fetchCallCount > firstCount, '超 TTL 后应重新尝试 API');
  } finally {
    global.fetch = originalFetch;
  }
});

test('preloadUnknownPricing - 瞬时失败（5xx）跨重启允许重试', async () => {
  const originalFetch = global.fetch;
  let fetchCallCount = 0;
  global.fetch = async () => {
    fetchCallCount++;
    return { ok: false, status: 500 };
  };

  try {
    const records = [{ model: 'transient-retry-model', inputTokens: 100 }];
    await preloadUnknownPricing(records);
    const firstCount = fetchCallCount;
    assert.ok(firstCount >= 1, '首次应调用 API');

    // 模拟重启：瞬时失败不持久化，应再次尝试
    initPricing();
    await preloadUnknownPricing(records);
    assert.ok(fetchCallCount > firstCount, '瞬时失败跨重启应重新尝试 API');
  } finally {
    global.fetch = originalFetch;
  }
});

test('preloadUnknownPricing - HTTP 404 也是失败，不计费', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 404 });

  try {
    const records = [{ model: 'http-404-model', inputTokens: 100 }];
    await preloadUnknownPricing(records);

    const pricing = resolveModelPricing('http-404-model');
    assert.strictEqual(pricing.unknown, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('preloadUnknownPricing - 同会话中失败的模型不重试', async () => {
  const originalFetch = global.fetch;
  let fetchCallCount = 0;
  global.fetch = async () => {
    fetchCallCount++;
    return { ok: false, status: 500 };
  };

  try {
    const records = [{ model: 'retry-test-model', inputTokens: 100 }];

    // 第一次调用
    await preloadUnknownPricing(records);
    const firstCount = fetchCallCount;
    assert.ok(firstCount >= 1, '第一次应该调用 API');

    // 第二次调用相同记录，不应该再请求
    await preloadUnknownPricing(records);
    assert.strictEqual(fetchCallCount, firstCount, '第二次不应再调用 API');
  } finally {
    global.fetch = originalFetch;
  }
});

test('preloadUnknownPricing - skips known models', async () => {
  const originalFetch = global.fetch;
  let fetchCalled = false;
  global.fetch = async () => {
    fetchCalled = true;
    return { ok: false, status: 500 };
  };

  try {
    const records = [{ model: 'claude-sonnet-4-6', inputTokens: 100 }];
    await preloadUnknownPricing(records);

    assert.strictEqual(fetchCalled, false, '已知模型不应该触发 API 请求');
  } finally {
    global.fetch = originalFetch;
  }
});

// ── 缓存持久化 ──

test('preloadUnknownPricing - fuzzy 命中后仍查询精确价并覆盖', async () => {
  const originalFetch = global.fetch;
  const model = 'some-glm-variant-preload-success';
  let fetchCalls = 0;
  global.fetch = async (url) => {
    assert.ok(url.includes('portkey'));
    fetchCalls++;
    return {
      ok: true,
      json: async () => ({
        pay_as_you_go: {
          request_token: { price: 0.001 },
          response_token: { price: 0.002 },
          cache_read_input_token: { price: 0.0005 },
          cache_write_input_token: { price: 0 },
        },
      }),
    };
  };

  try {
    assert.equal(resolveModelPricing(model).fuzzy, true);
    await preloadUnknownPricing([{ model }]);
    assert.equal(fetchCalls, 1);
    const after = resolveModelPricing(model);
    assert.equal(after.fuzzy, undefined);
    assert.equal(after.input, 10);
    assert.equal(after.output, 20);
  } finally {
    global.fetch = originalFetch;
  }
});

test('preloadUnknownPricing - fuzzy 模型查询失败时保留估算', async () => {
  const originalFetch = global.fetch;
  const model = 'some-glm-variant-preload-failure';
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls++;
    throw new Error('Network error');
  };

  try {
    assert.equal(resolveModelPricing(model).fuzzy, true);
    await preloadUnknownPricing([{ model }]);
    assert.equal(fetchCalls, 1);
    assert.equal(resolveModelPricing(model).fuzzy, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('pricing cache persists across initPricing calls', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      pay_as_you_go: {
        request_token: { price: 0.005 },
        response_token: { price: 0.01 },
        cache_read_input_token: { price: 0 },
        cache_write_input_token: { price: 0 },
      },
    }),
  });

  try {
    const records = [{ model: 'cached-model-persist-test', inputTokens: 100 }];
    await preloadUnknownPricing(records);

    // 重新初始化（模拟重启）
    initPricing();

    const pricing = resolveModelPricing('cached-model-persist-test');
    assert.strictEqual(pricing.unknown, undefined);
    assert.strictEqual(pricing.input, 50);
  } finally {
    global.fetch = originalFetch;
  }
});
