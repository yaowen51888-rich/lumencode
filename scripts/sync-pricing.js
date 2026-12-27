#!/usr/bin/env node
/**
 * scripts/sync-pricing.js
 *
 * 从 LiteLLM 公共定价文件全量刷新 data/pricing.json 的 models 字段。
 * 全量同步使 CI 无需访问本机日志也能发现新模型；overrides 始终保留且优先级最高。
 * 仅在模型价格集合变化时写文件，避免定时任务产生空 PR。
 *
 * 用法: npm run sync:pricing
 */
import { readFileSync, writeFileSync, renameSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { convertLiteLLMPricing } from '../lib/pricing-loader.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PRICING_FILE = join(__dirname, '..', 'data', 'pricing.json');
const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

async function main() {
  const pricing = JSON.parse(readFileSync(PRICING_FILE, 'utf-8'));
  const existingModels = pricing.models || {};
  const overrides = pricing.overrides || {};

  const res = await fetch(LITELLM_URL, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`LiteLLM 定价下载失败: HTTP ${res.status}`);
  const source = await res.json();

  const freshModels = {};
  for (const [model, entry] of Object.entries(source)) {
    const converted = convertLiteLLMPricing(entry);
    if (converted) freshModels[model] = converted;
  }

  // fresh 优先更新价格；LiteLLM 已移除的旧键保留，避免历史日志失去计价。
  const merged = { ...existingModels, ...freshModels };
  const models = Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)));
  if (JSON.stringify(existingModels) === JSON.stringify(models)) {
    console.log(`定价无变化: ${Object.keys(models).length} 个模型`);
    return;
  }

  let added = 0;
  let updated = 0;
  for (const [model, price] of Object.entries(freshModels)) {
    if (!(model in existingModels)) added++;
    else if (JSON.stringify(existingModels[model]) !== JSON.stringify(price)) updated++;
  }

  pricing.models = models;
  pricing.overrides = overrides;
  pricing._meta = {
    ...pricing._meta,
    source: LITELLM_URL,
    syncedAt: new Date().toISOString(),
    modelCount: Object.keys(models).length,
    note: 'Prices in USD per 1M tokens. "overrides" takes precedence over "models". Models field is bulk-synced from LiteLLM; overrides are preserved for manual pricing and aliases.',
  };

  // 原子写：tmp+rename，防并发截断
  const tmp = `${PRICING_FILE}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(pricing, null, 2) + '\n', 'utf-8');
  renameSync(tmp, PRICING_FILE);

  console.log(`同步完成: LiteLLM 有效模型 ${Object.keys(freshModels).length} / 新增 ${added} / 更新 ${updated} / 合并后 ${Object.keys(models).length} / overrides 保留 ${Object.keys(overrides).length}`);
}

main().catch(err => { console.error('同步失败:', err); process.exit(1); });
