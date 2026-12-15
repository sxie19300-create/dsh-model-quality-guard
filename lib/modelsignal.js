/**
 * MQG V0.3 · L0 模型信号（`SPEC-L0-MODELSIGNAL.md`）。
 *
 * V0.3 相对 V1 的四个硬变化：
 *
 * 1. **Reasoning 分组键 = `routeKey + thinking + contextBucket + phase + source +
 *    measurementVersion`**（六维）；截断仍用原四维。一条请求要么贡献 Usage 测量、要么
 *    贡献 Proxy 测量（Phase 3 起），因此两条轨道各自建基线，**互不污染**。
 * 2. **判定结果四分类**：`ANOMALOUS` / `NORMAL` / `INCONCLUSIVE` / `UNAVAILABLE`。
 *    样本不足、窗口不全、基准中位数低于下限、源不可用、配置诊断**都不能算 NORMAL**。
 * 3. **截断三分类**：配置导致（请求方显式 `maxTokens` 且输出真的顶到上限）、异常截断
 *    （没有任何显式上限却 `max-tokens`）、归因不明（有上限但无法证明是它造成的）。
 *    只有"异常截断"计入命中；归因不明不计入。
 * 4. **健康基准有晋升门禁**：`SUSPECT`/`DEGRADED`/`RECOVERING` 期间观察到的样本
 *    （`promotionAllowed=false`）永不晋升为健康基准；明显异常窗口里的命中样本同样
 *    不再晋升。恢复验证通过后由调用方重新允许晋升（解冻）。
 *
 * 回溯跨度（`maxLookbackMs`，默认 **7 天**）是有限值：超过跨度的样本既不进近期窗口
 * 也不进历史基准。近期窗口与历史基准按"过滤后的样本序列"切分，**不共享样本**。
 *
 * 本模块纯内存、有界、不发请求、不碰任何正文。
 */
/** 分组键分隔符：用 NUL 保证任何一段的内容都不会与分隔符混淆。 */
const GROUP_KEY_SEPARATOR = '\0';
/** 上下文桶边界（按 8k/32k/128k = 8192/32768/131072）。 */
const CONTEXT_8K = 8 * 1024;
const CONTEXT_32K = 32 * 1024;
const CONTEXT_128K = 128 * 1024;
/** 稳定 join 出四维组标识（截断规则用）。 */
export function groupKeyOf(input) {
    return [input.routeKey, input.thinking, input.contextBucket, input.phase].join(GROUP_KEY_SEPARATOR);
}
/** 稳定 join 出六维 Reasoning 组标识（供状态/审计/测试使用）。 */
export function reasoningGroupKeyOf(input) {
    return [
        ...groupKeyOf(input).split(GROUP_KEY_SEPARATOR),
        input.source,
        String(input.measurementVersion),
    ].join(GROUP_KEY_SEPARATOR);
}
/** 从一个六维键里取回四维键（存储层按四维建环，评估时再按来源/版本过滤）。 */
export function baseGroupKeyOf(reasoningKey) {
    const parts = reasoningKey.split(GROUP_KEY_SEPARATOR);
    // 四维键 + source + measurementVersion = 6 段。
    if (parts.length < 6)
        return undefined;
    return parts.slice(0, 4).join(GROUP_KEY_SEPARATOR);
}
/**
 * 粗粒度上下文长度桶。
 *
 * `undefined`（以及非有限/负数）→ `'unknown'`：**缺失不归入任何已知桶**，也绝不当 0
 * 落进 `'0-8k'`，否则短上下文与未知上下文会被并成同一个能力窗口。
 */
export function contextBucketOf(inputTokens) {
    if (inputTokens === undefined || !Number.isFinite(inputTokens) || inputTokens < 0)
        return 'unknown';
    if (inputTokens < CONTEXT_8K)
        return '0-8k';
    if (inputTokens < CONTEXT_32K)
        return '8k-32k';
    if (inputTokens < CONTEXT_128K)
        return '32k-128k';
    return '128k+';
}
/* ------------------------------------------------------------------ *
 * §3.2 测量与样本
 * ------------------------------------------------------------------ */
/** 全局默认的测量算法版本（两轨各自独立演进时都能显式覆盖）。 */
export const DEFAULT_MEASUREMENT_VERSION = 1;
/** 判定证据里最多携带多少个命中样本 id（供审计追踪，不含任何正文）。 */
const MAX_HIT_IDS = 5;
/** 数值读取：有限、非负才返回。 */
function finiteNonNegative(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return undefined;
    return value;
}
/** 正整数读取。 */
function positiveInt(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1)
        return undefined;
    return Math.trunc(value);
}
/** 从样本里取出有效测量；非法/缺失一律 `undefined`（**不回落成 0**）。 */
export function measurementOf(sample) {
    const explicit = sample.measurement;
    if (explicit !== undefined) {
        if (explicit.source !== 'usage' && explicit.source !== 'proxy')
            return undefined;
        const unit = explicit.source === 'usage' ? 'tokens' : 'utf8_bytes';
        if (explicit.unit !== unit)
            return undefined;
        const value = finiteNonNegative(explicit.value);
        const version = positiveInt(explicit.measurementVersion);
        if (value === undefined || version === undefined)
            return undefined;
        return { source: explicit.source, unit, value, measurementVersion: version };
    }
    const value = finiteNonNegative(sample.reasoningTokens);
    if (value === undefined)
        return undefined;
    const version = positiveInt(sample.measurementVersion) ?? DEFAULT_MEASUREMENT_VERSION;
    return { source: 'usage', unit: 'tokens', value, measurementVersion: version };
}
/** 中位数；空数组返回 null。 */
function medianOf(values) {
    if (values.length === 0)
        return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 1)
        return sorted[mid];
    return (sorted[mid - 1] + sorted[mid]) / 2;
}
/** 六维组比较：来源 + 版本都必须一致。 */
function sameMeasurement(a, b) {
    return a.source === b.source && a.measurementVersion === b.measurementVersion;
}
/** 默认回溯跨度：7 天（有限值；在 SPEC 与阶段报告中写明）。 */
export const DEFAULT_MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/** 规格默认值（V0.3 阈值表）。 */
export const DEFAULT_MODEL_SIGNAL_CONFIG = {
    usage: {
        minBaselineSamples: 20,
        minReferenceValue: 128,
        evaluationWindow: 5,
        minHits: 3,
        lowRatio: 0.3,
        highRatio: 3,
    },
    proxy: {
        minBaselineSamples: 20,
        minReferenceValue: 512,
        evaluationWindow: 7,
        minHits: 5,
        lowRatio: 0.3,
        highRatio: 3,
    },
    truncation: { window: 10, hits: 3 },
    maxSamplesPerGroup: 64,
    maxGroups: 128,
    maxLookbackMs: DEFAULT_MAX_LOOKBACK_MS,
};
/** 配置非法时抛出的错误（带 `code` 与逐条 issue，便于启动期明确拒绝）。 */
export class ModelSignalConfigError extends Error {
    code = 'MQG_INVALID_MODELSIGNAL_CONFIG';
    issues;
    constructor(issues) {
        super(`${'MQG_INVALID_MODELSIGNAL_CONFIG'}: ${issues.join('; ')}`);
        this.issues = [...issues];
    }
}
/** 数值覆盖：非有限 → 回退；整数项截断。 */
function overrideInt(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.trunc(value);
}
/** 比例覆盖：非有限 → 回退（合法性留给校验器判断）。 */
function overrideRatio(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return value;
}
/** 合并默认配置与覆盖（只做类型清洗，不做合法性修复——非法配置必须被拒绝）。 */
export function resolveModelSignalConfig(overrides) {
    const base = DEFAULT_MODEL_SIGNAL_CONFIG;
    const usage = overrides?.usage;
    const proxy = overrides?.proxy;
    const truncation = overrides?.truncation;
    return {
        usage: {
            minBaselineSamples: overrideInt(usage?.minBaselineSamples, base.usage.minBaselineSamples),
            minReferenceValue: overrideInt(usage?.minReferenceValue, base.usage.minReferenceValue),
            evaluationWindow: overrideInt(usage?.evaluationWindow, base.usage.evaluationWindow),
            minHits: overrideInt(usage?.minHits, base.usage.minHits),
            lowRatio: overrideRatio(usage?.lowRatio, base.usage.lowRatio),
            highRatio: overrideRatio(usage?.highRatio, base.usage.highRatio),
        },
        proxy: {
            minBaselineSamples: overrideInt(proxy?.minBaselineSamples, base.proxy.minBaselineSamples),
            minReferenceValue: overrideInt(proxy?.minReferenceValue, base.proxy.minReferenceValue),
            evaluationWindow: overrideInt(proxy?.evaluationWindow, base.proxy.evaluationWindow),
            minHits: overrideInt(proxy?.minHits, base.proxy.minHits),
            lowRatio: overrideRatio(proxy?.lowRatio, base.proxy.lowRatio),
            highRatio: overrideRatio(proxy?.highRatio, base.proxy.highRatio),
        },
        truncation: {
            window: overrideInt(truncation?.window, base.truncation.window),
            hits: overrideInt(truncation?.hits, base.truncation.hits),
        },
        maxSamplesPerGroup: overrideInt(overrides?.maxSamplesPerGroup, base.maxSamplesPerGroup),
        maxGroups: overrideInt(overrides?.maxGroups, base.maxGroups),
        maxLookbackMs: overrideInt(overrides?.maxLookbackMs, base.maxLookbackMs),
    };
}
/** 校验一条 Reasoning 规则；返回 issue 列表（空 = 合法）。 */
function validateReasoningRule(name, rule, cap) {
    const issues = [];
    if (!Number.isSafeInteger(rule.minBaselineSamples) || rule.minBaselineSamples < 1) {
        issues.push(`${name}.minBaselineSamples.not-positive-integer`);
    }
    if (!Number.isSafeInteger(rule.evaluationWindow) || rule.evaluationWindow < 1) {
        issues.push(`${name}.evaluationWindow.not-positive-integer`);
    }
    if (!Number.isSafeInteger(rule.minHits) || rule.minHits < 1) {
        issues.push(`${name}.minHits.not-positive-integer`);
    }
    if (rule.minHits > rule.evaluationWindow) {
        issues.push(`${name}.minHits>evaluationWindow`);
    }
    if (cap < rule.minBaselineSamples + rule.evaluationWindow) {
        issues.push(`maxSamplesPerGroup<${name}.minBaselineSamples+evaluationWindow`);
    }
    if (!Number.isFinite(rule.minReferenceValue) || rule.minReferenceValue <= 0) {
        issues.push(`${name}.minReferenceValue.not-positive`);
    }
    if (!Number.isFinite(rule.lowRatio) || rule.lowRatio <= 0 || rule.lowRatio >= 1) {
        issues.push(`${name}.lowRatio.out-of-range`);
    }
    if (!Number.isFinite(rule.highRatio) || rule.highRatio <= 1) {
        issues.push(`${name}.highRatio.out-of-range`);
    }
    return issues;
}
/**
 * 启动期配置校验（规格硬要求）：Usage 与 Proxy **分别**校验。
 *
 * 返回空数组表示合法；否则调用方必须拒绝启用检测器（构造器会抛
 * `ModelSignalConfigError`）。
 */
export function validateModelSignalConfig(config) {
    const issues = [];
    if (!Number.isSafeInteger(config.maxGroups) || config.maxGroups < 1) {
        issues.push('maxGroups.not-positive-integer');
    }
    if (!Number.isSafeInteger(config.maxSamplesPerGroup) || config.maxSamplesPerGroup < 1) {
        issues.push('maxSamplesPerGroup.not-positive-integer');
    }
    if (!Number.isFinite(config.maxLookbackMs) || config.maxLookbackMs <= 0) {
        issues.push('maxLookbackMs.not-finite-positive');
    }
    issues.push(...validateReasoningRule('usage', config.usage, config.maxSamplesPerGroup));
    issues.push(...validateReasoningRule('proxy', config.proxy, config.maxSamplesPerGroup));
    if (!Number.isSafeInteger(config.truncation.window) || config.truncation.window < 1) {
        issues.push('truncation.window.not-positive-integer');
    }
    if (!Number.isSafeInteger(config.truncation.hits) || config.truncation.hits < 1) {
        issues.push('truncation.hits.not-positive-integer');
    }
    if (config.truncation.hits > config.truncation.window) {
        issues.push('truncation.hits>truncation.window');
    }
    return issues;
}
/** 过滤：回溯跨度内、非排除样本（排除样本根本不会入组）。 */
function withinLookback(sample, now, maxLookbackMs) {
    if (!Number.isFinite(sample.at))
        return false;
    return now - sample.at <= maxLookbackMs;
}
/** 切分：返回 [基准样本, 近期窗口样本]（不共享样本；窗口为最后 windowSize 条）。 */
function splitWindow(samples, windowSize, now, maxLookbackMs) {
    const recent = [];
    for (const stored of samples) {
        if (withinLookback(stored.sample, now, maxLookbackMs))
            recent.push(stored);
    }
    const start = Math.max(0, recent.length - windowSize);
    return { baseline: recent.slice(0, start), window: recent.slice(start) };
}
/** 评估截断规则（三分类）。 */
function assessTruncation(context) {
    const { samples, now, config } = context;
    const { baseline: _baseline, window } = splitWindow(samples, config.truncation.window, now, config.maxLookbackMs);
    void _baseline;
    if (window.length === 0) {
        return {
            rule: 'TRUNCATION',
            class: 'UNAVAILABLE',
            reason: 'no-comparable-samples',
            windowSize: 0,
            truncationCount: 0,
            explicitCapCount: 0,
            configCausedCount: 0,
            anomalousCount: 0,
            unattributedCount: 0,
        };
    }
    let truncationCount = 0;
    let explicitCapCount = 0;
    let configCausedCount = 0;
    let anomalousCount = 0;
    let unattributedCount = 0;
    const anomalousIds = [];
    for (const stored of window) {
        const sample = stored.sample;
        if (sample.finishReason !== 'max-tokens')
            continue;
        truncationCount += 1;
        const explicitCap = finiteNonNegative(sample.explicitMaxTokens);
        const output = finiteNonNegative(sample.outputTokens);
        if (explicitCap !== undefined)
            explicitCapCount += 1;
        if (explicitCap === undefined) {
            // 没有任何显式输出上限却顶到 max-tokens：异常截断。
            anomalousCount += 1;
            anomalousIds.push(sample.id);
        }
        else if (output !== undefined && output >= explicitCap) {
            // 输出真的顶到了请求方设置的上限：证据指向配置。
            configCausedCount += 1;
        }
        else {
            // 有上限但输出没顶到（或输出未知）：无法证明上限是原因。
            unattributedCount += 1;
        }
    }
    const base = {
        rule: 'TRUNCATION',
        windowSize: window.length,
        truncationCount,
        explicitCapCount,
        configCausedCount,
        anomalousCount,
        unattributedCount,
    };
    // 窗口未填满时既不能报 ANOMALOUS，也不能报配置诊断或 NORMAL。
    if (window.length < config.truncation.window) {
        return { ...base, class: 'INCONCLUSIVE', reason: 'window-incomplete' };
    }
    if (anomalousCount >= config.truncation.hits) {
        return {
            ...base,
            class: 'ANOMALOUS',
            reason: 'anomalous-truncation',
            hits: anomalousCount,
            hitIds: anomalousIds.slice(0, MAX_HIT_IDS),
            attribution: 'anomalous',
        };
    }
    if (truncationCount > 0) {
        if (configCausedCount >= config.truncation.hits && anomalousCount === 0 && unattributedCount === 0) {
            return { ...base, class: 'INCONCLUSIVE', reason: 'configured-cap', attribution: 'config' };
        }
        const attribution = configCausedCount > 0 && anomalousCount > 0
            ? 'mixed'
            : unattributedCount > 0 && (configCausedCount > 0 || anomalousCount > 0)
                ? 'mixed'
                : unattributedCount > 0
                    ? 'unattributed'
                    : anomalousCount > 0
                        ? 'anomalous'
                        : 'config';
        return { ...base, class: 'INCONCLUSIVE', reason: 'insufficient-anomalies', attribution };
    }
    return { ...base, class: 'NORMAL', reason: 'normal' };
}
/** 评估一条 Reasoning 轨道（同源同版本，可晋升基准）。 */
function assessReasoning(context, source, measurementVersion) {
    const { samples, now, config } = context;
    const rule = source === 'usage' ? config.usage : config.proxy;
    const unit = source === 'usage' ? 'tokens' : 'utf8_bytes';
    const { baseline, window } = splitWindow(samples, rule.evaluationWindow, now, config.maxLookbackMs);
    const valueOf = (stored) => {
        const measurement = stored.measurement;
        if (measurement === undefined)
            return undefined;
        if (measurement.source !== source || measurement.measurementVersion !== measurementVersion)
            return undefined;
        return measurement.value;
    };
    const validBaseline = [];
    for (const stored of baseline) {
        const value = valueOf(stored);
        if (value === undefined)
            continue;
        // 冻结期 / 明显异常窗口的样本不晋升为健康基准。
        if (!stored.eligible)
            continue;
        validBaseline.push(value);
    }
    const validWindow = window.filter((stored) => valueOf(stored) !== undefined);
    /** 该轨道历史上出现过的有效测量总数（含已超回溯跨度的），用于区分"从没上报"与"已过期"。 */
    const observedCount = samples.reduce((count, stored) => (valueOf(stored) === undefined ? count : count + 1), 0);
    const base = {
        rule: 'REASONING',
        source,
        unit,
        measurementVersion,
        baselineSamples: validBaseline.length,
        windowSize: validWindow.length,
    };
    if (validWindow.length === 0 && validBaseline.length === 0) {
        const expired = observedCount > 0;
        return {
            ...base,
            class: 'UNAVAILABLE',
            reason: expired ? 'expired-samples' : 'no-measurement',
            unavailableReason: expired ? 'NO_FRESH_SAMPLES' : 'NO_MEASUREMENT',
            baselineMedian: null,
        };
    }
    if (validBaseline.length < rule.minBaselineSamples) {
        return {
            ...base,
            class: 'INCONCLUSIVE',
            reason: 'insufficient-baseline',
            baselineMedian: medianOf(validBaseline),
        };
    }
    const median = medianOf(validBaseline);
    if (median === null || median < rule.minReferenceValue) {
        // 基准本身太小：比例规则不开启，但这不是"正常"。
        return { ...base, class: 'INCONCLUSIVE', reason: 'baseline-below-floor', baselineMedian: median };
    }
    if (validWindow.length < rule.evaluationWindow) {
        return { ...base, class: 'INCONCLUSIVE', reason: 'window-incomplete', baselineMedian: median };
    }
    const lowThreshold = median * rule.lowRatio;
    const highThreshold = median * rule.highRatio;
    let lowHits = 0;
    let highHits = 0;
    const lowIds = [];
    const highIds = [];
    for (const stored of validWindow) {
        const value = valueOf(stored);
        if (value === 0 || value < lowThreshold) {
            lowHits += 1;
            lowIds.push(stored.sample.id);
        }
        else if (value > highThreshold) {
            highHits += 1;
            highIds.push(stored.sample.id);
        }
    }
    if (lowHits >= rule.minHits || highHits >= rule.minHits) {
        const useLow = lowHits >= highHits;
        const ids = useLow ? lowIds : highIds;
        return {
            ...base,
            class: 'ANOMALOUS',
            reason: useLow ? 'anomalous-low' : 'anomalous-high',
            baselineMedian: median,
            hits: ids.length,
            hitIds: ids.slice(0, MAX_HIT_IDS),
            threshold: { low: lowThreshold, high: highThreshold },
        };
    }
    return {
        ...base,
        class: 'NORMAL',
        reason: 'normal',
        baselineMedian: median,
        threshold: { low: lowThreshold, high: highThreshold },
    };
}
/** 信号指纹：同一组在同一个窗口状态下只发一次信号。 */
function fingerprintOf(groupKey, trigger, hits, samples) {
    const lastId = samples.length > 0 ? samples[samples.length - 1].sample.id : '';
    return [groupKey, trigger, String(hits), lastId].join(GROUP_KEY_SEPARATOR);
}
/** 有界 LRU 访问：取（或建）组并把组刷到队尾；超限淘汰最久未活动组。 */
function touchGroup(groups, group, at, maxGroups) {
    const groupKey = groupKeyOf(group);
    const existing = groups.get(groupKey);
    if (existing !== undefined) {
        groups.delete(groupKey);
        existing.group = group;
        if (Number.isFinite(at))
            existing.lastActivity = at;
        groups.set(groupKey, existing);
        return existing;
    }
    const created = {
        groupKey,
        group,
        samples: [],
        lastActivity: Number.isFinite(at) ? at : 0,
    };
    groups.set(groupKey, created);
    while (groups.size > maxGroups) {
        const oldest = groups.keys().next();
        if (oldest.done === true)
            break;
        groups.delete(oldest.value);
    }
    return created;
}
/**
 * L0 模型信号检测器（V0.3）。
 *
 * 有界性：每个四维组只留最近 `maxSamplesPerGroup` 条（默认 64），全局最多
 * `maxGroups` 个组（默认 128），超限按最久未活动淘汰。进程内纯内存，不写盘、不发请求。
 *
 * 幂等性：同一 `id` 重放不会重复入组；同一窗口状态不会重复产生信号。
 *
 * 基准晋升门禁：`observe(sample, { promotionAllowed })` 为 false 的样本仍进近期窗口，
 * 但永不进入健康基准；明显异常窗口里的命中样本也会被永久取消晋升资格。
 */
export class ModelSignalDetector {
    config;
    /** 四维组表；Map 的插入顺序即 LRU 顺序。 */
    groups = new Map();
    /** 排除计数（按原因）。 */
    excludedCounts = {};
    constructor(config) {
        const resolved = resolveModelSignalConfig(config);
        const issues = validateModelSignalConfig(resolved);
        if (issues.length > 0)
            throw new ModelSignalConfigError(issues);
        this.config = resolved;
    }
    /** 当前生效配置（只读快照）。 */
    get settings() {
        return this.config;
    }
    /**
     * 吸收一个样本，返回**该样本引起的**判定（可能为 `none`）。
     *
     * 顺序：排除 → 入组（有界）→ 评估（截断三分类 → Reasoning 四分类）→
     * 指纹去重 → 异常窗口样本取消晋升资格。
     */
    observe(sample, options) {
        if (typeof sample.id !== 'string' || sample.id.length === 0)
            return { kind: 'none', reason: 'no-anomaly' };
        if (typeof sample.at !== 'number' || !Number.isFinite(sample.at))
            return { kind: 'none', reason: 'no-anomaly' };
        if (sample.group === undefined || typeof sample.group.routeKey !== 'string') {
            return { kind: 'none', reason: 'no-anomaly' };
        }
        // 步骤 1：排除规则。被排除的样本从没进过能力窗口（不是删除，是从未吸收）。
        if (sample.excludeReason !== undefined) {
            const reason = sample.excludeReason;
            this.excludedCounts[reason] = (this.excludedCounts[reason] ?? 0) + 1;
            return { kind: 'none', reason: 'no-anomaly' };
        }
        // 步骤 2：入组（有界）。同一 id 重放不再入组——否则重放会伪造出新的窗口状态。
        const state = touchGroup(this.groups, sample.group, sample.at, this.config.maxGroups);
        if (state.samples.some((existing) => existing.sample.id === sample.id)) {
            return { kind: 'none', reason: 'no-anomaly' };
        }
        const measurement = measurementOf(sample);
        const eligible = (options?.promotionAllowed ?? true) && sample.baselineEligible !== false;
        state.samples.push({ sample, ...(measurement === undefined ? {} : { measurement }), eligible });
        const overflow = state.samples.length - this.config.maxSamplesPerGroup;
        if (overflow > 0)
            state.samples.splice(0, overflow);
        // 步骤 3：评估。
        const assessment = this.#assessState(state, sample.at);
        const verdict = this.#verdictOf(assessment);
        // 步骤 4：指纹去重（同一窗口状态只发一次）。
        if (verdict.kind !== 'none') {
            const fingerprint = fingerprintOf(assessment.groupKey, verdict.trigger, verdict.evidence.hits, state.samples);
            if (state.lastSignalFingerprint === fingerprint)
                return { kind: 'none', reason: 'no-anomaly' };
            state.lastSignalFingerprint = fingerprint;
        }
        // 步骤 5：明显异常的样本不得晋升为健康基准。
        // hitIds 只是审计里最多 5 条的展示样例；这里必须按同一窗口/阈值重算全部命中，
        // 否则第 6 条起的异常样本会在滑出窗口后污染健康基线。
        if (assessment.truncation.class === 'ANOMALOUS') {
            const { window } = splitWindow(state.samples, this.config.truncation.window, sample.at, this.config.maxLookbackMs);
            for (const stored of window) {
                if (stored.sample.finishReason === 'max-tokens' && finiteNonNegative(stored.sample.explicitMaxTokens) === undefined) {
                    stored.eligible = false;
                }
            }
        }
        for (const reasoning of assessment.reasoning) {
            if (reasoning.class !== 'ANOMALOUS')
                continue;
            const rule = reasoning.source === 'usage' ? this.config.usage : this.config.proxy;
            const { window } = splitWindow(state.samples, rule.evaluationWindow, sample.at, this.config.maxLookbackMs);
            const lowThreshold = reasoning.threshold?.low;
            const highThreshold = reasoning.threshold?.high;
            for (const stored of window) {
                const measurement = stored.measurement;
                if (measurement === undefined)
                    continue;
                if (measurement.source !== reasoning.source || measurement.measurementVersion !== reasoning.measurementVersion)
                    continue;
                if (reasoning.reason === 'anomalous-low') {
                    if (measurement.value === 0 || (lowThreshold !== undefined && measurement.value < lowThreshold))
                        stored.eligible = false;
                }
                else if (highThreshold !== undefined && measurement.value > highThreshold) {
                    stored.eligible = false;
                }
            }
        }
        return verdict;
    }
    /**
     * 只查询当前判定，不吸收样本（幂等、无副作用：不建组、不改指纹、不改 status）。
     *
     * 兼容 V1 的调用形状：评估 Usage 轨道的默认版本（`DEFAULT_MEASUREMENT_VERSION`）。
     * 需要看 Proxy 轨道或四分类结果时用 `assess()`。
     */
    evaluate(group, now) {
        const groupKey = groupKeyOf(group);
        const state = this.groups.get(groupKey);
        if (state === undefined)
            return { kind: 'none', reason: 'insufficient-baseline' };
        return this.#verdictOf(this.#assessState(state, now));
    }
    /** 完整评估：截断（四维）+ 该组出现过的全部 Reasoning 轨道（六维）。 */
    assess(group, now) {
        const groupKey = groupKeyOf(group);
        const state = this.groups.get(groupKey);
        if (state === undefined) {
            return {
                groupKey,
                truncation: {
                    rule: 'TRUNCATION',
                    class: 'UNAVAILABLE',
                    reason: 'no-comparable-samples',
                    windowSize: 0,
                    truncationCount: 0,
                    explicitCapCount: 0,
                    configCausedCount: 0,
                    anomalousCount: 0,
                    unattributedCount: 0,
                },
                reasoning: [],
            };
        }
        const internal = this.#assessState(state, now);
        return { groupKey: internal.groupKey, truncation: internal.truncation, reasoning: internal.reasoning };
    }
    /**
     * 恢复判定：某条既有 L0 信号是否已被**新鲜**且**同组**的 NORMAL 证据清除。
     *
     * - 必须同一四维组（`groupKey` 来自状态机记录的触发组）。
     * - Reasoning 信号：该六维轨道的评估必须是 `NORMAL`，且近期窗口里的样本全部晚于
     *   `since`（无关分组、旧样本、ANOMALOUS/INCONCLUSIVE/UNAVAILABLE 都不能清除）。
     * - 截断信号：截断窗口评估必须是 `NORMAL`，且窗口样本全部晚于 `since`。
     */
    cleared(input) {
        const baseKey = baseGroupKeyOf(input.groupKey) ?? input.groupKey;
        const state = this.groups.get(baseKey);
        if (state === undefined)
            return { cleared: false, reason: 'group-missing', rule: input.rule };
        const internal = this.#assessState(state, input.now);
        if (input.rule === 'TRUNCATION') {
            const assessment = internal.truncation;
            if (assessment.class !== 'NORMAL')
                return { cleared: false, reason: assessment.reason, rule: 'TRUNCATION', class: assessment.class };
            const window = splitWindow(state.samples, this.config.truncation.window, input.now, this.config.maxLookbackMs).window;
            if (window.length < this.config.truncation.window) {
                return { cleared: false, reason: 'stale-window', rule: 'TRUNCATION', class: assessment.class };
            }
            if (window.some((stored) => stored.sample.at <= input.since)) {
                return { cleared: false, reason: 'stale-evidence', rule: 'TRUNCATION', class: assessment.class };
            }
            return { cleared: true, reason: 'fresh-normal', rule: 'TRUNCATION', class: assessment.class };
        }
        const source = input.source ?? 'usage';
        const version = input.measurementVersion ?? DEFAULT_MEASUREMENT_VERSION;
        const assessment = internal.reasoning.find((item) => item.source === source && item.measurementVersion === version);
        if (assessment === undefined)
            return { cleared: false, reason: 'track-missing', rule: 'REASONING' };
        if (assessment.class !== 'NORMAL') {
            return { cleared: false, reason: assessment.reason, rule: 'REASONING', class: assessment.class };
        }
        const rule = source === 'usage' ? this.config.usage : this.config.proxy;
        const window = splitWindow(state.samples, rule.evaluationWindow, input.now, this.config.maxLookbackMs).window;
        const matching = window.filter((stored) => {
            const measurement = stored.measurement;
            return measurement !== undefined && sameMeasurement(measurement, { source, unit: assessment.unit, value: 0, measurementVersion: version });
        });
        if (matching.length < rule.evaluationWindow) {
            return { cleared: false, reason: 'stale-window', rule: 'REASONING', class: assessment.class };
        }
        if (matching.some((stored) => stored.sample.at <= input.since)) {
            return { cleared: false, reason: 'stale-evidence', rule: 'REASONING', class: assessment.class };
        }
        return { cleared: true, reason: 'fresh-normal', rule: 'REASONING', class: assessment.class };
    }
    /** 当前状态（供 `mqg status` 展示；只读、无副作用）。`now` 用于回溯跨度过滤。 */
    status(now = Date.now()) {
        let samples = 0;
        let usageMeasured = 0;
        let proxyMeasured = 0;
        let usageObserved = 0;
        let proxyObserved = 0;
        const usageKeys = new Set();
        const proxyKeys = new Set();
        const usageReady = new Set();
        const proxyReady = new Set();
        for (const state of this.groups.values()) {
            samples += state.samples.length;
            if (state.samples.length === 0)
                continue;
            // 观测计数：只要该来源/版本真的上报过测量就算（含已超回溯跨度的）。
            for (const stored of state.samples) {
                const measurement = stored.measurement;
                if (measurement === undefined)
                    continue;
                const key = reasoningGroupKeyOf({
                    ...state.group,
                    source: measurement.source,
                    measurementVersion: measurement.measurementVersion,
                });
                if (measurement.source === 'usage') {
                    usageKeys.add(key);
                    usageObserved += 1;
                }
                else {
                    proxyKeys.add(key);
                    proxyObserved += 1;
                }
            }
            const internal = this.#assessState(state, now);
            for (const reasoning of internal.reasoning) {
                const key = reasoningGroupKeyOf({
                    ...state.group,
                    source: reasoning.source,
                    measurementVersion: reasoning.measurementVersion,
                });
                if (reasoning.source === 'usage') {
                    usageKeys.add(key);
                    usageMeasured += (reasoning.baselineSamples ?? 0) + (reasoning.windowSize ?? 0);
                    if (reasoning.baselineSamples !== undefined && reasoning.baselineSamples >= this.config.usage.minBaselineSamples) {
                        usageReady.add(key);
                    }
                }
                else {
                    proxyKeys.add(key);
                    proxyMeasured += (reasoning.baselineSamples ?? 0) + (reasoning.windowSize ?? 0);
                    if (reasoning.baselineSamples !== undefined && reasoning.baselineSamples >= this.config.proxy.minBaselineSamples) {
                        proxyReady.add(key);
                    }
                }
            }
        }
        const truncationSamples = this.#truncationSampleCount();
        const usageAvailable = usageMeasured > 0;
        const proxyAvailable = proxyMeasured > 0;
        const usageTrack = {
            source: 'usage',
            unit: 'tokens',
            observed: usageObserved,
            measured: usageMeasured,
            groups: usageKeys.size,
            readyGroups: usageReady.size,
            available: usageAvailable,
            ...(usageAvailable ? {} : { reason: usageObserved > 0 ? 'NO_FRESH_SAMPLES' : 'NO_MEASUREMENT' }),
        };
        const proxyTrack = {
            source: 'proxy',
            unit: 'utf8_bytes',
            observed: proxyObserved,
            measured: proxyMeasured,
            groups: proxyKeys.size,
            readyGroups: proxyReady.size,
            available: proxyAvailable,
            ...(proxyAvailable ? {} : { reason: proxyObserved > 0 ? 'NO_FRESH_SAMPLES' : 'NO_MEASUREMENT' }),
        };
        const status = {
            // 兼容 V1 字段：只要历史上观测到 usage 测量就为 true（哪怕已过期）。
            reasoningSignalAvailable: usageObserved > 0,
            truncationSignalAvailable: true,
            groups: this.groups.size,
            samples,
            readyGroups: usageReady.size + proxyReady.size,
            excluded: { ...this.excludedCounts },
            usage: usageTrack,
            proxy: proxyTrack,
            truncation: { windowSize: truncationSamples, configuredWindow: this.config.truncation.window },
        };
        if (usageObserved === 0)
            status.reasoningSignalReason = 'NO_REASONING_FIELD';
        return status;
    }
    /** 清空（HMR / 重载）：组、样本与排除计数一起归零。 */
    reset() {
        this.groups.clear();
        for (const key of Object.keys(this.excludedCounts))
            delete this.excludedCounts[key];
    }
    /** 截断窗口内可比样本总数（跨组求和；只用于展示）。 */
    #truncationSampleCount() {
        let count = 0;
        for (const state of this.groups.values()) {
            count += Math.min(state.samples.length, this.config.truncation.window);
        }
        return count;
    }
    /** 对一个组做完整评估（无副作用）。 */
    #assessState(state, now) {
        const context = { samples: state.samples, now, config: this.config };
        const truncation = assessTruncation(context);
        const reasoning = [];
        const seen = new Set();
        for (const stored of state.samples) {
            const measurement = stored.measurement;
            if (measurement === undefined)
                continue;
            const key = `${measurement.source}@${String(measurement.measurementVersion)}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            reasoning.push(assessReasoning(context, measurement.source, measurement.measurementVersion));
        }
        return { groupKey: state.groupKey, truncation, reasoning };
    }
    /** 把内部评估映射成发射用的 verdict（截断优先）。 */
    #verdictOf(assessment) {
        const truncation = assessment.truncation;
        if (truncation.class === 'ANOMALOUS') {
            const evidence = {
                groupKey: assessment.groupKey,
                baselineSamples: truncation.baselineSamples ?? 0,
                baselineMedian: truncation.baselineMedian ?? null,
                windowSize: truncation.windowSize ?? 0,
                hits: truncation.hits ?? 0,
                hitIds: truncation.hitIds ?? [],
                truncationCount: truncation.truncationCount,
                explicitCapCount: truncation.explicitCapCount,
                configCausedCount: truncation.configCausedCount,
                anomalousCount: truncation.anomalousCount,
                unattributedCount: truncation.unattributedCount,
            };
            return { kind: 'MODEL_SIGNAL', trigger: 'TRUNCATION', evidence };
        }
        if (truncation.class === 'INCONCLUSIVE' &&
            truncation.reason === 'configured-cap' &&
            truncation.configCausedCount >= this.config.truncation.hits) {
            const evidence = {
                groupKey: assessment.groupKey,
                baselineSamples: 0,
                baselineMedian: null,
                windowSize: truncation.windowSize ?? 0,
                hits: 0,
                hitIds: [],
                truncationCount: truncation.truncationCount,
                explicitCapCount: truncation.explicitCapCount,
                configCausedCount: truncation.configCausedCount,
                anomalousCount: truncation.anomalousCount,
                unattributedCount: truncation.unattributedCount,
            };
            return { kind: 'CONFIG_DIAGNOSIS', trigger: 'TRUNCATION_WITH_EXPLICIT_CAP', evidence };
        }
        const anomalous = assessment.reasoning
            .filter((item) => item.class === 'ANOMALOUS')
            .sort((a, b) => (b.hits ?? 0) - (a.hits ?? 0))[0];
        if (anomalous !== undefined) {
            const evidence = {
                groupKey: reasoningGroupKeyOf({
                    ...this.#groupKeyOfState(assessment.groupKey),
                    source: anomalous.source,
                    measurementVersion: anomalous.measurementVersion,
                }),
                baselineSamples: anomalous.baselineSamples ?? 0,
                baselineMedian: anomalous.baselineMedian ?? null,
                windowSize: anomalous.windowSize ?? 0,
                hits: anomalous.hits ?? 0,
                hitIds: anomalous.hitIds ?? [],
                source: anomalous.source,
                measurementVersion: anomalous.measurementVersion,
            };
            if (anomalous.threshold !== undefined)
                evidence.threshold = anomalous.threshold;
            return {
                kind: 'MODEL_SIGNAL',
                trigger: anomalous.reason === 'anomalous-high' ? 'REASONING_HIGH' : 'REASONING_LOW',
                evidence,
            };
        }
        // 无信号：把"为什么不是 NORMAL"如实翻译成 V1 的 reason 词表（调用方只需知道
        // "这次没产生信号"；细粒度四分类请用 assess()）。
        const usageAssessment = assessment.reasoning.find((item) => item.source === 'usage');
        if (usageAssessment === undefined) {
            const proxyAssessment = assessment.reasoning.find((item) => item.source === 'proxy');
            if (proxyAssessment !== undefined && proxyAssessment.class === 'INCONCLUSIVE') {
                return { kind: 'none', reason: 'within-band' };
            }
            return { kind: 'none', reason: 'no-reasoning-field' };
        }
        if (usageAssessment.class === 'INCONCLUSIVE') {
            return usageAssessment.reason === 'insufficient-baseline' || usageAssessment.reason === 'baseline-below-floor'
                ? { kind: 'none', reason: 'insufficient-baseline' }
                : { kind: 'none', reason: 'within-band' };
        }
        if (usageAssessment.class === 'UNAVAILABLE')
            return { kind: 'none', reason: 'no-reasoning-field' };
        return { kind: 'none', reason: 'within-band' };
    }
    /** 从四维键还原分组对象（用于拼六维键；字段只作占位）。 */
    #groupKeyOfState(groupKey) {
        const parts = groupKey.split(GROUP_KEY_SEPARATOR);
        return {
            routeKey: parts[0] ?? '',
            thinking: parts[1] ?? '',
            contextBucket: parts[2] ?? '',
            phase: parts[3] ?? '',
        };
    }
}
