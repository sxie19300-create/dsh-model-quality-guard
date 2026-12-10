# MQG V0.3 · L0 模型信号规格（`src/modelsignal.ts`）

本文件是 `SPEC-L0-MODELSIGNAL.md` 的 V0.3 版本：在 V1 的判定算法上补齐
**六维分组、四分类结论、截断三分类、基准晋升门禁与真实恢复链路**。V1 的历史
测试（`tests/modelsignal.test.ts`）保留，语义变化处已按 V0.3 更新并加注。

## 0. 边界

- 本模块**纯内存、有界、不发请求、不碰正文**；只接收调用方算好的结构（分组键、
  计数、finish reason、排除原因）。
- 真实采集在 `src/observe.ts`；接线（状态机联动、审计）在 `src/index.ts`。
  Phase 3 起 `observe.ts` 才会给出 Proxy 测量；Phase 1 只用 Usage 测量验证算法。

## 1. 分组键

### 1.1 四维可比键（截断规则沿用）

```ts
export interface SampleGroupKey { routeKey; thinking; contextBucket; phase }
export function groupKeyOf(input): string          // '\0' 分隔
export function contextBucketOf(inputTokens?: number): string
```

- `contextBucketOf(undefined)` → `'unknown'`：缺失不归入任何已知桶，也不当 0。
- 四维键同时是**存储环**的键：样本按到达顺序保存在有界环里，Reasoning 与截断两条
  规则各自按"过滤 → 切分"读取同一个环（见 §3）。

### 1.2 六维 Reasoning 键

```ts
export interface ReasoningGroupKey extends SampleGroupKey {
  source: 'usage' | 'proxy'
  measurementVersion: number
}
export function reasoningGroupKeyOf(input): string
```

- 完全相同的一次请求，Usage 上报服务端 token、Proxy 上报本地 UTF-8 字节数：量纲不同，
  **必须分轨建基线**；不同 `measurementVersion` 同样不可混。
- `status().readyGroups`、`SignalEvidence.baselineSamples`、`computeVerdict` 的内部判定
  **都只数"同源 + 同版本 + 可晋升 + 未过期"的有效样本**。

### 1.3 测量与样本

```ts
export interface ReasoningMeasurement {
  source: 'usage' | 'proxy'
  unit: 'tokens' | 'utf8_bytes'
  value: number            // 有限、非负
  measurementVersion: number   // 正整数，默认 1
}

export interface ModelSignalSample {
  id: string; at: number; group: SampleGroupKey
  reasoningTokens?: number          // V1 兼容：等价于 usage 测量；缺失时不赋值（≠0）
  measurement?: ReasoningMeasurement // V0.3 显式载体（Phase 3 的 Proxy 用它）
  measurementVersion?: number
  outputTokens?: number
  explicitMaxTokens?: number
  finishReason?: string
  baselineEligible?: boolean        // false = 永不晋升为健康基准
  excludeReason?: 'short-answer' | 'cancelled' | 'rate-limited' | 'network'
    | 'credential' | 'budget-truncated' | 'usage-mismatch' | 'route-incomparable' | 'failed-attempt'
}
```

- **缺失 ≠ 0**：没有 reasoning 字段就不写 `reasoningTokens`；`measurementOf()` 对非法/缺失
  一律返回 `undefined`，绝不回落成 0。
- 单位由 source 决定：`usage → tokens`、`proxy → utf8_bytes`（不匹配即视为非法测量）。
- `explicitMaxTokens` 只取请求方**真的显式给过**的输出上限，不用 adapterDefaults 物化值。

## 2. 判定结果（四分类 + 截断三分类）

```ts
export type SignalClass = 'ANOMALOUS' | 'NORMAL' | 'INCONCLUSIVE' | 'UNAVAILABLE'
```

| 分类 | 含义 | 能否触发 MODEL_SIGNAL |
| --- | --- | --- |
| `ANOMALOUS` | 完整近期窗口里同方向命中数达到阈值 | ✅（唯一允许的） |
| `NORMAL` | 基准达标、窗口完整、且未命中 | ❌ |
| `INCONCLUSIVE` | 样本不足 / 窗口不全 / 基准中位数低于下限 / 截断归因未达阈值 / 配置诊断 | ❌ |
| `UNAVAILABLE` | 从没上报该测量、或样本全部超过回溯跨度、或没有可比样本 | ❌ |

**样本不足、窗口不全、基准低于下限、过期、源不可用、配置诊断都不是 NORMAL**，
也绝不允许据此"清除异常"。

截断三分类（`TruncationAssessment`）：

| 归因 | 判定条件 | 计入"异常命中" |
| --- | --- | --- |
| `config` | 请求显式设了 `maxTokens` **且** `outputTokens >= maxTokens`（输出真的顶到上限） | ❌（走 `CONFIG_DIAGNOSIS`） |
| `anomalous` | 没有显式 `maxTokens` 却 `finishReason === 'max-tokens'` | ✅ |
| `unattributed` | 有 `maxTokens` 但输出没顶到（或输出未知），无法证明上限是原因 | ❌ |
| `mixed` | 同一窗口里同时出现 config 与 anomalous | 仅 anomalous 计数 |

> **存在 `maxTokens` 本身不足以证明配置是原因**：必须有"输出顶到上限"这条结构化证据，
> 否则只能归入 `unattributed`。归因不明不计入异常命中。

## 3. 阈值与窗口（规格默认值）

| 规则 | 基准中位数下限 `minReferenceValue` | 近期窗口 `evaluationWindow` | 同方向命中 `minHits` | 偏离条件 | 基准至少 `minBaselineSamples` |
| --- | --- | --- | --- | --- | --- |
| Usage | `128 tokens` | `5` | `3` | `< 0.3 × 中位数` 或 `> 3.0 × 中位数` | 20 |
| Proxy | `512 utf8_bytes` | `7` | `5` | 同上 | 20 |

- **高低两组不凑数**：低侧命中与高侧命中分别与 `minHits` 比较；相等时优先
  `REASONING_LOW`。明确的 `0` 算低侧命中。
- 窗口里缺测量的样本**跳过**（不当作 0，也不占有效窗口名额）；有效窗口不足
  `evaluationWindow` → `INCONCLUSIVE / window-incomplete`。
- **过滤顺序**：先按可比性与最大回溯跨度过滤，再切分近期窗口与历史基准。
  近期窗口 = 过滤后最后 `evaluationWindow` 条；历史基准 = 更早的样本（去重、有界）。
  **两者不共享样本**。基线只数"有同源同版本测量且 `eligible`"的样本。
- **最大回溯跨度** `maxLookbackMs`：默认 **7 天**（`DEFAULT_MAX_LOOKBACK_MS`），可在
  构造器覆盖；超过跨度的样本既不进窗口也不进基准。全部过期 → `UNAVAILABLE /
  expired-samples`（不是 NORMAL）。
- 截断窗口 = 过滤后最后 `truncationWindow = 10` 条可比样本；窗口未填满时只能
  `INCONCLUSIVE / window-incomplete`，不能声称 NORMAL。

## 3.5 Proxy 采集与隐私例外（V0.3 Phase 3）

`src/observe.ts` 的 `proxySignalFromStream()` 只在**可信 Usage 缺失 `reasoningTokens`**
且配置 `reasoningProxyEnabled === true` 时启用，按已核实的持久化表示（`reasoning-chunks`
的 `texts`、`block-end.block.text`）同步计数：

- **去重**：同一思考块同时有增量与 `block-end` 时只取增量，绝不把两者相加；
- **完整体**：必须同时有 `block-start`/`block-end`、终止 `finish`（`stop`/`tool-calls`/
  `max-tokens`）；中断、缺帧、格式未知、超扫描上限、无法证明完整 → `unavailable`；
- **显式 0**：只有"完整且确实没有思考内容"才允许 Proxy `0`；Usage 明确上报的 `0`
  优先级更高（先于 Proxy）；
- **扫描上限**：`PROXY_MAX_STREAM_ITEMS`(2048) / `PROXY_MAX_TEXTS`(4096) /
  `PROXY_MAX_TEXT_BYTES`(256 KiB) / `PROXY_MAX_BLOCKS`(256)，超限记 `unavailable`。

隐私红线（本例外条款）：允许的中间量只有 **UTF-8 字节数、`complete` 布尔、
`measurementVersion`、稳定的 `unavailable` reason**。禁止保存/缓存正文、生成摘要、
计算正文哈希、输出或外发正文；该约束覆盖启动缓冲、异步队列、异常路径和
`ctx.effect()` 卸载。

**启动缓冲条款**：`index.ts` 的 `#bufferEvent()` 在事件进入缓冲**之前**调用
`sanitizeSessionEventForBuffer()`——把 `reasoning-chunks.texts`、`block-end.block.text`、
`message.content` 里的 reasoning 正文替换为空串（结构、计数、finish 全部保留），并在
剥离前算出 Proxy 测量随缓冲项保存；回放时通过 `Observer.handle()` 的
`reasoningSignal` 参数带入，缓冲里因此**不出现任何正文**。

## 4. 基准晋升门禁（V0.3 关键）
| 场景 | 行为 |
| --- | --- |
| 调用方传 `promotionAllowed: false`（SUSPECT/DEGRADED/RECOVERING 期间） | 样本仍进入**近期观察窗口**（窗口持续更新），但 `eligible=false`，**永不晋升为健康基准** |
| 明显异常窗口里的命中样本 | 判定为 `ANOMALOUS` 时把命中的窗口样本标记 `eligible=false`，之后滑入历史也不计入基线 |
| 恢复验证通过（HEALTHY/UNKNOWN） | 调用方恢复 `promotionAllowed: true`，**新样本**重新可晋升（冻结期旧样本保持排除） |

- 样本有界：每组最多 `maxSamplesPerGroup = 64` 条（保留最近），全局最多
  `maxGroups = 128` 个四维组（LRU 淘汰）。防重放：同一 `id` 只入组一次。
- 信号去重：同一组在"同一窗口状态指纹"（组键 + trigger + hits + 窗口最后一个样本 id）
  下只发一次 `MODEL_SIGNAL`。

## 5. 恢复判定（从真实调度入口接通）

`ModelSignalDetector.cleared({ rule, groupKey, since, now, source?, measurementVersion? })`
返回 `{ cleared, reason, class? }`：

- **Reasoning**：`groupKey` 是六维键（取四维基键定位存储环），必须该轨道的评估为
  `NORMAL`，且近期窗口里的样本**全部晚于 `since`**（`since` = 信号时刻）。
- **截断**：`groupKey` 是四维键，必须截断评估为 `NORMAL`，且截断窗口里的样本全部
  晚于 `since`。
- 无关分组（键不同）、旧样本、`ANOMALOUS` / `INCONCLUSIVE` / `UNAVAILABLE` 一律
  `cleared:false`。

状态机侧（`src/statemachine.ts`）：

- 进入 `SUSPECT`（`recordModelSignal`）时持久化 `modelSignal = { rule, trigger, groupKey,
  source?, measurementVersion?, at }`，并把 `passStreak/failStreak` 清零——恢复必须从
  **信号之后**重新数两轮 L1 PASS。
- `SUSPECT → HEALTHY` 条件：
  - 有待清除 L0 信号（`modelSignalActive === true`）→ 连续两轮 L1 `PASS` **且**
    `l0SignalCleared === true`（由 `scheduler.checkLevel` 调用
    `deps.l0SignalClearedFor` 注入，该回调来自 `index.#l0SignalCleared()`）；
  - 没有待清除 L0 信号（仅由 L1 失败进入）→ 连续两轮 L1 `PASS` 即可，**无需**构造
    `l0SignalCleared`。

## 6. 启动期配置校验（非法即拒绝）

`new ModelSignalDetector(config?)` 合并默认值后调用 `validateModelSignalConfig()`，
有 issue 即抛 `ModelSignalConfigError`（`code = 'MQG_INVALID_MODELSIGNAL_CONFIG'`，
`issues` 为稳定机器可读串）。`index.ts` 捕获后**禁用检测器**并在 status 报
`INVALID_CONFIG`，绝不带非法阈值静默运行。

Validation 清单（Usage / Proxy **分别**校验）：

- `usage.minHits <= usage.evaluationWindow`、`proxy.minHits <= proxy.evaluationWindow`
- `maxSamplesPerGroup >= usage.minBaselineSamples + usage.evaluationWindow`
- `maxSamplesPerGroup >= proxy.minBaselineSamples + proxy.evaluationWindow`
- `truncation.hits <= truncation.window`
- `0 < lowRatio < 1`（两轨各自）
- `highRatio > 1`（两轨各自）
- `maxGroups >= 1`、`maxSamplesPerGroup >= 1`、`maxLookbackMs` 为有限正数
- `minReferenceValue > 0`（两轨各自）、各计数为安全正整数

## 7. 状态输出

`status(now?)`（`now` 默认 `Date.now()`，用于回溯跨度过滤）：

```ts
{
  reasoningSignalAvailable, reasoningSignalReason?, truncationSignalAvailable,
  groups, samples, readyGroups, excluded,
  usage: { source, unit, observed, measured, groups, readyGroups, available, reason? },
  proxy: { source, unit, observed, measured, groups, readyGroups, available, reason? },
  truncation: { windowSize, configuredWindow }
}
```

- `groups` = 保留的四维组数；`samples` = 保留样本总数；`readyGroups` = 达标六维组数。
- `observed` 含已过期样本（"历史上报过"），`measured` 只数回溯跨度内的（"现在可用"）。
- 本机现状：Usage 轨道 `reasoningSignalAvailable === false`（`NO_MEASUREMENT` /
  `NO_REASONING_FIELD`），截断规则可用。

## 8. 测试

- `tests/modelsignal.test.ts`：V1 的 28 条（截断三分类处按 V0.3 更新）。
- `tests/modelsignal-v03.test.ts`：有效基线 1–19、窗口缺失、过期、冻结/解冻、
  异常样本不晋升、双轨隔离、截断三分类、非法配置、恢复证据（同组/新鲜/正常）、有界性。
- `tests/recovery-v03.test.ts`：真实 `checkLevel` → 真实 `StateMachine` 的恢复链路
  （有/无 L0 信号、证据异常不恢复、快照持久化、L2 不注入 `l0SignalCleared`）。

运行：`pnpm run check && pnpm test`。
