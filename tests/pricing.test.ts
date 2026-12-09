/**
 * 内置价目表测试。
 *
 * 这张表是预算闸门的**事实来源**：它错了，要么白白拒绝真实审计（太保守），
 * 要么在用户不知情时超支（太激进）。所以这里逐项钉住录入值。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_CNY_PER_USD,
  PRICING_TABLE,
  goPriceUsd,
  officialPriceCny,
  officialPriceUsd,
  renderPricingLines,
  resolveOfficialPriceUsd,
} from '../src/pricing.ts'

test('1. 价目表带版本与采集日期（价格会变，必须可追溯）', () => {
  assert.equal(PRICING_TABLE.version, 1)
  assert.match(PRICING_TABLE.asOf, /^\d{4}-\d{2}-\d{2}$/)
  assert.ok(PRICING_TABLE.source.official.length > 0)
  assert.ok(PRICING_TABLE.source.go.length > 0)
})

test('2. 官方 Flash 三档单价与截图一致（元/百万）', () => {
  assert.deepEqual(officialPriceCny('deepseek-flash', 'off-peak'), {
    cacheHitInput: 0.02,
    cacheMissInput: 1,
    output: 4,
  })
  assert.deepEqual(officialPriceCny('deepseek-flash', 'peak'), {
    cacheHitInput: 0.04,
    cacheMissInput: 2,
    output: 8,
  })
})

test('3. 官方 Pro 三档单价与截图一致（元/百万）', () => {
  assert.deepEqual(officialPriceCny('deepseek-v4-pro', 'off-peak'), {
    cacheHitInput: 0.15,
    cacheMissInput: 4.5,
    output: 13.5,
  })
  assert.deepEqual(officialPriceCny('deepseek-v4-pro', 'peak'), {
    cacheHitInput: 0.3,
    cacheMissInput: 9,
    output: 27,
  })
})

test('4. 高峰价严格高于空闲价（预留默认取高峰，方向必须保守）', () => {
  for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
    const off = officialPriceCny(model, 'off-peak')
    const peak = officialPriceCny(model, 'peak')
    assert.ok(off !== undefined && peak !== undefined)
    assert.ok(peak.cacheMissInput > off.cacheMissInput, `${model} 高峰输入应更贵`)
    assert.ok(peak.output > off.output, `${model} 高峰输出应更贵`)
  }
})

test('5. 未知模型返回 undefined（不猜价格）', () => {
  assert.equal(officialPriceCny('some-unknown-model', 'peak'), undefined)
  assert.equal(officialPriceUsd('some-unknown-model'), undefined)
  assert.equal(goPriceUsd('some-unknown-model'), undefined)
})

test('6. 美元换算使用 cacheMissInput（不是更便宜的 cacheHit）', () => {
  const usd = officialPriceUsd('deepseek-flash', { window: 'peak', cnyPerUsd: 8 })
  assert.ok(usd !== undefined)
  // 2 元 / 8 = 0.25；若错用 cacheHit(0.04) 会得到 0.005
  assert.equal(usd.input, 2 / 8)
  assert.equal(usd.output, 8 / 8)
})

test('7. 汇率非法（NaN / 越界）时返回 undefined，不放大也不缩小', () => {
  assert.equal(officialPriceUsd('deepseek-flash', { cnyPerUsd: Number.NaN }), undefined)
  assert.equal(officialPriceUsd('deepseek-flash', { cnyPerUsd: 0 }), undefined)
  assert.equal(officialPriceUsd('deepseek-flash', { cnyPerUsd: 1000 }), undefined)
})

test('8. resolveOfficialPriceUsd：显式配置优先于内置表', () => {
  const resolved = resolveOfficialPriceUsd({
    model: 'deepseek-v4-pro',
    configuredInputUSDPerMTok: 9,
    configuredOutputUSDPerMTok: 9,
    window: 'peak',
    cnyPerUsd: DEFAULT_CNY_PER_USD,
  })
  assert.equal(resolved.source, 'configured')
  assert.deepEqual(resolved.price, { input: 9, output: 9 })
})

test('9. resolveOfficialPriceUsd：配置为 0 时回落到内置表（用户不用手填）', () => {
  const resolved = resolveOfficialPriceUsd({
    model: 'deepseek-v4-pro',
    configuredInputUSDPerMTok: 0,
    configuredOutputUSDPerMTok: 0,
    window: 'peak',
    cnyPerUsd: DEFAULT_CNY_PER_USD,
  })
  assert.equal(resolved.source, 'builtin')
  assert.ok(resolved.price !== undefined)
  assert.ok(Math.abs(resolved.price.input - 9 / DEFAULT_CNY_PER_USD) < 1e-12)
})

test('10. resolveOfficialPriceUsd：只配了一半仍回落内置表（避免半价误算）', () => {
  const resolved = resolveOfficialPriceUsd({
    model: 'deepseek-v4-pro',
    configuredInputUSDPerMTok: 5,
    configuredOutputUSDPerMTok: 0,
    window: 'peak',
    cnyPerUsd: DEFAULT_CNY_PER_USD,
  })
  assert.equal(resolved.source, 'builtin')
})

test('11. resolveOfficialPriceUsd：模型未知且未配置 → unavailable', () => {
  const resolved = resolveOfficialPriceUsd({
    model: 'unknown-model',
    configuredInputUSDPerMTok: 0,
    configuredOutputUSDPerMTok: 0,
    window: 'peak',
  })
  assert.equal(resolved.source, 'unavailable')
  assert.equal(resolved.price, undefined)
})

test('12. Go 价格：录入的是原价与现价两组，且预留口径用原价', () => {
  const go = goPriceUsd('deepseek-v4.1-flash')
  assert.ok(go !== undefined)
  assert.equal(go.listInput, 0.3)
  assert.equal(go.listOutput, 1.2)
  assert.equal(go.listCacheRead, 0.006)
  assert.equal(go.listCacheWrite, undefined, 'Go 没有缓存写计费项')
  assert.equal(go.effectiveInput, 0.12)
  assert.equal(go.effectiveOutput, 0.48)
  assert.ok(go.listInput > (go.effectiveInput ?? 0), '原价必须高于促销价')
  assert.match(String(go.discountNote), /60%/)
})

test('13. 官方 Pro 一轮 L2 的最坏费用仍在日上限内（0.05 USD）', () => {
  const price = officialPriceUsd('deepseek-v4-pro', { window: 'peak' })
  assert.ok(price !== undefined)
  const requests = 6
  const inputTokens = 1500
  const outputTokens = 512
  const worst = (requests * (inputTokens * price.input + outputTokens * price.output)) / 1e6
  assert.ok(worst > 0)
  assert.ok(worst < 0.05, `L2 最坏 $${worst.toFixed(5)} 应低于日上限 $0.05`)
})

test('14. 渲染出来的价格行包含来源、时段与币种假设', () => {
  const lines = renderPricingLines({
    officialModel: 'deepseek-v4-pro',
    goModel: 'deepseek-v4.1-flash',
    window: 'peak',
    cnyPerUsd: DEFAULT_CNY_PER_USD,
    configuredInputUSDPerMTok: 0,
    configuredOutputUSDPerMTok: 0,
  }).join('\n')
  assert.match(lines, /pricing:/)
  assert.match(lines, /采集于/)
  assert.match(lines, /window: peak/)
  assert.match(lines, /cnyPerUsd: 7\.2/)
  assert.match(lines, /来源=builtin/)
  assert.match(lines, /60% off/)
})

test('15. 未知官方模型时渲染行明确写出会被拒绝', () => {
  const lines = renderPricingLines({
    officialModel: 'unknown-model',
    goModel: 'deepseek-v4-pro',
    configuredInputUSDPerMTok: 0,
    configuredOutputUSDPerMTok: 0,
  }).join('\n')
  assert.match(lines, /unavailable/)
  assert.match(lines, /COST_UNCOMPUTABLE/)
})
