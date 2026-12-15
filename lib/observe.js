/**
 * L0 采集器：**纯计算**，绝不 await 磁盘、绝不发网络请求。
 *
 * 输入是一条 `session/event`（+ 会话 id），输出是 0..n 条待落盘记录（通过 `emit`
 * 回调同步交出）。持久化、节流、失败处理都在 index.ts 的 drain 循环里。
 *
 * 两条不可违反的规则：
 * 1. `seq` 是会话内唯一键：同一 seq 的重复投递必须产生**零**记录（幂等）。
 * 2. 只读 `usage` / `finish` 两类 stream chunk；携带正文的 `text-chunks` /
 *    `reasoning-chunks` / `*-delta` 的内容字段**不访问、不落盘**。
 */
import { contextBucketOf } from "./modelsignal.js";
/** 采集状态上限：最多 512 个会话，超出按最久未活动淘汰（§3.3）。 */
export const MAX_SESSIONS = 512;
/** 每会话 seenSeq 上限（§3.3）。 */
export const MAX_SEEN_SEQ = 4096;
/** route 统计上限：只用于 status 展示，避免内存无界。 */
export const MAX_ROUTES = 256;
/** 待落盘记录队列上限（§3.8）。 */
export const MAX_QUEUE_RECORDS = 256;
/* ------------------------------------------------------------------ *
 * V0.3 · Reasoning 双轨测量（Phase 3：Proxy）
 * ------------------------------------------------------------------ */
/** Proxy / Usage 测量算法版本（与 `modelsignal.ts` 的测量版本约定一致）。 */
export const REASONING_MEASUREMENT_VERSION = 1;
/** 单次 stream 扫描最多查看的元素数（有界 CPU）。 */
export const PROXY_MAX_STREAM_ITEMS = 2048;
/** 单次扫描最多累计的思考片段数。 */
export const PROXY_MAX_TEXTS = 4096;
/** 单次扫描最多处理的思考文本字节数（含 block-end 的最终文本）。 */
export const PROXY_MAX_TEXT_BYTES = 256 * 1024;
/** 单次扫描最多追踪的思考块数。 */
export const PROXY_MAX_BLOCKS = 256;
/** 持久化 stream 里允许出现的外层元素类型（其余一律视为格式未知）。 */
const KNOWN_STREAM_ITEM_TYPES = new Set([
    'chunk',
    'text-chunks',
    'reasoning-chunks',
    'tool-call-chunks',
]);
/** 原始 `chunk` 里允许出现的内层类型。 */
const KNOWN_CHUNK_TYPES = new Set([
    'block-start',
    'block-end',
    'usage',
    'finish',
    'text-delta',
    'reasoning-delta',
    'tool-call-delta',
]);
/** UTF-8 字节数（只接受字符串；绝不读取/保留内容）。 */
function utf8Bytes(text) {
    return Buffer.byteLength(text, 'utf8');
}
/**
 * 从持久化 stream 同步计算 Proxy 测量（只数思考文本的 UTF-8 字节数）。
 *
 * 完整体判定（任一不满足 → `unavailable`）：
 *   1. `stream` 是数组，元素数与累计文本量都在扫描上限内；
 *   2. 所有外层/内层类型都在已知集合里（未来格式变化一律拒绝，不猜）；
 *   3. 存在终止 `finish` 且其 `reason.kind ∈ {stop, tool-calls, max-tokens}`；
 *   4. 每个思考块都有 `block-start` 与 `block-end`（没有半截思考流）。
 *
 * 去重：同一思考块同时有增量 `texts` 与 `block-end.block.text` 时**只取增量**，
 * 绝不把"增量 + 最终文本"相加；没有增量时才用 block-end 兜底。
 *
 * 只有"完整且确实没有思考内容"才会返回 `proxy 0`。
 */
export function proxySignalFromStream(stream) {
    if (!Array.isArray(stream))
        return { source: 'unavailable', reason: 'NO_STREAM' };
    if (stream.length > PROXY_MAX_STREAM_ITEMS)
        return { source: 'unavailable', reason: 'SCAN_LIMIT' };
    const blocks = new Map();
    const ensureBlock = (index) => {
        const existing = blocks.get(index);
        if (existing !== undefined)
            return existing;
        const created = { started: false, ended: false, deltaBytes: 0 };
        blocks.set(index, created);
        return created;
    };
    let finishKind;
    let textsProcessed = 0;
    let bytesProcessed = 0;
    const addText = (text) => {
        textsProcessed += 1;
        if (textsProcessed > PROXY_MAX_TEXTS)
            return 'limit';
        if (text.length > PROXY_MAX_TEXT_BYTES)
            return 'limit';
        const bytes = utf8Bytes(text);
        bytesProcessed += bytes;
        if (bytesProcessed > PROXY_MAX_TEXT_BYTES)
            return 'limit';
        return 'ok';
    };
    for (const entry of stream) {
        const record = asRecord(entry);
        if (record === undefined)
            return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
        const type = strField(record, 'type');
        if (type === undefined || !KNOWN_STREAM_ITEM_TYPES.has(type)) {
            return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
        }
        if (type === 'reasoning-chunks') {
            const index = numField(record, 'index');
            const texts = record.texts;
            if (index === undefined || !Array.isArray(texts)) {
                return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
            }
            if (!blocks.has(index) && blocks.size >= PROXY_MAX_BLOCKS) {
                return { source: 'unavailable', reason: 'SCAN_LIMIT' };
            }
            const block = ensureBlock(index);
            for (const text of texts) {
                if (typeof text !== 'string')
                    return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
                const status = addText(text);
                if (status === 'limit')
                    return { source: 'unavailable', reason: 'SCAN_LIMIT' };
                block.deltaBytes += utf8Bytes(text);
            }
            continue;
        }
        if (type === 'text-chunks' || type === 'tool-call-chunks')
            continue;
        // type === 'chunk'：只解读结构性块，正文类 delta 只按类型识别、不取内容。
        const chunk = asRecord(record.chunk);
        if (chunk === undefined)
            return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
        const chunkType = strField(chunk, 'type');
        if (chunkType === undefined || !KNOWN_CHUNK_TYPES.has(chunkType)) {
            return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
        }
        if (chunkType === 'block-start') {
            const index = numField(chunk, 'index');
            const blockType = strField(chunk, 'blockType');
            if (index === undefined || blockType === undefined) {
                return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
            }
            if (blockType !== 'reasoning')
                continue;
            if (!blocks.has(index) && blocks.size >= PROXY_MAX_BLOCKS) {
                return { source: 'unavailable', reason: 'SCAN_LIMIT' };
            }
            ensureBlock(index).started = true;
            continue;
        }
        if (chunkType === 'block-end') {
            const index = numField(chunk, 'index');
            const blockValue = asRecord(chunk.block);
            const blockType = strField(blockValue, 'type');
            if (index === undefined || blockType === undefined) {
                return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
            }
            if (blockType !== 'reasoning')
                continue;
            const block = ensureBlock(index);
            if (!block.started)
                return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
            const text = typeof blockValue?.text === 'string' ? blockValue.text : '';
            const status = addText(text);
            if (status === 'limit')
                return { source: 'unavailable', reason: 'SCAN_LIMIT' };
            if (status === 'invalid')
                return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
            block.ended = true;
            block.finalBytes = utf8Bytes(text);
            continue;
        }
        if (chunkType === 'finish') {
            const reason = asRecord(chunk.reason);
            finishKind = reason === undefined ? undefined : strField(reason, 'kind');
            continue;
        }
        if (chunkType === 'reasoning-delta') {
            // 适配器原始流形态（理论上落盘时会被压缩成 reasoning-chunks；兼容旧日志）。
            const index = numField(chunk, 'index');
            if (index === undefined)
                return { source: 'unavailable', reason: 'UNKNOWN_STREAM_FORMAT' };
            if (!blocks.has(index) && blocks.size >= PROXY_MAX_BLOCKS) {
                return { source: 'unavailable', reason: 'SCAN_LIMIT' };
            }
            const block = ensureBlock(index);
            block.started = true;
            const text = typeof chunk.text === 'string' ? chunk.text : '';
            const status = addText(text);
            if (status === 'limit')
                return { source: 'unavailable', reason: 'SCAN_LIMIT' };
            block.deltaBytes += utf8Bytes(text);
            continue;
        }
        // usage / text-delta / tool-call-delta：不携带思考文本，直接跳过。
    }
    if (finishKind === undefined)
        return { source: 'unavailable', reason: 'MISSING_FINISH' };
    const terminalKinds = new Set(['stop', 'tool-calls', 'max-tokens']);
    if (!terminalKinds.has(finishKind)) {
        return { source: 'unavailable', reason: `FINISH_${finishKind.toUpperCase()}` };
    }
    for (const block of blocks.values()) {
        if (block.started && !block.ended)
            return { source: 'unavailable', reason: 'INCOMPLETE_THINKING_BLOCK' };
    }
    // 去重：有增量只取增量；没有增量才用 block-end 兜底（两者绝不相加）。
    let value = 0;
    for (const block of blocks.values()) {
        value += block.deltaBytes > 0 ? block.deltaBytes : (block.finalBytes ?? 0);
    }
    return {
        source: 'proxy',
        value,
        unit: 'utf8_bytes',
        complete: true,
        measurementVersion: REASONING_MEASUREMENT_VERSION,
    };
}
/**
 * provider → 协议族静态映射。
 *
 * 这里只列**公开产品**的 provider 路由 id，用来推断该路由走的是
 * anthropic-messages 还是 openai-completions 形状（只影响 telemetry 里的
 * `protocol` 字段，不参与任何判定）。未知 provider 一律 `'unknown'`，不做猜测。
 *
 * 不是白名单：任何未列出的 provider 都会被正常采集，只是 protocol 记为 unknown。
 * 需要补充时改这张表即可。
 */
const PROVIDER_PROTOCOL = {
    'deepseek-official': 'anthropic-messages',
    'deepseek-account': 'anthropic-messages',
    opencode: 'openai-completions',
    'opencode-go': 'openai-completions',
};
/** provider 名 → 协议族。 */
export function protocolForProvider(provider) {
    return PROVIDER_PROTOCOL[provider] ?? 'unknown';
}
/* ------------------------------------------------------------------ *
 * 运行时取值辅助（事件 data 是 Record<string, unknown>，逐字段做形状检查）
 * ------------------------------------------------------------------ */
/** 普通对象判定。 */
function asRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}
/** 取 number 字段（只接受有限数值）。 */
function numField(source, key) {
    if (source === undefined)
        return undefined;
    const value = source[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
/** 取非空 string 字段。 */
function strField(source, key) {
    if (source === undefined)
        return undefined;
    const value = source[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
/**
 * 只从结构化错误里取 `code` / `status` / `requestId`。
 * `message` 是自由文本，**永不读取**（脱敏要求）。
 */
function readFailure(raw) {
    const source = asRecord(raw);
    if (source === undefined)
        return undefined;
    const code = strField(source, 'code');
    if (code === undefined)
        return undefined;
    const status = numField(source, 'status');
    const requestId = strField(source, 'requestId');
    return status === undefined && requestId === undefined ? { code } : { code, status, requestId };
}
/**
 * 读取事件自带的尝试级结构化失败。
 *
 * 真实的 durable 事件通常不带失败（失败走 `llm/retry.failure` 或
 * `turn/end.reason.error`）；这里额外认 `data.failure` / `data.error` 两个字段，
 * 是为了让"失败 attempt 本身"在事件里带错误时也能落到同一条 usage 记录上。
 * 只读 code/status/requestId，不读 message。
 */
function readAttemptFailure(data) {
    return readFailure(data.failure) ?? readFailure(data.error);
}
/** 从任意 usage 形状里只挑白名单的六个数字字段；非数字/NaN/Infinity 一律丢弃。 */
function readUsageBuckets(raw) {
    const source = asRecord(raw);
    if (source === undefined)
        return undefined;
    const buckets = {};
    const keys = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
    for (const key of keys) {
        const value = numField(source, key);
        if (value !== undefined)
            buckets[key] = value;
    }
    return buckets;
}
/**
 * 扫描持久化 stream。
 *
 * **只看 `type === 'chunk'`，且只认 `chunk.type === 'usage' | 'finish'`。**
 * 同一个 attempt 的 stream 可能保留多个 usage 快照（逐条保留），组装器是 last-wins，
 * 因此这里取**最后一个** usage，绝不对多个 usage 求和（§2.2-1）。
 */
function scanStream(stream) {
    if (!Array.isArray(stream))
        return {};
    let usage;
    let finishReason;
    for (const entry of stream) {
        const record = asRecord(entry);
        if (record === undefined || record.type !== 'chunk')
            continue;
        const chunk = asRecord(record.chunk);
        if (chunk === undefined)
            continue;
        const chunkType = chunk.type;
        if (chunkType === 'usage') {
            const buckets = readUsageBuckets(chunk.usage);
            if (buckets !== undefined)
                usage = buckets;
        }
        else if (chunkType === 'finish') {
            const kind = strField(asRecord(chunk.reason), 'kind');
            if (kind !== undefined)
                finishReason = kind;
        }
        // 其余 chunk 类型（text-delta / reasoning-delta / tool-call-delta / block-*）
        // 携带模型正文或工具参数原文，这里**不读取任何内容字段**。
    }
    return usage === undefined && finishReason === undefined ? {} : { usage, finishReason };
}
/* ------------------------------------------------------------------ *
 * V0.3 · 同一 attempt 的顶层 / 流内 usage 合并
 * ------------------------------------------------------------------ */
/** 参与"同一统计口径"比较的 usage 字段（顺序稳定，便于诊断串可读）。 */
const USAGE_FIELDS = [
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'reasoningTokens',
];
/**
 * 合并同一 attempt 的顶层 `data.usage` 与流内 usage 快照（V0.3）。
 *
 * 规则：
 * 1. **顶层显式 `0` 永远保留**（`0 !== undefined`，绝不会被流内值覆盖）；
 * 2. 只有同一统计口径（共享字段的值全相等）时，才用流内快照**补足**顶层缺失的
 *    `reasoningTokens`；其余账面字段以顶层为准（顶层是该 attempt 的权威结算值）；
 * 3. 共享字段冲突 → 保留顶层可确认的账面字段 + 冲突诊断，**绝不**把流内 reasoning
 *    当作有效样本；
 * 4. 流内快照本身是 last-wins（`scanStream()` 只取末条），这里**不做任何求和**。
 */
export function mergeUsage(messageUsage, streamUsage) {
    if (messageUsage === undefined)
        return streamUsage === undefined ? {} : { usage: streamUsage };
    if (streamUsage === undefined)
        return { usage: messageUsage };
    const conflicts = [];
    for (const field of USAGE_FIELDS) {
        const top = messageUsage[field];
        const inner = streamUsage[field];
        if (top !== undefined && inner !== undefined && top !== inner)
            conflicts.push(field);
    }
    if (conflicts.length > 0)
        return { usage: messageUsage, conflict: conflicts.join(',') };
    const merged = { ...messageUsage };
    if (merged.reasoningTokens === undefined && streamUsage.reasoningTokens !== undefined) {
        merged.reasoningTokens = streamUsage.reasoningTokens;
    }
    return { usage: merged };
}
/* ------------------------------------------------------------------ *
 * 有界集合 / 有界队列
 * ------------------------------------------------------------------ */
/** 有界集合：满员时丢最旧，并累计淘汰计数。 */
export class BoundedSet {
    #limit;
    #set = new Set();
    #evicted = 0;
    constructor(limit) {
        this.#limit = Math.max(1, Math.floor(limit));
    }
    /** 是否包含。 */
    has(value) {
        return this.#set.has(value);
    }
    /** 加入；满员时淘汰最旧。 */
    add(value) {
        if (this.#set.has(value))
            return;
        this.#set.add(value);
        // Set 的迭代顺序就是插入顺序：删除第一个元素即淘汰最旧，O(1)。
        // 旧实现用数组 + shift()，seenSeq 满 4096 后每个事件都会搬移整段数组。
        while (this.#set.size > this.#limit) {
            const oldest = this.#set.values().next();
            if (oldest.done === true)
                break;
            this.#set.delete(oldest.value);
            this.#evicted += 1;
        }
    }
    /** 当前元素数。 */
    get size() {
        return this.#set.size;
    }
    /** 累计淘汰数。 */
    get evicted() {
        return this.#evicted;
    }
}
/**
 * 有界记录队列（§3.8）：监听器只 push，drain 循环批量取走落盘。
 * 溢出时丢**最旧**并累计 `dropped`，禁止无界增长。
 */
export class BoundedRecordQueue {
    #limit;
    #items = [];
    #dropped = 0;
    #pushed = 0;
    constructor(limit = MAX_QUEUE_RECORDS) {
        this.#limit = Math.max(1, Math.floor(limit));
    }
    /** 上限。 */
    get limit() {
        return this.#limit;
    }
    /** 当前排队数。 */
    get size() {
        return this.#items.length;
    }
    /** 因溢出丢弃的记录数。 */
    get dropped() {
        return this.#dropped;
    }
    /** 累计入队数（用于 status 观察吞吐）。 */
    get pushed() {
        return this.#pushed;
    }
    /** 入队一条；溢出丢最旧。 */
    push(item) {
        this.#items.push(item);
        this.#pushed += 1;
        while (this.#items.length > this.#limit) {
            this.#items.shift();
            this.#dropped += 1;
        }
    }
    /** 批量入队（逐条受同一上限约束）。 */
    pushAll(items) {
        for (const item of items)
            this.push(item);
    }
    /** 取走最多 `max` 条（FIFO）。 */
    drain(max) {
        const take = Math.max(0, Math.min(Math.floor(max), this.#items.length));
        return take === 0 ? [] : this.#items.splice(0, take);
    }
    /** 取走全部。 */
    drainAll() {
        return this.#items.splice(0, this.#items.length);
    }
}
/** 数值桶里是否存在负值。 */
function hasNegative(buckets) {
    for (const value of Object.values(buckets)) {
        if (value !== undefined && value < 0)
            return true;
    }
    return false;
}
/**
 * 一致性检查标记（§3.4）。返回**去重后按字典序稳定排序**的数组，
 * 顺序不随事件字段顺序变化。
 */
export function computeChecks(buckets, flags) {
    const checks = new Set();
    // 本机事实：适配器丢掉了 raw usage，无法回溯原始响应（§2.2-9）。
    checks.add('RAW_USAGE_UNAVAILABLE');
    // V0.3：同一 attempt 的顶层与流内用法口径冲突（保留账面字段，但该 attempt 的
    // reasoning 不能当有效样本）。
    if (flags.usageConflict !== undefined && flags.usageConflict.length > 0) {
        checks.add('USAGE_SCOPE_CONFLICT');
    }
    if (buckets !== undefined) {
        if (hasNegative(buckets))
            checks.add('NEGATIVE_VALUE');
        if (buckets.reasoningTokens !== undefined &&
            buckets.outputTokens !== undefined &&
            buckets.reasoningTokens > buckets.outputTokens) {
            checks.add('REASONING_GT_OUTPUT');
        }
        // 缺失 ≠ 0：只有键不存在才算 ABSENT（§2.2-8）。
        if (buckets.reasoningTokens === undefined)
            checks.add('REASONING_ABSENT');
        const input = buckets.inputTokens;
        const output = buckets.outputTokens;
        const totalKnown = buckets.totalTokens !== undefined;
        const allFourKnown = input !== undefined &&
            output !== undefined &&
            buckets.cacheReadTokens !== undefined &&
            buckets.cacheWriteTokens !== undefined;
        if (totalKnown && allFourKnown) {
            const sum = input +
                output +
                buckets.cacheReadTokens +
                buckets.cacheWriteTokens;
            // inputTokens 已扣 cache，所以正确关系是 input+output+cacheRead+cacheWrite（§2.2-7）。
            if (buckets.totalTokens !== sum)
                checks.add('TOTAL_DISAGREES');
        }
        else if (totalKnown && input !== undefined && output !== undefined) {
            /*
             * 本机真实形态：`opencode-go`（pi-ai 适配器）只回 cacheRead，不回 cacheWrite，
             * 于是「四个桶都已知」几乎永不成立。若按字面判 TOTAL_UNVERIFIED，本机每条记录
             * 都会是 unverifiable，判定字段彻底失效。
             *
             * 正确做法不是假设"缺失即 0"就放行，而是**用 total 反推**：
             *   把缺失的桶按 0 代入，如果 total 恰好对得上，说明缺失桶确实是 0
             *   （这是 total 自己给出的证据，不是我们的假设）；
             * 只有当反推也对不上时，才承认"无法核验"。
             */
            const impliedSum = input + output + (buckets.cacheReadTokens ?? 0) + (buckets.cacheWriteTokens ?? 0);
            if (buckets.totalTokens === impliedSum) {
                checks.add('TOTAL_CONSISTENT_IMPLIED_ZERO');
            }
            else {
                checks.add('TOTAL_UNVERIFIED');
            }
        }
        else {
            checks.add('TOTAL_UNVERIFIED');
        }
        if (buckets.outputTokens === 0)
            checks.add('ZERO_OUTPUT');
    }
    if (flags.errorClass !== undefined)
        checks.add('FAILED_ATTEMPT');
    if (flags.interrupted === true)
        checks.add('INTERRUPTED');
    return [...checks].sort();
}
/**
 * 判定 verdict。
 *
 * 与规格字面的两处取舍（已记录在 README/汇报里）：
 * 1. `RAW_USAGE_UNAVAILABLE` 是**每条记录都恒有**的能力标记，不参与 verdict ——
 *    否则所有记录永远是 `unverifiable`，判定失去意义（验收测试 5 要求 `consistent`）。
 * 2. `REASONING_GT_OUTPUT` 是硬不一致，归入 `disagrees`（验收测试 9 要求）。
 */
export function computeVerdict(usageSource, checks) {
    if (usageSource === 'none')
        return 'no-usage';
    if (checks.includes('NEGATIVE_VALUE') || checks.includes('TOTAL_DISAGREES') || checks.includes('REASONING_GT_OUTPUT')) {
        return 'disagrees';
    }
    if (checks.includes('TOTAL_UNVERIFIED'))
        return 'unverifiable';
    // V0.3：顶层/流内口径冲突 → 账面字段保留，但整体不可核验（不是 consistent）。
    if (checks.includes('USAGE_SCOPE_CONFLICT'))
        return 'unverifiable';
    return 'consistent';
}
/**
 * 白名单投影：**显式字面量构造**每条 UsageRecord（不用 spread 来源对象，防字段泄漏）。
 * 缺失字段在内存里就是 undefined / 键不存在，JSON.stringify 时自然省略。
 */
export function projectUsageRecord(input) {
    const route = input.route;
    const buckets = input.usageSource === 'none' ? undefined : input.usage;
    const errorClass = input.failure?.code;
    const interrupted = input.interrupted === true ? true : undefined;
    const checks = computeChecks(buckets, {
        ...(errorClass !== undefined ? { errorClass } : {}),
        ...(interrupted === true ? { interrupted } : {}),
        ...(input.usageConflict === undefined ? {} : { usageConflict: input.usageConflict }),
    });
    const verdict = computeVerdict(input.usageSource, checks);
    const outputTokens = buckets?.outputTokens;
    const countsAsCapabilitySample = input.usageSource !== 'none' &&
        errorClass === undefined &&
        interrupted !== true &&
        input.usageConflict === undefined &&
        outputTokens !== undefined &&
        outputTokens > 0;
    const record = {
        kind: 'usage',
        v: 1,
        t: input.t,
        routeKey: route.routeKey,
        session: input.sessionKey,
        // 本机 agent 与 session 1:1，因此 agent 直接复用 session 的 pseudonym（注释见 §3.4）。
        agent: input.sessionKey,
        turn: input.turn,
        step: input.step,
        attempt: input.attempt,
        seq: input.seq,
        eventType: input.eventType,
        endpointKnown: false,
        modelVersionKnown: route.modelVersionKnown,
        protocol: route.protocol,
        usageSource: input.usageSource,
        retryIndex: input.retryIndex,
        verdict,
        checks,
        countsAsCapabilitySample,
    };
    // provider / model 是字面量（非密钥），已知才写。
    if (route.provider !== 'unknown')
        record.provider = route.provider;
    if (route.model.length > 0)
        record.model = route.model;
    if (input.usageConflict !== undefined)
        record.usageConflict = input.usageConflict;
    if (input.finishReason !== undefined)
        record.finishReason = input.finishReason;
    if (interrupted === true)
        record.interrupted = true;
    if (buckets !== undefined)
        record.normalized = buckets;
    if (input.latencyMs !== undefined)
        record.latencyMs = input.latencyMs;
    if (errorClass !== undefined)
        record.errorClass = errorClass;
    if (input.failure?.status !== undefined)
        record.errorStatus = input.failure.status;
    if (input.failure?.requestId !== undefined)
        record.requestId = input.failure.requestId;
    if (input.afterFailureCode !== undefined)
        record.afterFailureCode = input.afterFailureCode;
    return record;
}
/**
 * 判断一条 usage 记录是否应被排除出能力窗口（规格 §二-4 的"排除"清单）。
 *
 * 顺序按"证据的具体性"从强到弱，先命中的胜出：
 *   1. 结构化失败码（限流 / 网络 / 凭据 / 预算）—— 外部原因，不是模型能力
 *   2. 取消（`interrupted`）
 *   3. 计数不自洽（`verdict === 'disagrees'`）—— 该样本的 token 数不可信
 *   4. 普通短答 —— 只排除"确实很短且正常收尾"的样本
 *
 * 返回 `undefined` 表示该样本可以进能力窗口。
 */
function excludeReasonOf(record, buckets) {
    const code = record.errorClass;
    if (code !== undefined) {
        if (code === 'RATE_LIMIT' || code === 'QUOTA' || code === 'ACCOUNT_QUOTA')
            return 'rate-limited';
        if (code === 'TIMEOUT' || code === 'TRANSPORT' || code === 'NETWORK' || code === 'SERVER')
            return 'network';
        if (code === 'ACCOUNT_TOKEN_INVALID' || code === 'CREDENTIAL' || code === 'AUTH')
            return 'credential';
        if (code.startsWith('BUDGET') || code === 'MAX_BUDGET' || code === 'BUDGET_TRUNCATED')
            return 'budget-truncated';
        return 'failed-attempt';
    }
    if (record.interrupted === true)
        return 'cancelled';
    if (record.verdict === 'disagrees')
        return 'usage-mismatch';
    // 短答：极少量输出且正常收尾。阈值取得很保守，避免把正常短答算成能力异常。
    if (buckets?.outputTokens !== undefined && buckets.outputTokens <= 8 && record.finishReason === 'stop') {
        return 'short-answer';
    }
    return undefined;
}
/**
 * 被动采集器。线程内单例，按 sessionKey 维护有界状态。
 *
 * 所有方法都是同步纯计算：不 await、不读盘、不发网络请求。
 */
export class Observer {
    #deps;
    #sessions = new Map();
    #routes = new Map();
    #sessionEvictions = 0;
    #routeEvictions = 0;
    #seqEvictions = 0;
    constructor(deps) {
        this.#deps = deps;
    }
    /** 当前规模统计。 */
    get stats() {
        return {
            sessions: this.#sessions.size,
            sessionEvictions: this.#sessionEvictions,
            routes: this.#routes.size,
            routeEvictions: this.#routeEvictions,
            seqEvictions: this.#seqEvictions,
        };
    }
    /** route 摘要（按 routeKey 稳定排序）。 */
    routes() {
        return [...this.#routes.values()]
            .map((entry) => ({
            routeKey: entry.routeKey,
            provider: entry.provider,
            model: entry.model,
            protocol: entry.protocol,
            attempts: entry.attempts,
            lastVerdict: entry.lastVerdict,
            lastSeen: entry.lastSeen,
            reasoning: { ...entry.reasoning },
            capability: { ...entry.capability },
        }))
            .sort((a, b) => (a.routeKey < b.routeKey ? -1 : a.routeKey > b.routeKey ? 1 : 0));
    }
    /**
     * 处理一条 `session/event`。重复 `seq` 直接 return（零记录、零副作用）。
     *
     * `options.reasoningSignal` 只给**启动期缓冲回放**用：缓冲时思考正文已被剥离，
     * 由 `index.ts` 在剥离前算好 Proxy 测量并通过它带进来。
     */
    handle(sessionId, event, options) {
        const envelope = asRecord(event);
        if (envelope === undefined)
            return;
        const type = strField(envelope, 'type');
        const seq = numField(envelope, 'seq');
        const time = numField(envelope, 'time');
        if (type === undefined || seq === undefined || time === undefined)
            return;
        const data = asRecord(envelope.data) ?? {};
        const sessionKey = this.#deps.pseudonymizer.session(typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'unknown');
        const state = this.#session(sessionKey, time);
        // 幂等：同一 seq 重复投递 → 零记录。
        if (state.seenSeq.has(seq))
            return;
        const seqEvictedBefore = state.seenSeq.evicted;
        state.seenSeq.add(seq);
        if (state.seenSeq.evicted > seqEvictedBefore)
            this.#seqEvictions += state.seenSeq.evicted - seqEvictedBefore;
        state.lastActive = time;
        switch (type) {
            case 'turn/start': {
                const turn = numField(data, 'turn');
                if (turn !== undefined)
                    state.lastTurn = turn;
                return;
            }
            case 'step/start': {
                const turn = numField(data, 'turn');
                const step = numField(data, 'step');
                if (turn === undefined || step === undefined)
                    return;
                state.stepStartedAt.set(`${turn}:${step}`, time);
                return;
            }
            case 'step/end': {
                const turn = numField(data, 'turn');
                const step = numField(data, 'step');
                if (turn === undefined || step === undefined)
                    return;
                state.stepStartedAt.delete(`${turn}:${step}`);
                return;
            }
            case 'request/header': {
                this.#onHeader(state, data);
                return;
            }
            case 'request/context': {
                const provider = strField(data, 'provider');
                const model = strField(data, 'model');
                if (provider === undefined || model === undefined)
                    return;
                const contextWindow = numField(data, 'contextWindow');
                state.context = contextWindow === undefined ? { provider, model } : { provider, model, contextWindow };
                return;
            }
            case 'assistant/message': {
                this.#onAttempt(state, sessionKey, type, seq, time, data, options?.reasoningSignal);
                return;
            }
            case 'assistant/attempt': {
                this.#onAttempt(state, sessionKey, type, seq, time, data, options?.reasoningSignal);
                return;
            }
            case 'llm/retry': {
                const turn = numField(data, 'turn');
                const step = numField(data, 'step');
                if (turn === undefined || step === undefined)
                    return;
                const retry = numField(data, 'retry') ?? 0;
                const failure = readFailure(data.failure);
                state.retry.set(`${turn}:${step}`, failure === undefined ? { retry } : { retry, pendingFailure: failure });
                return;
            }
            case 'turn/end': {
                this.#onTurnEnd(state, sessionKey, time, data);
                return;
            }
            default:
                // `llm/retry-started` 等其余事件：只登记 seq（幂等），不做任何投影。
                return;
        }
    }
    /** 会话状态取用/创建（超过 512 个按最久未活动淘汰）。 */
    #session(key, now) {
        const existing = this.#sessions.get(key);
        if (existing !== undefined) {
            existing.lastActive = now;
            return existing;
        }
        if (this.#sessions.size >= MAX_SESSIONS)
            this.#evictOldestSession();
        const state = {
            key,
            stepStartedAt: new Map(),
            attempts: new Map(),
            retry: new Map(),
            attemptByTurn: new Map(),
            seenSeq: new BoundedSet(MAX_SEEN_SEQ),
            lastTurn: 0,
            startedAt: now,
            lastActive: now,
        };
        this.#sessions.set(key, state);
        return state;
    }
    /** 淘汰最久未活动的会话。 */
    #evictOldestSession() {
        let oldestKey;
        let oldestAt = Number.POSITIVE_INFINITY;
        for (const [key, state] of this.#sessions) {
            if (state.lastActive < oldestAt) {
                oldestAt = state.lastActive;
                oldestKey = key;
            }
        }
        if (oldestKey !== undefined) {
            this.#sessions.delete(oldestKey);
            this.#sessionEvictions += 1;
        }
    }
    /** `request/header`：记下 route 解析所需的字面量。 */
    #onHeader(state, data) {
        const header = asRecord(data.header);
        const config = asRecord(header?.config);
        const provider = strField(config, 'provider');
        if (provider === undefined)
            return;
        const model = strField(config, 'model');
        const reasoningEffort = strField(config, 'reasoningEffort');
        const adapterDefaults = asRecord(header?.adapterDefaults);
        const explicitMaxTokens = numField(config, 'maxTokens');
        state.header = {
            provider,
            ...(model === undefined ? {} : { model }),
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            adapterReasoningDefault: adapterDefaults?.reasoningEffort === true,
            ...(explicitMaxTokens === undefined ? {} : { explicitMaxTokens }),
        };
    }
    /** 解析当前会话的 RouteKey（只用最近一次 request/header）。 */
    #resolveRoute(state) {
        const header = state.header;
        const provider = header?.provider ?? 'unknown';
        const model = header?.model ?? '';
        const modelVersionKnown = model.length > 0;
        // 本机没有端点字段，用 provider 名代替，并恒写 endpointKnown:false。
        const endpointId = provider;
        const protocol = protocolForProvider(provider);
        const reasoningEffort = header?.reasoningEffort ?? (header?.adapterReasoningDefault === true ? 'adapter-default' : 'default');
        const routeKey = this.#deps.pseudonymizer.route(provider, endpointId, modelVersionKnown ? model : 'unknown', reasoningEffort, protocol);
        return { routeKey, provider, model, endpointId, endpointKnown: false, modelVersionKnown, protocol, reasoningEffort };
    }
    /** `assistant/message` / `assistant/attempt`：每次真实 attempt 一条 usage 记录。 */
    #onAttempt(state, sessionKey, eventType, seq, time, data, precomputedSignal) {
        const turn = numField(data, 'turn');
        const step = numField(data, 'step');
        if (turn === undefined || step === undefined)
            return;
        const key = `${turn}:${step}`;
        const attempt = (state.attempts.get(key) ?? 0) + 1;
        state.attempts.set(key, attempt);
        const scan = scanStream(data.stream);
        const messageUsage = eventType === 'assistant/message' ? readUsageBuckets(data.usage) : undefined;
        // V0.3：不再用 `messageUsage ?? scan.usage` 遮住缺失字段——同 attempt 同口径时才用
        // 流内快照补 reasoningTokens；冲突则保留账面字段并留诊断。
        const merged = mergeUsage(messageUsage, scan.usage);
        const usageSource = merged.usage === undefined ? 'none' : messageUsage !== undefined ? 'message' : 'stream';
        const usage = merged.usage;
        const interrupted = data.interrupted === true ? true : undefined;
        const failure = readAttemptFailure(data);
        // 隐私：结构化失败里的 requestId 是原始请求标识，必须先 HMAC 再进 UsageRecord。
        const projectedFailure = failure === undefined ? undefined : {
            code: failure.code,
            ...(failure.status === undefined ? {} : { status: failure.status }),
            ...(failure.requestId === undefined
                ? {}
                : { requestId: this.#deps.pseudonymizer.requestId(failure.requestId) }),
        };
        // V0.3：以可信 Usage 为先（显式 0 有效），缺失且 Proxy 已开启时才本地计数；
        // 口径冲突的 attempt 不作为有效 Reasoning 样本。
        const reasoningSignal = precomputedSignal ?? this.#reasoningSignalOf(usage, data.stream, merged.conflict);
        // retryIndex / afterFailureCode 来自"刚发生的 llm/retry"；失败信息被下一条消费一次。
        const retry = state.retry.get(key);
        const retryIndex = retry?.retry ?? 0;
        const afterFailureCode = retry?.pendingFailure?.code;
        if (retry !== undefined)
            retry.pendingFailure = undefined;
        const route = this.#resolveRoute(state);
        const startedAt = state.stepStartedAt.get(key);
        const record = projectUsageRecord({
            t: time,
            seq,
            eventType,
            route,
            sessionKey,
            turn,
            step,
            attempt,
            usageSource,
            ...(usage !== undefined ? { usage } : {}),
            ...(merged.conflict === undefined ? {} : { usageConflict: merged.conflict }),
            ...(scan.finishReason !== undefined ? { finishReason: scan.finishReason } : {}),
            ...(interrupted === true ? { interrupted } : {}),
            ...(startedAt !== undefined ? { latencyMs: Math.max(0, time - startedAt) } : {}),
            retryIndex,
            ...(afterFailureCode !== undefined ? { afterFailureCode } : {}),
            ...(projectedFailure !== undefined ? { failure: projectedFailure } : {}),
        });
        state.attemptByTurn.set(turn, { step, seq });
        this.#trackRoute(route, record.t, record.verdict);
        this.#trackReasoning(route, reasoningSignal, time);
        this.#trackCapability(route, record);
        this.#deps.emit(record);
        this.#emitSample(state, sessionKey, seq, time, step, attempt, record, reasoningSignal);
    }
    /**
     * 选择本次 attempt 的 Reasoning 测量（V0.3 双轨）。
     *
     * 优先级：**可信 Usage 的 `reasoningTokens`（显式 0 有效）→ Proxy（已开启时）
     * → unavailable**。Usage 缺这个字段不代表"0"，所以绝不用 output 冒充。
     */
    #reasoningSignalOf(usage, stream, conflict) {
        if (conflict !== undefined)
            return { source: 'unavailable', reason: 'USAGE_SCOPE_CONFLICT' };
        const reasoningTokens = usage?.reasoningTokens;
        if (typeof reasoningTokens === 'number' && Number.isFinite(reasoningTokens) && reasoningTokens >= 0) {
            return {
                source: 'usage',
                value: reasoningTokens,
                unit: 'tokens',
                measurementVersion: REASONING_MEASUREMENT_VERSION,
            };
        }
        if (this.#deps.reasoningProxyEnabled !== true) {
            return { source: 'unavailable', reason: 'PROXY_DISABLED' };
        }
        return proxySignalFromStream(stream);
    }
    /**
       * 产出一个 L0 模型信号样本（规格 §二-4）。
       *
       * 三条铁律：
       *   1. `reasoningTokens` **只在真的存在时**赋值。本机两个适配器都不填该字段，
       *      所以本机永远不写这个键 —— 绝不拿 `outputTokens` 冒充（伪造信号比没信号更糟）。
       *   2. `inputTokens` 缺失时传 `undefined`，让上下文桶落到 `'unknown'`，不填 0。
       *   3. `explicitMaxTokens` 只取 header 里真的给出过的值，不用 adapterDefaults 物化值。
       *
       * 排除原因按"最具体的证据优先"判定，顺序见 `excludeReasonOf`。
       */
    #emitSample(state, sessionKey, seq, time, step, attempt, record, reasoningSignal) {
        const sink = this.#deps.onSample;
        if (sink === undefined)
            return;
        const buckets = record.normalized;
        const header = state.header;
        // 阶段推断：本轮第一步的首次尝试 = 首步；重试 = 轮次中段；其余 = 工具后续步骤。
        const phase = attempt > 1 ? 'mid-turn' : step <= 1 ? 'first-step' : 'tool-followup';
        const sample = {
            id: `${sessionKey}:${String(seq)}`,
            at: time,
            group: {
                routeKey: record.routeKey,
                thinking: header?.reasoningEffort ?? (header?.adapterReasoningDefault === true ? 'adapter-default' : 'default'),
                contextBucket: contextBucketOf(buckets?.inputTokens),
                phase,
            },
            ...(buckets?.outputTokens === undefined ? {} : { outputTokens: buckets.outputTokens }),
            ...(header?.explicitMaxTokens === undefined ? {} : { explicitMaxTokens: header.explicitMaxTokens }),
            ...(record.finishReason === undefined ? {} : { finishReason: record.finishReason }),
        };
        // V0.3：只有 usage / proxy 才写测量；unavailable 的样本不带测量（不伪造、不回落 0）。
        if (reasoningSignal !== undefined && reasoningSignal.source !== 'unavailable') {
            sample.measurement = {
                source: reasoningSignal.source,
                unit: reasoningSignal.unit,
                value: reasoningSignal.value,
                measurementVersion: reasoningSignal.measurementVersion,
            };
        }
        const excludeReason = excludeReasonOf(record, buckets);
        if (excludeReason !== undefined)
            sample.excludeReason = excludeReason;
        try {
            sink(sample);
        }
        catch {
            // 信号检测的异常绝不污染事件链；由 index 的 observeError 兜底统计。
        }
    }
    /** `turn/end`：把 error/aborted 归因到该 turn 最后一条 attempt（写 audit，不改 telemetry）。 */
    #onTurnEnd(state, sessionKey, time, data) {
        const turn = numField(data, 'turn');
        if (turn === undefined)
            return;
        const reason = asRecord(data.reason);
        const kind = strField(reason, 'kind');
        if (kind !== 'error' && kind !== 'aborted')
            return;
        const last = state.attemptByTurn.get(turn);
        // 没有 attempt 就没有归因目标（`assistant/attempt` 本身不带 failure）。
        if (last === undefined)
            return;
        const failure = readFailure(reason?.error);
        const record = {
            kind: kind === 'error' ? 'error-attribution' : 'abort-attribution',
            v: 1,
            t: time,
            session: sessionKey,
            turn,
            step: last.step,
            seq: last.seq,
        };
        if (failure !== undefined) {
            record.errorClass = failure.code;
            if (failure.status !== undefined)
                record.errorStatus = failure.status;
            if (failure.requestId !== undefined)
                record.requestId = this.#deps.pseudonymizer.requestId(failure.requestId);
        }
        this.#deps.emit(record);
    }
    /** 维护 route 统计（有界，只用于 status）。 */
    #trackRoute(route, t, verdict) {
        let entry = this.#routes.get(route.routeKey);
        if (entry === undefined) {
            if (this.#routes.size >= MAX_ROUTES)
                this.#evictOldestRoute();
            entry = {
                routeKey: route.routeKey,
                provider: route.provider,
                model: route.model,
                endpointId: route.endpointId,
                endpointKnown: route.endpointKnown,
                modelVersionKnown: route.modelVersionKnown,
                protocol: route.protocol,
                reasoningEffort: route.reasoningEffort,
                attempts: 0,
                lastVerdict: 'no-usage',
                lastSeen: 0,
                reasoning: { usage: 0, proxy: 0, proxyZero: 0, unavailable: 0 },
                capability: { providerRequestIdObservations: 0 },
            };
            this.#routes.set(route.routeKey, entry);
        }
        entry.attempts += 1;
        entry.lastVerdict = verdict;
        entry.lastSeen = t;
    }
    /** 维护单路由的 Reasoning 测量观测计数（Phase 4 按路由能力状态用）。 */
    #trackReasoning(route, signal, at) {
        const entry = this.#routes.get(route.routeKey);
        if (entry === undefined)
            return;
        const stats = entry.reasoning;
        if (signal.source === 'usage') {
            stats.usage += 1;
        }
        else if (signal.source === 'proxy') {
            stats.proxy += 1;
            if (signal.value === 0)
                stats.proxyZero += 1;
        }
        else {
            stats.unavailable += 1;
            stats.lastUnavailableReason = signal.reason;
        }
        stats.lastSource = signal.source;
        stats.lastAt = at;
    }
    /** 维护单路由能力观测（只记"见过/没见过"，不保存 ID 或正文）。 */
    #trackCapability(route, record) {
        const entry = this.#routes.get(route.routeKey);
        if (entry === undefined)
            return;
        if (record.requestId !== undefined)
            entry.capability.providerRequestIdObservations += 1;
    }
    /** 淘汰最久未见过的 route 统计。 */
    #evictOldestRoute() {
        let oldestKey;
        let oldestAt = Number.POSITIVE_INFINITY;
        for (const [key, entry] of this.#routes) {
            if (entry.lastSeen < oldestAt) {
                oldestAt = entry.lastSeen;
                oldestKey = key;
            }
        }
        if (oldestKey !== undefined) {
            this.#routes.delete(oldestKey);
            this.#routeEvictions += 1;
        }
    }
}
