/**
 * `dsh-model-quality-guard` 插件入口。
 *
 * Step 1：L0 用量入口 + 脱敏 telemetry。
 * Step 2：Coding 工具轨迹 + 循环检测。
 * Step 3：按 routeKey 的能力状态机 + 联合预算账本（预留→执行→结算）。
 * Step 4：仅 DEGRADED 生效的高危门禁 + 一次性授权。
 * Step 5/6：合成探针、真实通道、轮次调度（`/mqg check`）。
 * Step 7：DEGRADED 后的本地渠道审计建议。
 *
 * 职责很窄：
 *   1. 监听 `session/event`，用纯计算的 Observer / Trajectory 采集用量与工具轨迹；
 *   2. 记录进有界队列，由 drain 循环批量追加到 JSONL（热路径绝不 await 磁盘）；
 *   3. 维护状态机与预算账本，并暴露 `/mqg status`、`/mqg check`、`/mqg unlock`
 *      与只读工具 `mqg_status`。
 */
import { resolveStoreDir, errorClassOf, Store } from "./state.js";
import { runRetention as runRetentionFiles, } from "./retention.js";
import { BoundedRecordQueue, MAX_QUEUE_RECORDS, Observer, protocolForProvider, proxySignalFromStream, REASONING_MEASUREMENT_VERSION, } from "./observe.js";
import { Pseudonymizer, setHashKey } from "./redact.js";
import { Trajectory, emptyTrajectorySummary } from "./trajectory.js";
import { StateMachine, MQG_STATES } from "./statemachine.js";
import { BudgetLedger, DEFAULT_BUDGET_LIMITS } from "./ledger.js";
import { ModelSignalDetector } from "./modelsignal.js";
import { CHANNEL_AUDIT_LINK, buildChannelAuditSuggestion, renderChannelAuditLines, } from "./channel-audit.js";
import { createLlmProbeTransport } from "./transport.js";
import { checkLevel, LEVEL_PLAN } from "./scheduler.js";
import { buildRound, runRound } from "./probe.js";
import { renderPricingLines, resolveOfficialPriceUsd } from "./pricing.js";
import { GATE_COVERAGE, GateLedger, createGateActivation, createGateGuard, createGatePreExecuteHandler, riskCategoryLabel, } from "./gate.js";
/** 单路由能力状态推导（只报"字段可用性"，不暴露请求 ID 或正文）。 */
export function capabilityRowsOf(routes, proxyEnabled) {
    return routes.map((route) => {
        const stats = route.reasoning;
        const usage = stats.usage > 0 ? 'available' : route.attempts > 0 ? 'missing' : 'not-observed';
        const proxy = !proxyEnabled
            ? 'disabled'
            : stats.proxy > 0
                ? 'available'
                : route.attempts > 0
                    ? 'missing'
                    : 'not-observed';
        const providerRequestId = route.capability.providerRequestIdObservations > 0 ? 'available' : 'not-observed';
        return {
            routeKey: route.routeKey,
            provider: route.provider,
            model: route.model,
            usage,
            proxy,
            providerRequestId,
            reasoning: { ...stats },
        };
    });
}
/** 把逐路由状态聚合成一行摘要（available > missing > not-observed > disabled）。 */
export function capabilitySummary(rows, field) {
    if (rows.length === 0)
        return 'not-observed';
    const states = rows.map((row) => row[field]);
    if (states.includes('available'))
        return 'available';
    if (states.includes('missing'))
        return 'missing';
    if (states.every((state) => state === 'disabled'))
        return 'disabled';
    return 'not-observed';
}
/** 插件名（Cordis 用它做注册标识）。 */
export const name = 'dsh-model-quality-guard';
/** 只注入命令与工具服务；其余服务一律用 `ctx.get()` 可选探测，不硬依赖。 */
export const inject = ['commands', 'tools'];
/** 打包版本（status 展示用）。 */
const VERSION = '0.3.2';
/** drain 每批处理的记录条数，批间 `setTimeout(0)` 让出事件循环。 */
const DRAIN_BATCH = 128;
/** 规格 §四-5 的默认值。 */
export const DEFAULT_CONFIG = {
    maxRoutineRequestsPerDay: 12,
    maxProbeInputTokens: 1500,
    maxProbeOutputTokens: 512,
    maxOfficialCostPerDayUSD: 0.05,
    maxOfficialCostPerMonthUSD: 1.0,
    maxGoAuditAllowancePercent: 1,
    minRemainingGoAllowancePercent: 20,
    allowExtraUsage: false,
    allowPaidFallback: false,
    enabled: true,
    storeDir: '',
    activeAuditEnabled: false,
    unlockOperatorVerified: false,
    debugForceDegradedProviders: [],
    // 探针两侧路由**故意留空**：具体 provider / model 属于部署环境，不写进代码默认值。
    // 未配置时 `/mqg check` 会明确返回 `ROUTE_NOT_CONFIGURED`，而不是静默用某个环境的取值。
    goProvider: '',
    goModel: '',
    goReasoningEffort: 'high',
    officialProvider: '',
    officialModel: '',
    officialReasoningEffort: 'high',
    // Go 额度占用只能由用户声明（本机无额度接口）；0 表示未知 → 真实审计被拒绝。
    goRoundAllowancePercent: 0,
    goRemainingPercent: 100,
    // 官方单价 0 = 用内置价目表自动换算（见 pricing.ts），用户无需手填。
    officialInputUSDPerMTok: 0,
    officialOutputUSDPerMTok: 0,
    cnyPerUsd: 7.2,
    officialPriceWindow: 'peak',
    // V0.3：Proxy 双轨采集默认关闭；开启只做有界 UTF-8 字节计数，绝不保留正文。
    reasoningProxyEnabled: false,
    // V0.3.2：定时裁剪，保证长期运行的数据文件与账本内存快照有界。
    retentionDays: 30,
    retentionIntervalMinutes: 60,
    telemetryMaxBytes: 8 * 1024 * 1024,
    auditMaxBytes: 8 * 1024 * 1024,
};
/** 普通对象判定（配置来自 Cordis，形状不可信）。 */
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** 整数读取 + 范围钳制；非法值回落默认。 */
function readInt(value, min, max, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.min(max, Math.max(min, Math.trunc(value)));
}
/** 浮点读取 + 范围钳制；非法值回落默认。 */
function readFloat(value, min, max, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.min(max, Math.max(min, value));
}
/** 布尔读取；非布尔回落默认。 */
function readBool(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}
/** 字符串读取；非字符串回落默认（不 trim，保留用户原样）。 */
function readString(value, fallback) {
    return typeof value === 'string' ? value : fallback;
}
/** 字符串数组读取：只保留非空字符串，最多 16 项（配置来自外部，必须有界）。 */
function readStringList(value, fallback) {
    if (!Array.isArray(value))
        return [...fallback];
    const result = [];
    for (const item of value) {
        if (typeof item !== 'string')
            continue;
        const trimmed = item.trim();
        if (trimmed.length === 0)
            continue;
        if (!result.includes(trimmed))
            result.push(trimmed);
        if (result.length >= 16)
            break;
    }
    return result;
}
/**
 * 手动解析配置（不依赖 schemastery，规格要求）。
 * 全部字段都会保存：Step 1 用 enabled / storeDir / activeAuditEnabled，
 * Step 3 用九个预算上限，Step 4–6 会用其余字段。
 */
export function resolveConfig(raw) {
    const source = isRecord(raw) ? raw : {};
    const d = DEFAULT_CONFIG;
    return {
        maxRoutineRequestsPerDay: readInt(source.maxRoutineRequestsPerDay, 0, 1000, d.maxRoutineRequestsPerDay),
        maxProbeInputTokens: readInt(source.maxProbeInputTokens, 64, 200_000, d.maxProbeInputTokens),
        maxProbeOutputTokens: readInt(source.maxProbeOutputTokens, 16, 64_000, d.maxProbeOutputTokens),
        maxOfficialCostPerDayUSD: readFloat(source.maxOfficialCostPerDayUSD, 0, 1000, d.maxOfficialCostPerDayUSD),
        maxOfficialCostPerMonthUSD: readFloat(source.maxOfficialCostPerMonthUSD, 0, 10_000, d.maxOfficialCostPerMonthUSD),
        maxGoAuditAllowancePercent: readFloat(source.maxGoAuditAllowancePercent, 0, 100, d.maxGoAuditAllowancePercent),
        minRemainingGoAllowancePercent: readFloat(source.minRemainingGoAllowancePercent, 0, 100, d.minRemainingGoAllowancePercent),
        allowExtraUsage: readBool(source.allowExtraUsage, d.allowExtraUsage),
        allowPaidFallback: readBool(source.allowPaidFallback, d.allowPaidFallback),
        enabled: readBool(source.enabled, d.enabled),
        storeDir: readString(source.storeDir, d.storeDir),
        activeAuditEnabled: readBool(source.activeAuditEnabled, d.activeAuditEnabled),
        unlockOperatorVerified: readBool(source.unlockOperatorVerified, d.unlockOperatorVerified),
        debugForceDegradedProviders: readStringList(source.debugForceDegradedProviders, d.debugForceDegradedProviders),
        goProvider: readString(source.goProvider, d.goProvider),
        goModel: readString(source.goModel, d.goModel),
        goReasoningEffort: readString(source.goReasoningEffort, d.goReasoningEffort),
        officialProvider: readString(source.officialProvider, d.officialProvider),
        officialModel: readString(source.officialModel, d.officialModel),
        officialReasoningEffort: readString(source.officialReasoningEffort, d.officialReasoningEffort),
        goRoundAllowancePercent: readFloat(source.goRoundAllowancePercent, 0, 100, d.goRoundAllowancePercent),
        goRemainingPercent: readFloat(source.goRemainingPercent, 0, 100, d.goRemainingPercent),
        officialInputUSDPerMTok: readFloat(source.officialInputUSDPerMTok, 0, 1000, d.officialInputUSDPerMTok),
        officialOutputUSDPerMTok: readFloat(source.officialOutputUSDPerMTok, 0, 1000, d.officialOutputUSDPerMTok),
        cnyPerUsd: readFloat(source.cnyPerUsd, 1, 30, d.cnyPerUsd),
        officialPriceWindow: source.officialPriceWindow === 'off-peak' ? 'off-peak' : d.officialPriceWindow,
        reasoningProxyEnabled: readBool(source.reasoningProxyEnabled, d.reasoningProxyEnabled),
        retentionDays: readInt(source.retentionDays, 1, 3650, d.retentionDays),
        retentionIntervalMinutes: readInt(source.retentionIntervalMinutes, 1, 10_080, d.retentionIntervalMinutes),
        telemetryMaxBytes: readInt(source.telemetryMaxBytes, 64 * 1024, 1024 * 1024 * 1024, d.telemetryMaxBytes),
        auditMaxBytes: readInt(source.auditMaxBytes, 64 * 1024, 1024 * 1024 * 1024, d.auditMaxBytes),
    };
}
/**
 * 启动缓冲的隐私净化（V0.3）。
 *
 * 缓冲里保存的是"稍后要重放给观察器"的完整事件，而 `assistant/message` 的
 * `data.stream`（`reasoning-chunks.texts`、`block-end.block.text`）与
 * `data.message.content`（reasoning 块）都可能带**完整思考正文**。因此：
 *
 * 1. 进入缓冲**之前**就把这些正文替换为空串（结构、计数、finish 等元数据全部保留）；
 * 2. 若 Proxy 已开启，在剥离前同步算出"字节数 + 是否完整"，重放时直接把结果交给
 *    观察器 —— 既不需要、也不允许在缓冲里保留正文。
 *
 * 只做浅拷贝与必要数组重建，绝不修改宿主传入的原事件对象。
 */
export function sanitizeSessionEventForBuffer(event, options) {
    const envelope = isRecord(event) ? event : undefined;
    if (envelope === undefined)
        return { event };
    const data = isRecord(envelope.data) ? envelope.data : undefined;
    if (data === undefined)
        return { event };
    // 1) 先按需要算 Proxy 测量（此时正文还在）。
    const reasoningSignal = options.reasoningProxyEnabled ? proxySignalFromStream(data.stream) : undefined;
    // 2) 剥离思考正文（保留结构）。
    const nextData = { ...data };
    let changed = false;
    if (Array.isArray(data.stream)) {
        const stream = data.stream.map((entry) => sanitizeStreamRecord(entry));
        nextData.stream = stream;
        changed = true;
    }
    const message = isRecord(data.message) ? data.message : undefined;
    if (message !== undefined && Array.isArray(message.content)) {
        nextData.message = {
            ...message,
            content: message.content.map((block) => sanitizeContentBlock(block)),
        };
        changed = true;
    }
    if (!changed) {
        return reasoningSignal === undefined ? { event } : { event, reasoningSignal };
    }
    const sanitized = { ...envelope, data: nextData };
    return reasoningSignal === undefined ? { event: sanitized } : { event: sanitized, reasoningSignal };
}
/** 净化一条 stream 元素：只清思考正文，其余结构原样保留。 */
function sanitizeStreamRecord(entry) {
    const record = isRecord(entry) ? entry : undefined;
    if (record === undefined)
        return entry;
    if (record.type === 'reasoning-chunks' && Array.isArray(record.texts)) {
        return { ...record, texts: [] };
    }
    if (record.type !== 'chunk')
        return entry;
    const chunk = isRecord(record.chunk) ? record.chunk : undefined;
    if (chunk === undefined)
        return entry;
    if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        return { ...record, chunk: { ...chunk, text: '' } };
    }
    if (chunk.type !== 'block-end')
        return entry;
    const block = isRecord(chunk.block) ? chunk.block : undefined;
    if (block === undefined || block.type !== 'reasoning')
        return entry;
    return { ...record, chunk: { ...chunk, block: { ...block, text: '' } } };
}
/** 净化一个消息内容块：只清 reasoning 正文。 */
function sanitizeContentBlock(block) {
    const record = isRecord(block) ? block : undefined;
    if (record === undefined)
        return block;
    if (record.type !== 'reasoning' || typeof record.text !== 'string')
        return block;
    return { ...record, text: '' };
}
/** 从 `session/event` 的第一个参数里取会话 id（只读 `id`，不碰其他字段）。 */
function readSessionId(session) {
    if (typeof session === 'string' && session.length > 0)
        return session;
    if (isRecord(session)) {
        const id = session.id;
        if (typeof id === 'string' && id.length > 0)
            return id;
    }
    return 'unknown';
}
/** 把毫秒时间戳渲染成 UTC ISO 字符串（status 展示用，不参与判定）。 */
function isoTime(t) {
    return new Date(t).toISOString();
}
/**
 * 从插件配置映射到预算账本上限。
 *
 * 账本的 `l3MaxAttempts` 在配置里没有对应项（规格固定为 24），因此直接用默认值；
 * 其余九项一一对应。这样配置改了预算上限，账本判定会立刻跟着变。
 */
/** 从插件配置派生保留策略。 */
function retentionPolicyOf(config) {
    return {
        retentionDays: config.retentionDays,
        telemetryMaxBytes: config.telemetryMaxBytes,
        auditMaxBytes: config.auditMaxBytes,
    };
}
function budgetLimitsOf(config) {
    return {
        maxRoutineRequestsPerDay: config.maxRoutineRequestsPerDay,
        maxProbeInputTokens: config.maxProbeInputTokens,
        maxProbeOutputTokens: config.maxProbeOutputTokens,
        maxOfficialCostPerDayUSD: config.maxOfficialCostPerDayUSD,
        maxOfficialCostPerMonthUSD: config.maxOfficialCostPerMonthUSD,
        maxGoAuditAllowancePercent: config.maxGoAuditAllowancePercent,
        minRemainingGoAllowancePercent: config.minRemainingGoAllowancePercent,
        allowExtraUsage: config.allowExtraUsage,
        allowPaidFallback: config.allowPaidFallback,
        l3MaxAttempts: DEFAULT_BUDGET_LIMITS.l3MaxAttempts,
    };
}
/**
 * 插件运行时（闭包外提成类，方便 status / 工具在任意时刻读取同一份内存状态）。
 *
 * 内存里的一次性授权、探针状态等**不持久化**（Step 4 的约定：授权只活在本次
 * 运行实例内，重启或插件重载立即作废）。
 */
export class QualityGuard {
    #config;
    #storeDir;
    #queue = new BoundedRecordQueue(MAX_QUEUE_RECORDS);
    /** open 前的事件缓冲，上限与记录队列一致。 */
    #buffer = [];
    #bufferDropped = 0;
    #store;
    #observer;
    #trajectory;
    /** Step 3：按 routeKey 的能力状态机（持久化在 state.jsonl）。 */
    #stateMachine;
    /** Step 3：联合预算账本（持久化在 audit.jsonl）。 */
    #budget;
    /**
     * L0 模型信号检测器（规格 §二-4 / V0.3）。
     *
     * 纯内存、有界、不发请求。**配置非法时禁用检测器**并在 status 里如实报告
     * `INVALID_CONFIG`，绝不带着非法阈值静默运行（V0.3 启动期拒绝非法配置）。
     */
    #modelSignal;
    /** 检测器启动失败的错误类（配置非法等）。 */
    #modelSignalErrorClass;
    /**
     * Step 4：一次性授权账本（**纯内存，绝不持久化**）。
     *
     * 重启或 HMR 后所有授权自然作废，这正是规格要求的"发放的运行实例内有效"。
     * 在 `attach()` 里按配置构造（字段初始化时读不到 config）。
     */
    #gate;
    /** Cordis ctx（门禁需要按调用动态读 `workingDirectory` 服务）。 */
    #ctx;
    /** 当前调用的工作区根（门禁按 `pre-execute` 逐次刷新，供同步 guard 复用）。 */
    #workspaceRoot;
    #guardRegistered = false;
    #qualityErrorClass;
    #drainScheduled = false;
    #disposed = false;
    #storeErrorClass;
    #observeErrorClass;
    #writeFailures = 0;
    /**
     * 正在写盘但尚未完成的记录数。
     *
     * 为什么需要：`queue.drain()` 会先把记录**移出**队列再 await 写入，所以
     * `pending` 会在写盘完成前就变成 0。只看 `pending` 会误判"已经落盘完毕"，
     * 于是 status 可能显示 `telemetry.jsonl=0` 而实际写入还在路上。
     */
    #inFlight = 0;
    /** 定时保留维护。 */
    #retentionTimer;
    #retentionRunning = false;
    #retentionErrorClass;
    #lastRetention;
    constructor(config) {
        this.#config = config;
        this.#storeDir = resolveStoreDir(config.storeDir);
        try {
            this.#modelSignal = new ModelSignalDetector();
        }
        catch (error) {
            // 启动期拒绝非法阈值：宁可没有 L0 信号，也不能带着非法配置假装在检测。
            this.#modelSignal = undefined;
            this.#modelSignalErrorClass = errorClassOf(error);
        }
    }
    /** 当前生效配置（只读快照）。 */
    get config() {
        return this.#config;
    }
    /** store 目录（解析后的绝对路径）。 */
    get storeDir() {
        return this.#storeDir;
    }
    /** 挂载到 Cordis ctx：创建 store、监听事件、注册命令与工具、注册卸载 flush。 */
    attach(ctx) {
        this.#ctx = ctx;
        // 授权账本按配置构造：默认 operatorVerified=false（本机身份不可验证）。
        this.#gate = new GateLedger({ operatorVerified: this.#config.unlockOperatorVerified });
        ctx.commands.register({
            name: 'mqg',
            description: 'DSH Model Quality Guard：查看路由状态、手动检测、授权一次高危操作',
            input: { hint: 'status | check [1|2|3] | unlock <id>' },
            handler: (invocation) => this.handleCommand(invocation),
        });
        ctx.tools.register({
            name: 'mqg_status',
            description: '只读：返回 Model Quality Guard 当前路由/用量一致性摘要（JSON）。不触发调度、联网、授权或任何状态变更。',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            // 真实契约要求 `output`（schema + render）与 `execute`；见 types.ts 的 ToolDefinition 注释。
            output: {
                schema: { type: 'object' },
                render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
            },
            execute: async () => this.statusValue(),
        });
        if (!this.#config.enabled)
            return;
        // 文档约定 enabled:false 时“不采集、不注册门禁监听”；status 命令/工具仍可用。
        ctx.on('session/event', (session, event) => {
            this.onSessionEvent(session, event);
        });
        this.#attachGate(ctx);
        this.#store = new Store(this.#storeDir);
        // 失败不影响插件装载：open() 内部记 errorClass，status 报 storeReady:false。
        void this.#openStore();
        // 卸载/重载：尽力冲刷队列。Cordis 的 disposer 是同步的，这里不阻塞它。
        ctx.effect(() => () => {
            this.dispose();
        });
    }
    /**
     * 挂载高风险门禁（Step 4）。
     *
     * 两层结构，与规格和本机契约严格对应：
     *   1. `tools/pre-execute`（异步点）：分类 + 记录拒绝项 + 生产用户可读 ID；
     *      已有匹配授权时放行但**不消费**授权。
     *   2. `ctx.tools.guard()`（同步、单调、不可撤销）：最终否决 + **原子消费**一次性授权。
     *      只有这里消费，避免客户端 abort 或下游拒绝把授权白白烧掉。
     *
     * 门禁只在**存在降级路由**时介入（`activation()` 每次调用实时求值，不缓存集合），
     * 未降级时对低危/高危调用都返回 allow，交给 DSH 原策略。
     */
    #attachGate(ctx) {
        const deps = {
            ledger: this.#gateLedger(),
            activation: () => createGateActivation(this.#degradedRouteKeys()),
            digest: (kind, raw) => this.#digest(kind, raw),
            workspaceRoot: () => this.#workspaceRoot,
            cwd: () => this.#workspaceRoot,
            // 必须与观察器算出**同一个** routeKey，否则降级集合永远匹配不上。
            routeKeyOf: (provider, model, reasoningEffort) => this.#routeKeyOf(provider, model, reasoningEffort),
        };
        const preExecute = createGatePreExecuteHandler(deps);
        ctx.on('tools/pre-execute', async (exec, next) => {
            // 正常（无 DEGRADED 路由）时完全不介入：跳过工作区解析、分类与所有 HMAC。
            if (this.#degradedRouteKeys().length === 0)
                return await next();
            let decision;
            try {
                // 先按本次调用刷新工作区根（同步取，供分类器与同步 guard 共用）。
                this.#workspaceRoot = this.#resolveWorkspaceRoot(exec);
                decision = await preExecute(exec);
            }
            catch (error) {
                // 门禁自身故障必须 fail-closed：抛给宿主，绝不把自身错误当成放行。
                this.#observeErrorClass = errorClassOf(error);
                throw error;
            }
            // 只表达"本插件是否拒绝"；其余一律交回瀑布链，绝不改写 DSH 自身决策。
            if (decision.kind === 'deny')
                return decision;
            // next() 在 try 之外：下游异常原样传播，不能被这里捕获后再次调用。
            return await next();
        });
        if (typeof ctx.tools.guard === 'function') {
            const guard = createGateGuard(deps);
            ctx.tools.guard((exec) => {
                if (this.#degradedRouteKeys().length === 0)
                    return undefined;
                return guard(exec);
            });
            this.#guardRegistered = true;
        }
    }
    /**
     * 与观察器完全一致的 routeKey 计算。
     *
     * 观察器（`observe.ts#resolveRoute`）的输入是
     * `[provider, endpointId=provider, model|'unknown', reasoningEffort|'default', protocol]`。
     * 门禁必须复刻这套输入，否则同名路由会算出不同的键，降级集合永远匹配不上。
     */
    #routeKeyOf(provider, model, reasoningEffort) {
        const store = this.#store;
        if (store?.hashKey === undefined)
            return `nokey:${provider}:${model}`;
        return new Pseudonymizer(store.hashKey).route(provider, provider, model.length > 0 ? model : 'unknown', reasoningEffort !== undefined && reasoningEffort.length > 0 ? reasoningEffort : 'default', protocolForProvider(provider));
    }
    /**
     * 门禁账本访问器。
     *
     * 账本在 `attach()` 里才按配置构造，但 `statusText` / `statusValue` / `/mqg unlock`
     * 可能在 `attach()` 之前被调用（例如工具在装载瞬间被查询）。这里按需惰性构造，
     * 保证任何入口都不会因为 `undefined` 抛错。
     */
    #gateLedger() {
        this.#gate ??= new GateLedger({ operatorVerified: this.#config.unlockOperatorVerified });
        return this.#gate;
    }
    /** 参数/目标的 HMAC 摘要（门禁与轨迹共用同一套密钥与 kind 语义）。 */
    #digest(kind, raw) {
        const store = this.#store;
        if (store?.hashKey === undefined) {
            // 没有密钥时绝不退化成明文：用长度+设备无关的稳定空串占位，并让分类器
            // 因此无法匹配到任何授权（fail-closed）。
            return `nokey:${kind}:${String(raw.length)}`;
        }
        return new Pseudonymizer(store.hashKey).pseudonym(kind, raw);
    }
    /** 当前处于 DEGRADED 的 routeKey 集合（门禁激活的唯一依据）。 */
    #degradedRouteKeys() {
        const machine = this.#stateMachine;
        const forced = this.#config.debugForceDegradedProviders;
        const keys = [];
        if (machine !== undefined) {
            for (const snapshot of machine.routes()) {
                if (machine.gateActive(snapshot.routeKey))
                    keys.push(snapshot.routeKey);
            }
        }
        // 验收开关：把指定 provider 的已观测路由也算作降级（只会更严格）。
        if (forced.length > 0) {
            for (const entry of this.#observer?.routes() ?? []) {
                if (forced.includes(entry.provider) && !keys.includes(entry.routeKey))
                    keys.push(entry.routeKey);
            }
        }
        return keys;
    }
    /**
     * 按本次工具调用同步解析工作区根。
     *
     * 优先用宿主的 `workingDirectory` 服务（`get(session)` 是同步方法），
     * 退化到 `process.cwd()`。拿不到时返回 `undefined`，门禁会把文件写判为高危。
     */
    #resolveWorkspaceRoot(exec) {
        const request = isRecord(exec) ? exec : undefined;
        const agent = isRecord(request?.agent) ? request.agent : undefined;
        const session = agent?.session;
        const service = this.#ctx?.get('workingDirectory');
        if (isRecord(service) && typeof service.get === 'function' && session !== undefined) {
            try {
                const value = service.get(session);
                if (typeof value === 'string' && value.length > 0)
                    return value;
            }
            catch {
                // 服务拒绝时走下面的退化路径。
            }
        }
        return typeof process.cwd === 'function' ? process.cwd() : undefined;
    }
    /** 打开 store 并启动 observer / trajectory / 状态机 / 账本；打开前的事件先有界缓冲。 */
    async #openStore() {
        const store = this.#store;
        if (store === undefined)
            return;
        await store.open();
        if (!store.ready || store.hashKey === undefined) {
            this.#storeErrorClass = store.errorClass ?? 'STORE_NOT_READY';
            return;
        }
        setHashKey(store.hashKey);
        const pseudonymizer = new Pseudonymizer(store.hashKey);
        /** 记录路由：tool / usage 记录进 telemetry，信号 / 规则可用性进 audit。 */
        const emitRecord = (record) => {
            if (record.kind === 'usage' || record.kind === 'tool')
                this.#queue.push({ target: 'telemetry', record });
            else
                this.#queue.push({ target: 'audit', record });
        };
        // Step 3：状态机与预算账本先加载；此期间 #observer/#trajectory 仍为空，
        // 新事件继续进入 #buffer，避免 onSample 在状态机缺失时不可逆地跳过状态转换。
        // 必须复用 Store 里**已存在**的 JsonlFile 实例，否则会绕过同进程串行链。
        const stateMachine = new StateMachine(store.state);
        const budget = new BudgetLedger(store.audit, budgetLimitsOf(this.#config));
        try {
            // Store.open() 已逐个完成 open（修复/扫描/权限）；这里复用结果，不重复全量 open。
            const stateLoad = await stateMachine.load({ fileAlreadyOpened: true });
            const ledgerLoad = await budget.load({ fileAlreadyOpened: true });
            // 中间损坏 → 状态/预算标为不可用；不得按空白状态继续（规格要求）。
            if (stateLoad.corruptAt !== undefined)
                this.#qualityErrorClass = `STATE_CORRUPT@${String(stateLoad.corruptAt)}`;
            if (ledgerLoad.corruptAt !== undefined)
                this.#qualityErrorClass = `LEDGER_CORRUPT@${String(ledgerLoad.corruptAt)}`;
        }
        catch (error) {
            this.#qualityErrorClass = errorClassOf(error);
        }
        // 先挂 budget 供维护在 audit 压缩后 reload；stateMachine 延后到裁剪/TTL 完成、
        // 与 Observer 创建同一同步块发布，避免 status 误报 qualityReady 后事件落入缓冲。
        this.#budget = budget;
        // 启动时立即裁剪一次历史（旧版本可能已积累大量记录）；之后由定时器周期性执行。
        await this.runRetention(Date.now());
        // 30 天基线 / 48 小时待办过期此前只有实现、从未接线；启动加载完成后应用一次。
        if (!stateMachine.corrupt) {
            const now = Date.now();
            stateMachine.expireBaselines(now);
            stateMachine.expirePendingL2(now);
        }
        // 状态机/账本都就绪后才切到在线处理；这两步之间不能有 await。
        this.#stateMachine = stateMachine;
        this.#budget = budget;
        this.#observer = new Observer({
            pseudonymizer,
            emit: emitRecord,
            reasoningProxyEnabled: this.#config.reasoningProxyEnabled,
            onSample: (sample) => {
                this.#onModelSignalSample(sample);
            },
        });
        this.#trajectory = new Trajectory({ pseudonymizer, emit: emitRecord });
        const buffered = this.#buffer;
        this.#buffer = [];
        for (const item of buffered) {
            // 与 Step 1 一致：open 前缓冲的事件按**原序**同时重放给两个纯计算器。
            // V0.3：缓冲里的思考正文已在入缓冲前剥离；Proxy 测量用净化前算好的结果。
            const hint = item.reasoningSignal === undefined ? undefined : { reasoningSignal: item.reasoningSignal };
            this.#observer.handle(item.sessionId, item.event, hint);
            this.#trajectory.handle(item.sessionId, item.event);
        }
        if (this.#queue.size > 0) {
            // dispose 可能在 open/load 期间发生；此时 scheduleDrain 会拒绝启动，
            // 必须直接冲刷启动缓冲重放产生的记录，否则它们会永久留在内存。
            if (this.#disposed)
                void this.runDrain();
            else
                this.scheduleDrain();
        }
        if (!this.#disposed)
            this.#startRetentionTimer();
    }
    /**
     * 执行一次有界保留维护（启动时与定时器共用；公开给测试/运维显式触发）。
     * 执行中再次调用会返回 undefined（不堆积并发维护）。
     */
    async runRetention(now = Date.now()) {
        const store = this.#store;
        if (this.#retentionRunning || store === undefined || !store.ready)
            return undefined;
        this.#retentionRunning = true;
        try {
            const report = await runRetentionFiles(this.#storeDir, retentionPolicyOf(this.#config), now);
            this.#lastRetention = report;
            const failures = [
                report.files.telemetry.skipped,
                report.files.audit.skipped,
                report.files.state.skipped,
            ].filter((value) => typeof value === 'string' && value.startsWith('ERROR:'));
            this.#retentionErrorClass = failures.length > 0 ? failures.join(',') : undefined;
            const counts = {};
            if (report.files.telemetry.skipped === undefined)
                counts.telemetry = report.files.telemetry.after;
            if (report.files.audit.skipped === undefined)
                counts.audit = report.files.audit.after;
            if (report.files.state.skipped === undefined)
                counts.state = report.files.state.after;
            store.syncRetainedCounts(counts);
            if (report.files.audit.changed && report.files.audit.skipped === undefined) {
                const budget = this.#budget;
                if (budget !== undefined) {
                    try {
                        const reloaded = await budget.reload();
                        if (reloaded.corruptAt !== undefined) {
                            this.#qualityErrorClass = `LEDGER_CORRUPT@${String(reloaded.corruptAt)}`;
                        }
                    }
                    catch (error) {
                        this.#retentionErrorClass = errorClassOf(error);
                    }
                }
            }
            return report;
        }
        catch (error) {
            this.#retentionErrorClass = errorClassOf(error);
            return undefined;
        }
        finally {
            this.#retentionRunning = false;
        }
    }
    /** 启动周期维护定时器；卸载时清除。 */
    #startRetentionTimer() {
        if (this.#disposed || this.#retentionTimer !== undefined)
            return;
        const minutes = Math.min(10_080, Math.max(1, Math.trunc(this.#config.retentionIntervalMinutes)));
        const timer = setInterval(() => {
            void this.runRetention();
        }, minutes * 60_000);
        if (typeof timer.unref === 'function')
            timer.unref();
        this.#retentionTimer = timer;
    }
    /**
     * `session/event` 监听器：**同步**入口，绝不 await 磁盘。
     * 任何异常都在这里吞掉并记错误类，不允许污染宿主事件链。
     *
     * Observer（用量）与 Trajectory（工具轨迹）**并列**，两者都是同步纯计算。
     */
    onSessionEvent(session, event) {
        if (!this.#config.enabled || this.#disposed)
            return;
        if (!isRecord(event) || typeof event.type !== 'string')
            return;
        const envelope = event;
        try {
            const sessionId = readSessionId(session);
            if (this.#observer !== undefined && this.#trajectory !== undefined) {
                this.#observer.handle(sessionId, envelope);
                this.#trajectory.handle(sessionId, envelope);
                if (this.#queue.size > 0)
                    this.scheduleDrain();
                return;
            }
            this.#bufferEvent(sessionId, envelope);
        }
        catch (error) {
            this.#observeErrorClass = errorClassOf(error);
        }
    }
    /** open 前缓存事件（有界，溢出丢最旧）。思考正文在**进入缓冲前**已剥离。 */
    #bufferEvent(sessionId, event) {
        const sanitized = sanitizeSessionEventForBuffer(event, {
            reasoningProxyEnabled: this.#config.reasoningProxyEnabled,
        });
        this.#buffer.push(sanitized.reasoningSignal === undefined
            ? { sessionId, event: sanitized.event }
            : { sessionId, event: sanitized.event, reasoningSignal: sanitized.reasoningSignal });
        while (this.#buffer.length > MAX_QUEUE_RECORDS) {
            this.#buffer.shift();
            this.#bufferDropped += 1;
        }
    }
    /** 微任务触发 drain（监听器只做这一件事，成本恒定）。 */
    scheduleDrain() {
        if (this.#drainScheduled || this.#disposed)
            return;
        this.#drainScheduled = true;
        queueMicrotask(() => {
            void this.runDrain();
        });
    }
    /** 批量落盘；批间 `setTimeout(0)` 节流，写失败只记错误类不抛出。 */
    async runDrain() {
        const store = this.#store;
        try {
            if (store === undefined)
                return;
            for (;;) {
                const batch = this.#queue.drain(DRAIN_BATCH);
                if (batch.length === 0)
                    break;
                const telemetry = [];
                const audit = [];
                for (const item of batch) {
                    if (item.target === 'telemetry')
                        telemetry.push(item.record);
                    else
                        audit.push(item.record);
                }
                this.#inFlight += batch.length;
                try {
                    // 每批每文件只取一次跨进程锁、只做一次 appendFile；旧的逐条路径会在
                    // 128 条记录上创建/删除 128 次锁文件并打开/关闭 128 次日志文件。
                    if (telemetry.length > 0) {
                        try {
                            await store.appendTelemetryMany(telemetry);
                        }
                        catch (error) {
                            this.#writeFailures += telemetry.length;
                            this.#storeErrorClass = errorClassOf(error);
                        }
                    }
                    if (audit.length > 0) {
                        try {
                            await store.appendAuditMany(audit);
                        }
                        catch (error) {
                            this.#writeFailures += audit.length;
                            this.#storeErrorClass = errorClassOf(error);
                        }
                    }
                }
                finally {
                    // 无论某一组成功或失败，整批都已从队列取走；统一释放 inFlight 计数。
                    this.#inFlight -= batch.length;
                }
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
        }
        finally {
            this.#drainScheduled = false;
            if (this.#queue.size > 0 && !this.#disposed)
                this.scheduleDrain();
        }
    }
    /** 卸载：尽力冲刷剩余队列；不抛错。 */
    dispose() {
        this.#disposed = true;
        if (this.#retentionTimer !== undefined) {
            clearInterval(this.#retentionTimer);
            this.#retentionTimer = undefined;
        }
        if (this.#queue.size > 0 && this.#store !== undefined) {
            void this.runDrain();
        }
    }
    /** `/mqg` 命令实现：status / unlock 已实现，check 属 Step 6。 */
    handleCommand(invocation) {
        try {
            const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : '';
            const parts = raw.length === 0 ? [] : raw.split(/\s+/u);
            const sub = parts[0] ?? 'status';
            if (sub === 'status' || sub === '')
                return { kind: 'success', text: this.statusText() };
            if (sub === 'unlock')
                return this.unlock(parts[1]);
            if (sub === 'check')
                return { kind: 'error', text: this.#checkStart(parts.slice(1)) };
            const target = parts.slice(1).join(' ');
            const suffix = target.length > 0 ? `（${sub} ${target}）` : `（${sub}）`;
            return { kind: 'error', text: `未知子命令${suffix}。用法：/mqg status | /mqg check [1|2|3] | /mqg unlock <id>` };
        }
        catch (error) {
            return { kind: 'error', text: `MQG 命令执行失败：${errorClassOf(error)}` };
        }
    }
    /**
     * `/mqg check [1|2|3] [confirm]`。
     *
     * 命令处理器必须**同步**返回（本机命令契约是同步 handler），所以这里只做解析并
     * 立刻返回"已开始/需确认"的文本；真正的网络轮次在后台跑，结果写审计，
     * 由下一次 `/mqg status` 体现。这样一轮 24 次请求不会挂住对话。
     */
    #checkStart(args) {
        const levelArg = args[0];
        if (levelArg !== undefined && !['1', '2', '3'].includes(levelArg)) {
            return `级别只能是 1、2 或 3（收到 "${levelArg}"）。用法：/mqg check [1|2|3] [confirm]`;
        }
        const level = levelArg === '2' ? 2 : levelArg === '3' ? 3 : 1;
        const confirmed = args.slice(1).some((item) => item.toLowerCase() === 'confirm');
        if (level === 3 && !confirmed) {
            const plan = LEVEL_PLAN[3];
            return (`L3 需要显式确认：两侧共 ${String(plan.networkAttempts)} 次真实请求` +
                `（Go ${String(plan.goRequests)} + 官方 ${String(plan.officialRequests)}）。\n` +
                '确认方式：/mqg check 3 confirm\n' +
                '确认只针对这一轮，不授权门禁、也不延长任何一次解锁。');
        }
        void this.#runCheck(level, confirmed);
        return (`已开始 L${String(level)} 检测（后台执行，不阻塞对话）。完成后用 /mqg status 查看。\n` +
            '若预算、单价或 Go 额度任一不可用，本轮会被安全跳过并写明原因。');
    }
    /** 真正执行一轮探针（异步、不抛出、结果写审计）。 */
    async #runCheck(level, confirmed) {
        const machine = this.#stateMachine;
        const budget = this.#budget;
        const llm = this.#ctx?.get('llm');
        if (machine === undefined || budget === undefined || !isRecord(llm) || typeof llm.stream !== 'function') {
            this.#queue.push({
                target: 'audit',
                record: {
                    kind: 'probe-skipped',
                    v: 1,
                    t: Date.now(),
                    level,
                    reason: 'RUNTIME_UNAVAILABLE',
                    detail: machine === undefined || budget === undefined ? 'store 未就绪' : 'llm 服务不可用',
                },
            });
            this.scheduleDrain();
            return;
        }
        // 长时间运行期间也在每次检查入口执行 TTL；过期只改内存并排队写盘，不是只读操作。
        if (!machine.corrupt) {
            const now = Date.now();
            machine.expireBaselines(now);
            machine.expirePendingL2(now);
        }
        const price = this.#officialPrice();
        const go = { provider: this.#config.goProvider, model: this.#config.goModel, reasoningEffort: this.#config.goReasoningEffort };
        const official = {
            provider: this.#config.officialProvider,
            model: this.#config.officialModel,
            reasoningEffort: this.#config.officialReasoningEffort,
        };
        // 路由未配置 → 明确跳过，不发请求、不占用预算。
        // 代码不内置任何具体 provider/model：那属于部署环境，写死会让插件在别人的机器上
        // 悄悄打到错误的路由。
        const missing = [
            go.provider === '' ? 'goProvider' : '',
            go.model === '' ? 'goModel' : '',
            official.provider === '' ? 'officialProvider' : '',
            official.model === '' ? 'officialModel' : '',
        ].filter((item) => item.length > 0);
        if (missing.length > 0) {
            this.#queue.push({
                target: 'audit',
                record: {
                    kind: 'probe-skipped',
                    v: 1,
                    t: Date.now(),
                    level,
                    reason: 'ROUTE_NOT_CONFIGURED',
                    detail: `缺少配置：${missing.join('、')}`,
                },
            });
            this.scheduleDrain();
            return;
        }
        const transport = createLlmProbeTransport({
            llm: llm,
            go,
            official,
        });
        const roundId = `mqg-L${String(level)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const outcome = await checkLevel({
            deps: {
                transport,
                buildRound: (input) => buildRound({ level: input.level, seed: input.seed }),
                runProbeRound: async (input) => (await runRound({
                    level: input.level,
                    round: input.round,
                    transport: input.transport,
                    limits: input.limits,
                })),
                budget,
                state: machine,
                // V0.3：恢复判定从真实调度入口注入——L1 轮次前后是否有"同一路由 / 对应规则 /
                // 可比分组的新鲜 NORMAL 证据"。没有待清除 L0 信号时返回 undefined。
                l0SignalClearedFor: ({ routeKey, now }) => this.#l0SignalCleared(routeKey, now),
                emitAudit: (record) => {
                    this.#queue.push({ target: 'audit', record: record });
                    // 探针审计不在 session 事件热路径上：没有后续事件时队列不会被唤醒，
                    // 因此这里必须主动触发 drain，否则 probe-round 会一直留在内存队列里。
                    this.scheduleDrain();
                },
                config: {
                    go,
                    official,
                    // 单价来源：显式配置 > 内置价目表 > 不可计算（Infinity → 被拒绝）。
                    price: {
                        officialInputUSDPerMTok: price?.input ?? Number.POSITIVE_INFINITY,
                        officialOutputUSDPerMTok: price?.output ?? Number.POSITIVE_INFINITY,
                    },
                    maxProbeInputTokens: this.#config.maxProbeInputTokens,
                    maxProbeOutputTokens: this.#config.maxProbeOutputTokens,
                    goRoundAllowancePercent: this.#config.goRoundAllowancePercent,
                    goRemainingPercent: this.#config.goRemainingPercent,
                    activeAuditEnabled: this.#config.activeAuditEnabled,
                    routeKey: this.#routeKeyOf(go.provider, go.model, go.reasoningEffort),
                },
            },
            level,
            confirmed,
            roundId,
        });
        this.#queue.push({
            target: 'audit',
            record: { kind: 'probe-outcome', v: 1, t: Date.now(), level, roundId, outcome },
        });
        // 同上：本轮结束后可能长时间没有新的 session 事件，必须立即落盘。
        this.scheduleDrain();
    }
    /** 当前生效的官方单价（美元/百万 token）；`undefined` 表示不可计算。 */
    #officialPrice() {
        const resolved = resolveOfficialPriceUsd({
            model: this.#config.officialModel,
            configuredInputUSDPerMTok: this.#config.officialInputUSDPerMTok,
            configuredOutputUSDPerMTok: this.#config.officialOutputUSDPerMTok,
            window: this.#config.officialPriceWindow,
            cnyPerUsd: this.#config.cnyPerUsd,
        });
        return resolved.price;
    }
    /**
     * `/mqg unlock <id>`：为一次拒绝项授予 5 分钟内的**一次**执行机会。
     *
     * 本机 DSH 命令不携带可校验的发起者身份，因此默认拒绝（`OPERATOR_UNVERIFIED`）。
     * 只有用户在配置里显式设 `unlockOperatorVerified: true` 才放行，且 status 会
     * 同时标注 `operator: unverified` 与 `unlock: command-asserted`，
     * 让"这不是经过验证的人工授权"始终可见。
     */
    unlock(id) {
        if (id === undefined || id.length === 0) {
            const pending = this.#gateLedger().pending(Date.now());
            if (pending.length === 0) {
                return { kind: 'error', text: '当前没有待授权的拒绝项。用法：/mqg unlock <id>（ID 见 /mqg status）' };
            }
            const list = pending
                .map((item) => `${item.id} ${item.tool} ${riskCategoryLabel(item.category)}`)
                .join('\n');
            return { kind: 'error', text: `用法：/mqg unlock <id>。当前待授权：\n${list}` };
        }
        const operatorVerified = this.#config.unlockOperatorVerified;
        const result = this.#gateLedger().unlock({ id, now: Date.now(), operatorVerified });
        if (result.ok) {
            const ttl = Math.max(0, Math.round((result.authorization.expiresAt - Date.now()) / 1000));
            return {
                kind: 'success',
                text: `已授权 ${result.authorization.denialId}：同一操作在 ${String(ttl)} 秒内可执行一次。\n` +
                    '参数、目标、路由任一变化都会失效；重启或插件重载立即作废。\n' +
                    '（operator: unverified —— 本机无法证明这条命令来自有权操作该会话的用户）',
            };
        }
        const reasonText = {
            UNKNOWN_ID: '没有这个拒绝 ID（可能已过期或从未生成）。请用 /mqg status 查看待授权列表。',
            EXPIRED_DENIAL: '该拒绝项已超过 24 小时，请重新触发一次被拒绝的操作。',
            UNRESOLVABLE: '该拒绝项的原因是"路由无法解析"，这类拒绝**不允许**授权放行。',
            ALREADY_AUTHORIZED: '该拒绝项已经授权过，正在等待那次执行消费。',
            OPERATOR_UNVERIFIED: '拒绝授权：本机 DSH 命令不携带可校验的发起者身份，无法证明你是该会话的有权操作者。\n' +
                '如需接受这一风险，请在插件配置里显式设置 unlockOperatorVerified: true。',
        };
        return { kind: 'error', text: reasonText[result.reason] ?? `授权失败：${result.reason}` };
    }
    /**
     * 吸收一个 L0 样本并处理可能产生的信号（V0.3）。
     *
     * 与 V1 的关键区别：
     * - **所有状态都持续喂样本**（含 SUSPECT/DEGRADED/RECOVERING）：近期观察窗口必须
     *   持续更新，否则恢复判定永远拿不到"新鲜 NORMAL 证据"。
     * - 处于 SUSPECT/DEGRADED/RECOVERING 时传 `promotionAllowed: false`：样本进窗口、
     *   但**永不晋升为健康基准**；恢复验证通过（HEALTHY/UNKNOWN）后自动解冻。
     * - 有效 MODEL_SIGNAL 才推进状态机，并把"规则 / 可比分组 / 来源 / 版本 / 时刻"
     *   一并记进快照，供恢复判定使用。
     */
    #onModelSignalSample(sample) {
        const detector = this.#modelSignal;
        if (detector === undefined)
            return;
        const machine = this.#stateMachine;
        const state = machine?.route(sample.group.routeKey)?.state ?? 'UNKNOWN';
        const promotionAllowed = state === 'UNKNOWN' || state === 'HEALTHY';
        const verdict = detector.observe(sample, { promotionAllowed });
        if (verdict.kind === 'none')
            return;
        const route = this.#observer?.routes().find((entry) => entry.routeKey === sample.group.routeKey);
        const provider = route?.provider ?? 'unknown';
        const model = route?.model ?? '';
        if (verdict.kind === 'MODEL_SIGNAL') {
            this.#queue.push({
                target: 'audit',
                record: {
                    kind: 'model-signal',
                    v: 1,
                    t: sample.at,
                    routeKey: sample.group.routeKey,
                    provider,
                    model,
                    trigger: verdict.trigger,
                    evidence: verdict.evidence,
                },
            });
            // 有效 MODEL_SIGNAL 是规格里唯一能引起能力怀疑的 L0 事件；V0.3 额外记下
            // 触发规则/分组，供"同一路由 + 对应规则 + 可比分组"的恢复判定使用。
            if (machine !== undefined) {
                machine.recordModelSignal({
                    routeKey: sample.group.routeKey,
                    provider,
                    model,
                    reasoningEffort: sample.group.thinking,
                    now: sample.at,
                    trigger: verdict.trigger,
                    rule: verdict.trigger === 'TRUNCATION' ? 'TRUNCATION' : 'REASONING',
                    groupKey: verdict.evidence.groupKey,
                    ...(verdict.evidence.source === undefined ? {} : { source: verdict.evidence.source }),
                    ...(verdict.evidence.measurementVersion === undefined
                        ? {}
                        : { measurementVersion: verdict.evidence.measurementVersion }),
                });
            }
            return;
        }
        // 截断由显式输出上限造成 → 配置诊断，不动状态。
        this.#queue.push({
            target: 'audit',
            record: {
                kind: 'config-diagnosis',
                v: 1,
                t: sample.at,
                routeKey: sample.group.routeKey,
                provider,
                model,
                trigger: verdict.trigger,
                evidence: verdict.evidence,
            },
        });
    }
    /**
     * 恢复判定：把"该路由是否有待清除的 L0 信号"翻译成调度器可用的三态。
     *
     * - 没有检测器 / 没有状态机 / 该路由没有 `modelSignal` 记录 → `undefined`
     *   （例如只是 L1 失败进入 SUSPECT：调度器不得据此要求 `l0SignalCleared`）；
     * - 有待清除信号 → 交给检测器判断"同一规则、同一可比分组、新鲜 NORMAL 证据"是否
     *   已经出现；无关分组或旧证据一律返回 false。
     */
    #l0SignalCleared(routeKey, now) {
        const detector = this.#modelSignal;
        const machine = this.#stateMachine;
        if (detector === undefined || machine === undefined)
            return undefined;
        const signal = machine.route(routeKey)?.modelSignal;
        if (signal === undefined)
            return undefined;
        const source = signal.source === 'usage' || signal.source === 'proxy' ? signal.source : undefined;
        const clearance = detector.cleared({
            rule: signal.rule,
            groupKey: signal.groupKey,
            since: signal.at,
            now,
            ...(source === undefined ? {} : { source }),
            ...(signal.measurementVersion === undefined ? {} : { measurementVersion: signal.measurementVersion }),
        });
        return clearance.cleared;
    }
    /**
     * 观测到的 provider 是否包含 Go 通道。
     *
     * 本机 Go 通道（`opencode-go`）是显式配置的 provider；这里只根据**被动观测到的
     * 路由**报告，绝不主动探测。未观测到不等于未配置，因此措辞是 `not-observed`。
     */
    #goChannelText() {
        const routes = this.#observer?.routes() ?? [];
        return routes.some((route) => route.provider === 'opencode-go') ? 'observed' : 'not-observed';
    }
    /** 状态机 + 预算的 status 行（Step 3）。 */
    #qualityLines() {
        const lines = [];
        const machine = this.#stateMachine;
        const budget = this.#budget;
        lines.push('quality:');
        lines.push(`  error: ${this.#qualityErrorClass ?? 'none'}`);
        if (machine === undefined) {
            // 启动瞬间 store 可能已 ready 但状态机尚未 load 完：如实区分"初始化中"与"不可用"。
            lines.push(this.#store?.ready === true
                ? '  states: initializing（状态机正在重放 state.jsonl）'
                : '  states: unavailable（store 尚未就绪）');
        }
        else {
            const stats = machine.stats();
            const byState = MQG_STATES.map((state) => `${state}=${String(stats.byState[state])}`).join(' ');
            lines.push(`  routes: ${String(stats.routes)} transitions: ${String(stats.transitions)} pendingL2: ${String(stats.pendingL2)}`);
            lines.push(`  states: ${byState}`);
            for (const snapshot of machine.routes()) {
                const parts = [
                    `  · ${snapshot.routeKey.slice(0, 12)}`,
                    `state=${snapshot.state}`,
                    `pass=${String(snapshot.passStreak)}`,
                    `fail=${String(snapshot.failStreak)}`,
                    `gate=${machine.gateActive(snapshot.routeKey) ? 'active' : 'inactive'}`,
                ];
                if (snapshot.degradedAt !== undefined)
                    parts.push(`degradedAt=${isoTime(snapshot.degradedAt)}`);
                if (snapshot.lastBaselineAt !== undefined)
                    parts.push(`baseline=${isoTime(snapshot.lastBaselineAt)}`);
                if (snapshot.rounds.length > 0) {
                    const last = snapshot.rounds[snapshot.rounds.length - 1];
                    if (last !== undefined)
                        parts.push(`lastRound=L${String(last.level)}:${last.verdict}`);
                }
                lines.push(parts.join(' '));
            }
        }
        if (budget === undefined) {
            lines.push(this.#store?.ready === true
                ? '  budget: initializing（账本正在重放 audit.jsonl）'
                : '  budget: unavailable（store 尚未就绪）');
        }
        else {
            const now = Date.now();
            const day = budget.dayUsage(now);
            const month = budget.monthUsage(now);
            const limits = this.#config;
            lines.push(`  budget.day: ${day.dayKey} routine=${String(day.routineRequests)}/${String(limits.maxRoutineRequestsPerDay)} ` +
                `officialCost=$${day.officialCostUSD.toFixed(4)}/${limits.maxOfficialCostPerDayUSD.toFixed(2)} ` +
                `goAllowance=${day.goAllowancePercent.toFixed(2)}%/${String(limits.maxGoAuditAllowancePercent)}%`);
            lines.push(`  budget.month: ${month.monthKey} officialCost=$${month.officialCostUSD.toFixed(4)}/${limits.maxOfficialCostPerMonthUSD.toFixed(2)}`);
            lines.push(`  budget.unsettled: ${String(budget.unsettledReservations(now).length)}`);
            lines.push('  budget.policy: 预留→执行→结算；Go 额度本机无法查询，缺失一律拒绝');
        }
        // ---- L0 模型信号（规格 §二-4 / V0.3）----
        const signal = this.#modelSignal?.status();
        lines.push('modelSignal:');
        if (signal === undefined) {
            lines.push(`  unavailable (INVALID_CONFIG${this.#modelSignalErrorClass === undefined ? '' : `: ${this.#modelSignalErrorClass}`})`);
        }
        else {
            // 一点样本都没有时不能声称"可用"或"不可用"，如实报 awaiting-samples。
            const usageText = signal.samples === 0
                ? 'awaiting-samples'
                : signal.usage.available
                    ? 'available'
                    : `unavailable（${signal.usage.reason ?? 'NO_MEASUREMENT'}）`;
            const proxyText = signal.proxy.available
                ? 'available'
                : `unavailable（${signal.proxy.reason ?? 'NO_MEASUREMENT'}）`;
            lines.push(`  usage: ${usageText}`);
            lines.push(`  proxy: ${proxyText}`);
            lines.push(`  truncation: ${signal.truncationSignalAvailable ? 'available' : 'unavailable'}`);
            lines.push(`  groups: ${String(signal.groups)} samples: ${String(signal.samples)} readyGroups: ${String(signal.readyGroups)}`);
            lines.push(`  tracks: usage groups=${String(signal.usage.groups)} ready=${String(signal.usage.readyGroups)}` +
                ` proxy groups=${String(signal.proxy.groups)} ready=${String(signal.proxy.readyGroups)}`);
            lines.push(`  truncationWindow: comparable=${String(signal.truncation.windowSize)}/${String(signal.truncation.configuredWindow)}`);
            const excludedText = Object.entries(signal.excluded)
                .filter(([, count]) => count > 0)
                .map(([reason, count]) => `${reason}=${String(count)}`)
                .join(' ');
            lines.push(`  excluded: ${excludedText.length > 0 ? excludedText : 'none'}`);
            lines.push(`  proxyCollection: ${this.#config.reasoningProxyEnabled ? 'enabled' : 'disabled（默认）'}`);
        }
        // ---- Step 4：高危门禁 ----
        const gate = this.#gateLedger();
        const now = Date.now();
        const pending = gate.pending(now);
        const gateStats = gate.stats();
        lines.push('gate:');
        lines.push(`  guard: ${this.#guardRegistered ? 'registered（最终否决权）' : 'pre-execute-only（无最终否决权）'}`);
        lines.push(`  unlock: ${this.#config.unlockOperatorVerified ? 'command-asserted' : 'disabled'} ` +
            `(operator: unverified)`);
        lines.push(`  stats: pending=${String(gateStats.pending)} denied=${String(gateStats.denied)} ` +
            `unlocked=${String(gateStats.unlocked)} consumed=${String(gateStats.consumed)} expired=${String(gateStats.expired)}`);
        if (pending.length === 0) {
            lines.push('  pending: none');
        }
        else {
            lines.push('  pending:');
            for (const item of pending) {
                lines.push(`    ${item.id} ${item.tool} ${riskCategoryLabel(item.category)} → ${item.preview}`);
            }
            lines.push('    用 /mqg unlock <id> 授予一次执行机会（5 分钟内有效）');
        }
        lines.push('  coverage:');
        lines.push(`    native=${GATE_COVERAGE.native}`);
        lines.push(`    mcp=${GATE_COVERAGE.mcp}`);
        lines.push(`    subagent=${GATE_COVERAGE.subagent}`);
        lines.push(`    indirect=${GATE_COVERAGE.indirect}`);
        lines.push(`    gaps=${GATE_COVERAGE.gaps.join(', ')}`);
        // ---- 价目表（Step 6 预算闸门的事实来源）----
        lines.push(...renderPricingLines({
            officialModel: this.#config.officialModel,
            goModel: this.#config.goModel,
            window: this.#config.officialPriceWindow,
            cnyPerUsd: this.#config.cnyPerUsd,
            configuredInputUSDPerMTok: this.#config.officialInputUSDPerMTok,
            configuredOutputUSDPerMTok: this.#config.officialOutputUSDPerMTok,
        }));
        // ---- Step 7：渠道审计建议（本机 channel-audit 不存在 → 只出本地建议）----
        lines.push(...renderChannelAuditLines(this.#channelAuditSuggestions(), CHANNEL_AUDIT_LINK));
        return lines;
    }
    /**
     * 为处于 DEGRADED / RECOVERING 的路由生成本地渠道审计建议。
     *
     * 纯读取状态机快照，不触发任何自动行为。交换内容由 `channel-audit.ts` 限定为
     * 四类字段（模型 / 脱敏端点 / 异常类 / 证据 ID）。
     */
    #channelAuditSuggestions() {
        const machine = this.#stateMachine;
        if (machine === undefined)
            return [];
        const suggestions = [];
        for (const snapshot of machine.routes()) {
            const reasons = [];
            if (snapshot.modelSignalActive)
                reasons.push('MODEL_SIGNAL');
            const last = snapshot.rounds[snapshot.rounds.length - 1];
            if (last !== undefined)
                reasons.push(`L${String(last.level)}_${last.verdict}`);
            const roundLabels = snapshot.rounds.map((round) => `L${String(round.level)}:${round.verdict}`);
            const suggestion = buildChannelAuditSuggestion({
                routeKey: snapshot.routeKey,
                provider: snapshot.provider,
                model: snapshot.model,
                reasoningEffort: snapshot.reasoningEffort,
                state: snapshot.state,
                reasons,
                roundLabels,
            });
            if (suggestion !== undefined)
                suggestions.push(suggestion);
        }
        return suggestions;
    }
    /** `/mqg status` 的纯文本输出（中文、稳定顺序、不含任何原文）。 */
    statusText() {
        const store = this.#store;
        const stats = this.#observer?.stats;
        const routes = this.#observer?.routes() ?? [];
        const lines = [];
        lines.push(`MQG · Model Quality Guard v${VERSION}（Step 1–7 已接线；观测零额外请求，主动审计默认关闭）`);
        lines.push(`enabled: ${String(this.#config.enabled)}`);
        lines.push(`storeReady: ${String(store?.ready === true)}`);
        lines.push(`qualityReady: ${String(this.#stateMachine !== undefined && this.#budget !== undefined)}`);
        lines.push(`activeAuditEnabled: ${String(this.#config.activeAuditEnabled)}`);
        lines.push('operator: unverified');
        lines.push('  · operator: unverified —— 本机无法证明命令来自有权操作该会话的用户（DSH 命令不携带可校验的发起者身份）');
        lines.push(`authorization: ${this.#config.unlockOperatorVerified ? 'command-asserted（未经验证的操作者）' : 'none'}`);
        lines.push(this.#config.unlockOperatorVerified
            ? '  · unlock: 已开启命令式授权；它只解除本插件的拒绝，DSH 与其他门禁仍有独立否决权'
            : '  · unlock: 默认停用 —— 因操作者身份不可验证，/mqg unlock 一律返回 OPERATOR_UNVERIFIED');
        lines.push(`storeDir: ${this.#storeDir}`);
        lines.push(`storeError: ${store?.errorClass ?? this.#storeErrorClass ?? 'none'}`);
        if (store !== undefined) {
            const files = store
                .fileStatus()
                .map((item) => `${item.name}=${item.records}`)
                .join(' ');
            lines.push(`files: ${files}`);
            lines.push(`repairs: ${store.repairs.length}`);
            const corrupt = store.corrupt.length === 0 ? 'none' : store.corrupt.map((c) => `${c.file}:${c.line}`).join(' ');
            lines.push(`corrupt: ${corrupt}`);
        }
        else {
            lines.push('files: telemetry.jsonl=0 audit.jsonl=0 state.jsonl=0');
            lines.push('repairs: 0');
            lines.push('corrupt: none');
        }
        lines.push(`queue: pending=${this.#queue.size} inFlight=${String(this.#inFlight)} pushed=${this.#queue.pushed} ` +
            `dropped=${this.#queue.dropped} preOpenDropped=${this.#bufferDropped} writeFailures=${this.#writeFailures}`);
        lines.push(`observeError: ${this.#observeErrorClass ?? 'none'}`);
        lines.push('retention:');
        lines.push(`  policy: days=${String(this.#config.retentionDays)} interval=${String(this.#config.retentionIntervalMinutes)}m ` +
            `telemetryMax=${String(this.#config.telemetryMaxBytes)}B auditMax=${String(this.#config.auditMaxBytes)}B`);
        lines.push(`  timer: ${this.#retentionTimer === undefined ? 'inactive' : 'active'} running=${String(this.#retentionRunning)} ` +
            `error=${this.#retentionErrorClass ?? 'none'}`);
        if (this.#lastRetention === undefined) {
            lines.push('  last: none');
        }
        else {
            const report = this.#lastRetention;
            const compact = (file) => `${String(file.before)}->${String(file.after)}${file.skipped === undefined ? '' : `(skip:${file.skipped})`}${file.overCap === true ? '(overCap)' : ''}`;
            lines.push(`  last: at=${isoTime(report.t)} changed=${String(report.changed)} ` +
                `telemetry=${compact(report.files.telemetry)} audit=${compact(report.files.audit)} state=${compact(report.files.state)}`);
        }
        // ---- Step 3：能力状态机与联合预算 ----
        lines.push(...this.#qualityLines());
        lines.push(`sessions: ${stats?.sessions ?? 0}（已淘汰 ${stats?.sessionEvictions ?? 0}）`);
        lines.push(`routes: ${routes.length}`);
        for (const route of routes) {
            const model = route.model.length > 0 ? route.model : 'unknown';
            lines.push(`  · ${route.routeKey.slice(0, 12)} provider=${route.provider} model=${model} ` +
                `protocol=${route.protocol} attempts=${route.attempts} lastVerdict=${route.lastVerdict} ` +
                `lastSeen=${isoTime(route.lastSeen)} reasoning=usage:${String(route.reasoning.usage)}` +
                `,proxy:${String(route.reasoning.proxy)},zero:${String(route.reasoning.proxyZero)}` +
                `,unavailable:${String(route.reasoning.unavailable)}`);
        }
        lines.push('capabilities:');
        // V0.3：不再写死"unavailable / never-populated"——按路由的真实观测报告
        // "尚无观测 / 已确认可用 / 当前缺失 / 已禁用"，且只报字段可用性。
        const capabilityRows = capabilityRowsOf(routes, this.#config.reasoningProxyEnabled);
        lines.push('  rawUsage: not-observed（宿主持久化层没有 Provider 原始 usage 通道；缺失 ≠ 0）');
        lines.push(`  reasoningField: ${capabilitySummary(capabilityRows, 'usage')}`);
        lines.push(`  proxyField: ${capabilitySummary(capabilityRows, 'proxy')}`);
        lines.push(`  providerRequestId: ${capabilitySummary(capabilityRows, 'providerRequestId')}`);
        lines.push(`  goChannel: ${this.#goChannelText()}`);
        lines.push('  schemaValidation: invalid-args-code-only');
        lines.push('  parentAgentLink: unavailable');
        lines.push('  userIntentSignal: unavailable');
        if (capabilityRows.length === 0) {
            lines.push('  perRoute: none（尚无观测）');
        }
        else {
            lines.push('  perRoute:');
            for (const row of capabilityRows) {
                lines.push(`    · ${row.routeKey.slice(0, 12)} usage=${row.usage} proxy=${row.proxy} requestId=${row.providerRequestId}`);
            }
        }
        // ---- Step 2：工具轨迹与循环检测 ----
        const trajectory = this.#trajectory?.summary() ?? emptyTrajectorySummary();
        lines.push('trajectory:');
        lines.push(`  toolCalls: ${String(trajectory.toolCalls)} errors: ${String(trajectory.toolErrors)} ` +
            `errorRate: ${String(trajectory.errorRate)} abandoned: ${String(trajectory.abandoned)}`);
        const familyText = ['read', 'write', 'exec', 'network', 'other']
            .map((family) => {
            const counts = trajectory.byFamily[family];
            return `${family}=${String(counts.calls)}/${String(counts.errors)}`;
        })
            .join(' ');
        lines.push(`  byFamily: ${familyText}（calls/errors）`);
        const errorText = trajectory.topErrorClasses.length === 0
            ? 'none'
            : trajectory.topErrorClasses.map((item) => `${item.errorClass}=${String(item.count)}`).join(' ');
        lines.push(`  topErrorClasses: ${errorText}`);
        const p50 = trajectory.latency.p50 === null ? 'n/a' : `${String(trajectory.latency.p50)}ms`;
        const p95 = trajectory.latency.p95 === null ? 'n/a' : `${String(trajectory.latency.p95)}ms`;
        lines.push(`  latency: p50=${p50} p95=${p95} samples=${String(trajectory.latency.samples)}`);
        lines.push(`  excluded: readAfterWrite=${String(trajectory.excluded.readAfterWrite)} ` +
            `polling=${String(trajectory.excluded.polling)} testIteration=${String(trajectory.excluded.testIteration)}`);
        const signalText = Object.entries(trajectory.signals.byRule)
            .filter(([, count]) => count > 0)
            .map(([rule, count]) => `${rule}=${String(count)}`)
            .join(' ');
        lines.push(`  signals: total=${String(trajectory.signals.total)}${signalText.length > 0 ? ` ${signalText}` : ''}`);
        lines.push('  rules:');
        for (const [rule, state] of Object.entries(trajectory.rules))
            lines.push(`    ${rule}: ${state}`);
        return lines.join('\n');
    }
    /**
     * `mqg_status` 工具的值：只读摘要对象。
     *
     * 返回**对象**而不是字符串，是为了让 `output.schema` 的校验与 `render` 分工清晰：
     * 值受 schema 约束，渲染由 `render` 决定。本方法不做任何状态变更。
     */
    statusValue() {
        const store = this.#store;
        const stats = this.#observer?.stats;
        const routes = this.#observer?.routes() ?? [];
        return {
            name,
            version: VERSION,
            step: 3,
            enabled: this.#config.enabled,
            storeReady: store?.ready === true,
            activeAuditEnabled: this.#config.activeAuditEnabled,
            operator: 'unverified',
            authorization: this.#config.unlockOperatorVerified ? 'command-asserted' : 'none',
            storeDir: this.#storeDir,
            storeErrorClass: store?.errorClass ?? this.#storeErrorClass ?? null,
            files: store === undefined ? [] : store.fileStatus(),
            repairs: store?.repairs.length ?? 0,
            corrupt: store?.corrupt ?? [],
            queue: {
                pending: this.#queue.size,
                inFlight: this.#inFlight,
                pushed: this.#queue.pushed,
                dropped: this.#queue.dropped,
                preOpenDropped: this.#bufferDropped,
                writeFailures: this.#writeFailures,
            },
            retention: {
                policy: {
                    retentionDays: this.#config.retentionDays,
                    retentionIntervalMinutes: this.#config.retentionIntervalMinutes,
                    telemetryMaxBytes: this.#config.telemetryMaxBytes,
                    auditMaxBytes: this.#config.auditMaxBytes,
                },
                timerActive: this.#retentionTimer !== undefined,
                running: this.#retentionRunning,
                error: this.#retentionErrorClass ?? null,
                last: this.#lastRetention ?? null,
            },
            sessions: {
                active: stats?.sessions ?? 0,
                evicted: stats?.sessionEvictions ?? 0,
            },
            routes: routes.map((route) => ({
                routeKey: route.routeKey.slice(0, 12),
                provider: route.provider,
                model: route.model.length > 0 ? route.model : 'unknown',
                protocol: route.protocol,
                attempts: route.attempts,
                lastVerdict: route.lastVerdict,
                lastSeen: isoTime(route.lastSeen),
                reasoning: route.reasoning,
            })),
            // Step 2：工具轨迹摘要（纯内存、有界）。store 未就绪时给形状相同的空摘要。
            trajectory: this.#trajectory?.summary() ?? emptyTrajectorySummary(),
            // Step 3：状态机与预算摘要。
            quality: this.#qualityValue(),
            // L0 模型信号摘要（V0.3：双轨 + 四分类；配置非法时明确禁用）。
            modelSignal: this.#modelSignal?.status() ?? {
                available: false,
                reason: 'DETECTOR_DISABLED',
                error: this.#modelSignalErrorClass ?? 'INVALID_CONFIG',
            },
            // V0.3：Proxy 双轨采集开关与算法版本（只报可用性，不暴露任何正文）。
            reasoningProxy: {
                enabled: this.#config.reasoningProxyEnabled,
                measurementVersion: REASONING_MEASUREMENT_VERSION,
            },
            // Step 4：门禁摘要（待授权项带 ID，供用户执行 /mqg unlock）。
            gate: this.#gateValue(),
            // 价目表与当前生效的官方单价（Step 6 预算闸门的事实来源）。
            pricing: {
                officialModel: this.#config.officialModel,
                goModel: this.#config.goModel,
                window: this.#config.officialPriceWindow,
                cnyPerUsd: this.#config.cnyPerUsd,
                officialUSDPerMTok: this.#officialPrice() ?? null,
                configuredInputUSDPerMTok: this.#config.officialInputUSDPerMTok,
                configuredOutputUSDPerMTok: this.#config.officialOutputUSDPerMTok,
            },
            // Step 7：渠道审计建议（本机无对接方，只有本地建议）。
            channelAudit: {
                link: CHANNEL_AUDIT_LINK,
                suggestions: this.#channelAuditSuggestions().map((suggestion) => ({
                    routeKey: suggestion.routeKey,
                    state: suggestion.state,
                    exchange: suggestion.exchange,
                    localEvidence: suggestion.localEvidence,
                    recommendedAction: suggestion.recommendedAction,
                })),
                behavior: 'no-auto-start / no-model-tool-call / no-private-storage / no-composite-score',
            },
            capabilities: {
                // V0.3：按路由的真实观测；rawUsage 在宿主持久化层没有通道，永远 not-observed。
                rawUsage: 'not-observed',
                providerRawUsage: 'not-observed',
                reasoningField: capabilitySummary(capabilityRowsOf(routes, this.#config.reasoningProxyEnabled), 'usage'),
                proxyField: capabilitySummary(capabilityRowsOf(routes, this.#config.reasoningProxyEnabled), 'proxy'),
                providerRequestId: capabilitySummary(capabilityRowsOf(routes, this.#config.reasoningProxyEnabled), 'providerRequestId'),
                perRoute: capabilityRowsOf(routes, this.#config.reasoningProxyEnabled),
                goChannel: this.#goChannelText(),
                schemaValidation: 'invalid-args-code-only',
                parentAgentLink: 'unavailable',
                userIntentSignal: 'unavailable',
            },
        };
    }
    /** 门禁的结构化摘要（`mqg_status` 工具用）。 */
    #gateValue() {
        const now = Date.now();
        const ledger = this.#gateLedger();
        const pending = ledger.pending(now);
        return {
            guardRegistered: this.#guardRegistered,
            unlockPolicy: this.#config.unlockOperatorVerified ? 'command-asserted' : 'disabled',
            operator: 'unverified',
            stats: ledger.stats(),
            pending: pending.map((item) => ({
                id: item.id,
                tool: item.tool,
                category: item.category,
                categoryLabel: riskCategoryLabel(item.category),
                preview: item.preview,
                createdAt: isoTime(item.createdAt),
                unresolved: item.unresolved,
            })),
            coverage: {
                native: GATE_COVERAGE.native,
                mcp: GATE_COVERAGE.mcp,
                subagent: GATE_COVERAGE.subagent,
                indirect: GATE_COVERAGE.indirect,
                gaps: [...GATE_COVERAGE.gaps],
            },
        };
    }
    /** 状态机与预算的结构化摘要（`mqg_status` 工具用）。 */
    #qualityValue() {
        const machine = this.#stateMachine;
        const budget = this.#budget;
        const now = Date.now();
        if (machine === undefined || budget === undefined) {
            return { available: false, error: this.#qualityErrorClass ?? 'STORE_NOT_OPEN' };
        }
        const stats = machine.stats();
        const day = budget.dayUsage(now);
        const month = budget.monthUsage(now);
        return {
            available: true,
            error: this.#qualityErrorClass ?? null,
            routes: stats.routes,
            transitions: stats.transitions,
            pendingL2: stats.pendingL2,
            byState: stats.byState,
            snapshots: machine.routes().map((snapshot) => ({
                routeKey: snapshot.routeKey.slice(0, 12),
                provider: snapshot.provider,
                model: snapshot.model,
                reasoningEffort: snapshot.reasoningEffort,
                state: snapshot.state,
                passStreak: snapshot.passStreak,
                failStreak: snapshot.failStreak,
                gateActive: machine.gateActive(snapshot.routeKey),
                lastBaselineAt: snapshot.lastBaselineAt === undefined ? null : isoTime(snapshot.lastBaselineAt),
                degradedAt: snapshot.degradedAt === undefined ? null : isoTime(snapshot.degradedAt),
                lastRound: snapshot.rounds.length === 0 ? null : snapshot.rounds[snapshot.rounds.length - 1],
            })),
            budget: {
                dayKey: day.dayKey,
                monthKey: month.monthKey,
                routineRequests: day.routineRequests,
                officialCostUSD: day.officialCostUSD,
                goAllowancePercent: day.goAllowancePercent,
                monthOfficialCostUSD: month.officialCostUSD,
                unsettled: budget.unsettledReservations(now).length,
                limits: budgetLimitsOf(this.#config),
            },
        };
    }
    /** `mqg_status` 工具的 JSON 字符串形式（保留给需要纯文本的调用者）。 */
    statusJson() {
        return JSON.stringify(this.statusValue());
    }
}
/**
 * 插件入口。Cordis 调 `apply(ctx, config)`；配置手动解析，故障不阻塞装载。
 */
export function apply(ctx, rawConfig) {
    const guard = new QualityGuard(resolveConfig(rawConfig));
    guard.attach(ctx);
}
