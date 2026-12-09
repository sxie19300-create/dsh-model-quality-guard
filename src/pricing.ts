/**
 * 内置价目表（Step 6 预算闸门的事实来源）。
 *
 * 为什么内置：规格要求"官方侧依据已验证且仍有效的费率…预留最坏计费量"，而 DSH 本身
 * 没有任何费率接口（Step 0 已核实）。让用户自己去查价格并填三位小数，等于把这道安全
 * 闸门做成摆设。所以这里内置一份**带日期与来源**的价目表，并把它当默认值。
 *
 * 三条原则：
 *   1. **取最坏**：官方按"缓存未命中输入 + 输出"计价，且默认取**高峰时段**；
 *      缓存命中价明显更低，用它预留会低估。
 *   2. **用原价而非折扣价**：OpenCode Go 的 60% off 是促销，可能结束；
 *      预留用原价，折扣只作为展示信息。
 *   3. **未知就拒绝**：表里没有的模型 → 返回 `undefined`，调用方据此返回
 *      `COST_UNCOMPUTABLE` 而不是猜一个数。
 *
 * 币种：官方价目表是人民币，而预算上限是美元，因此需要一个汇率。汇率不是费率，
 * 它会波动，所以做成配置项（默认是录入时的快照），并在 status 里显示用的是哪个值。
 */

/** 价格的有效时段。官方在高峰/空闲两个档位之间浮动。 */
export type PriceWindow = 'peak' | 'off-peak'

/** 官方模型在某个时段的三类单价（人民币 / 百万 token）。 */
export interface OfficialModelPriceCny {
  /** 缓存命中的输入 token 单价。 */
  cacheHitInput: number
  /** 缓存未命中的输入 token 单价（预留时用它，最坏）。 */
  cacheMissInput: number
  /** 输出 token 单价。 */
  output: number
}

/** OpenCode Go 的模型单价（美元 / 百万 token）。 */
export interface GoModelPriceUsd {
  /** 输入原价。 */
  listInput: number
  /** 输出原价。 */
  listOutput: number
  /** 缓存读原价；`undefined` 表示该通道不单独计价缓存读。 */
  listCacheRead?: number
  /** 缓存写原价；`undefined` 表示该通道没有缓存写计费项。 */
  listCacheWrite?: number
  /** 输入现价（存在促销时低于原价）。 */
  effectiveInput?: number
  /** 输出现价。 */
  effectiveOutput?: number
  /** 缓存读现价。 */
  effectiveCacheRead?: number
  /** 促销说明（仅展示）。 */
  discountNote?: string
}

/** 价目表结构。`asOf` 与 `source` 是一等公民：价格会变，必须能追溯。 */
export interface PricingTable {
  version: number
  asOf: string
  source: {
    official: string
    go: string
  }
  /** 官方：人民币 / 百万 token，按时段。 */
  officialCnyPerMTok: Record<string, Record<PriceWindow, OfficialModelPriceCny>>
  /** OpenCode Go：美元 / 百万 token。 */
  goUsdPerMTok: Record<string, GoModelPriceUsd>
}

/**
 * 内置价目表（v1）。
 *
 * 来源：
 * - 官方：DeepSeek 官方价格表截图（2026-12-10 采集）。左列 = Flash，右列 = Pro。
 *   列归属是按"便宜的一列是 Flash"推断的；若与官方页面不符，改这里即可，
 *   不要在调用处打补丁。
 * - OpenCode Go：订阅控制台的模型价格列表截图（2026-12-10 采集），
 *   `deepseek-v4-pro` 等未在截图中出现的模型**故意不录入**，宁可拒绝也不猜。
 */
export const PRICING_TABLE: PricingTable = {
  version: 1,
  asOf: '2026-12-10',
  source: {
    official: 'DeepSeek 官方价格表（截图采集，元/百万 token，含高峰/空闲两档）',
    go: 'OpenCode 订阅控制台模型价格（截图采集，USD/百万 token，含 60% off 促销）',
  },
  officialCnyPerMTok: {
    'deepseek-flash': {
      'off-peak': { cacheHitInput: 0.02, cacheMissInput: 1, output: 4 },
      peak: { cacheHitInput: 0.04, cacheMissInput: 2, output: 8 },
    },
    'deepseek-v4-pro': {
      'off-peak': { cacheHitInput: 0.15, cacheMissInput: 4.5, output: 13.5 },
      peak: { cacheHitInput: 0.3, cacheMissInput: 9, output: 27 },
    },
  },
  goUsdPerMTok: {
    'deepseek-v4.1-flash': {
      listInput: 0.3,
      listOutput: 1.2,
      listCacheRead: 0.006,
      effectiveInput: 0.12,
      effectiveOutput: 0.48,
      effectiveCacheRead: 0.0024,
      discountNote: '60% off（促销，预留仍按原价）',
    },
  },
}

/**
 * 默认人民币兑美元汇率。
 *
 * 这不是"费率"，是汇率；它只用来把官方人民币价换算成预算所用的美元。
 * 会波动，所以是配置项。录入时约 7.2。
 */
export const DEFAULT_CNY_PER_USD = 7.2

/** 汇率合法区间：超出这个范围几乎一定是用错了单位。 */
export const MIN_CNY_PER_USD = 1
export const MAX_CNY_PER_USD = 30

/** 换算结果：给预算闸门直接用的两档单价（美元 / 百万 token）。 */
export interface PricePerMTokUsd {
  input: number
  output: number
}

/** 官方模型在指定时段的最坏单价（人民币 / 百万 token），供展示与换算共用。 */
export function officialPriceCny(model: string, window: PriceWindow = 'peak'): OfficialModelPriceCny | undefined {
  return PRICING_TABLE.officialCnyPerMTok[model]?.[window]
}

/**
 * 官方模型的最坏单价（美元 / 百万 token）。
 *
 * 取 `cacheMissInput`（缓存命中的输入更便宜，用它预留会低估）与 `output`。
 * 模型不在表里、或汇率非法 → `undefined`，调用方必须据此拒绝真实审计。
 */
export function officialPriceUsd(
  model: string,
  options: { window?: PriceWindow; cnyPerUsd?: number } = {},
): PricePerMTokUsd | undefined {
  const window = options.window ?? 'peak'
  const rate = options.cnyPerUsd ?? DEFAULT_CNY_PER_USD
  if (!Number.isFinite(rate) || rate < MIN_CNY_PER_USD || rate > MAX_CNY_PER_USD) return undefined
  const cny = officialPriceCny(model, window)
  if (cny === undefined) return undefined
  return {
    input: cny.cacheMissInput / rate,
    output: cny.output / rate,
  }
}

/** OpenCode Go 模型价格（原价与现价），供 status 展示；不参与预算闸门。 */
export function goPriceUsd(model: string): GoModelPriceUsd | undefined {
  return PRICING_TABLE.goUsdPerMTok[model]
}

/**
 * 解析"这一侧该用哪两档美元单价"。
 *
 * 优先级：**显式配置 > 内置价目表 > 不可计算**。
 * 显式配置里 0 表示"未配置"，因此会回落到价目表；这样才能做到"用户不用填"。
 */
export function resolveOfficialPriceUsd(input: {
  model: string
  configuredInputUSDPerMTok: number
  configuredOutputUSDPerMTok: number
  window?: PriceWindow
  cnyPerUsd?: number
}): { price: PricePerMTokUsd | undefined; source: 'configured' | 'builtin' | 'unavailable' } {
  const configuredInput = input.configuredInputUSDPerMTok
  const configuredOutput = input.configuredOutputUSDPerMTok
  const isPositive = (value: number): boolean => Number.isFinite(value) && value > 0
  if (isPositive(configuredInput) && isPositive(configuredOutput)) {
    return { price: { input: configuredInput, output: configuredOutput }, source: 'configured' }
  }
  const builtin = officialPriceUsd(input.model, {
    ...(input.window === undefined ? {} : { window: input.window }),
    ...(input.cnyPerUsd === undefined ? {} : { cnyPerUsd: input.cnyPerUsd }),
  })
  if (builtin === undefined) return { price: undefined, source: 'unavailable' }
  return { price: builtin, source: 'builtin' }
}

/** 把价目表渲染成 status 行（只读展示，含来源与币种假设）。 */
export function renderPricingLines(
  input: {
    officialModel: string
    goModel: string
    window?: PriceWindow
    cnyPerUsd?: number
    configuredInputUSDPerMTok: number
    configuredOutputUSDPerMTok: number
  },
): string[] {
  const window = input.window ?? 'peak'
  const rate = input.cnyPerUsd ?? DEFAULT_CNY_PER_USD
  const resolved = resolveOfficialPriceUsd({
    model: input.officialModel,
    configuredInputUSDPerMTok: input.configuredInputUSDPerMTok,
    configuredOutputUSDPerMTok: input.configuredOutputUSDPerMTok,
    window,
    cnyPerUsd: rate,
  })
  const lines: string[] = ['pricing:']
  lines.push(`  table: v${String(PRICING_TABLE.version)}（采集于 ${PRICING_TABLE.asOf}）`)
  lines.push(`  officialSource: ${PRICING_TABLE.source.official}`)
  lines.push(`  goSource: ${PRICING_TABLE.source.go}`)
  lines.push(`  window: ${window}（预留取高峰；空闲档更便宜，用它预留会低估）`)
  lines.push(`  cnyPerUsd: ${String(rate)}（汇率会波动，可用 cnyPerUsd 配置覆盖）`)
  const cny = officialPriceCny(input.officialModel, window)
  if (cny !== undefined) {
    lines.push(
      `  official.cny: ${input.officialModel} 命中输入=${String(cny.cacheHitInput)} 未命中输入=${String(cny.cacheMissInput)} 输出=${String(cny.output)}（元/百万）`,
    )
  }
  if (resolved.price === undefined) {
    lines.push(
      `  official.usd: unavailable —— 模型 "${input.officialModel}" 不在价目表内且未显式配置；` +
        '真实官方审计会被 COST_UNCOMPUTABLE 拒绝',
    )
  } else {
    lines.push(
      `  official.usd: ${input.officialModel} 输入=$${resolved.price.input.toFixed(4)} 输出=$${resolved.price.output.toFixed(4)}（/百万，来源=${resolved.source}）`,
    )
  }
  const go = goPriceUsd(input.goModel)
  if (go === undefined) {
    lines.push(`  go.usd: ${input.goModel} 不在价目表内（Go 走订阅额度，不参与费用闸门）`)
  } else {
    const discount = go.discountNote === undefined ? '' : `，${go.discountNote}`
    lines.push(
      `  go.usd: ${input.goModel} 输入=$${String(go.listInput)} 输出=$${String(go.listOutput)}` +
        `${go.listCacheRead === undefined ? '' : ` 缓存读=$${String(go.listCacheRead)}`}` +
        `${go.listCacheWrite === undefined ? ' 缓存写=无' : ` 缓存写=$${String(go.listCacheWrite)}`}（/百万${discount}）`,
    )
  }
  return lines
}
