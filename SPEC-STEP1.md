# MQG V1 · Step 1 实现规格：L0 入口与脱敏 telemetry

## 0. 你的任务边界

在已存在的工作区 `<repo>` 内实现 **Step 1 全部内容**并跑通本地测试与类型检查。**不要** `git add`/`commit`/`push`（由主代理提交）。**不要**安装到 DSH profile、不要改 `<DSH_HOME>\.dsh` 下任何东西、不要联网发模型请求。

Step 1 范围（严格）：
1. L0 入口：监听 `session/event`，被动采集每次模型 attempt 的最终用量与结构化错误类，**零额外网络请求**。
2. 脱敏 telemetry：白名单投影写入 `telemetry.jsonl`，绝不落 Prompt 正文 / reasoning 原文 / 工具参数正文 / 自由文本错误。
3. JSONL 追加写入器（串行化 + 跨进程文件锁 + 末尾半行修复）。
4. 最小可用的 `/mqg status` 命令与 `mqg_status` 只读工具（内容可以很简单）。
5. 测试覆盖：重复流式快照、缓存桶、不同 attempt、取消、缺字段。

**不在 Step 1 范围**（不要实现，留出接口即可）：工具轨迹（Step 2）、状态机/预算/重放/清理（Step 3）、门禁（Step 4）、探针题库与调度（Step 5）、真实 Provider（Step 6）。`src/gate.ts`、`src/probe.ts` 本阶段**不要创建**。

## 1. 已有脚手架（不要重建）

```
dsh-model-quality-guard/
  package.json      # type:module, main=./lib/index.js, scripts: build/check/test
  tsconfig.json     # NodeNext, strict, rootDir=src, outDir=lib, include src/**/*.ts
  .gitignore
  node_modules/     # 已装 typescript@5.9.3、@types/node、@deepseek-ai/dsh-atomic-write@0.2.2-rc.5
```

需要你补一个 `tsconfig.test.json`（见 §7）。

## 2. 本机已核实的 DSH 契约（照此写，不要去猜）

环境：DSH `0.2.2-rc.5` Desktop 打包版。**打包版 `lib/types/` 只有 `.js` 没有 `.d.ts`**，所以本插件**不 import 任何 DSH 包的类型**（那属于私有导入，规格禁止）。我们自己在 `src/types.ts` 里写**结构化本地类型**，字段以本文件为准。运行时唯一真实导入的第三方包是 `@deepseek-ai/dsh-atomic-write`（导出 `withFileLock`，签名见 §5）。

### 2.1 事件与类型

`SessionEvent` 信封（源码 `dsh-session/src/types.ts:506-529`）：
```ts
interface SessionEvent<T> { type: T; seq: number; time: number; data: SessionEventData[T] }
```
- `seq` 单调递增、会话内唯一，**这就是幂等去重的权威键**。
- `time` 是 Unix epoch 毫秒，用它算延迟，不要用 Date.now()。

`session/event` 监听签名（`dsh-session`，mode=emit，提交后发布）：
```ts
'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
```

需要消费的事件（`dsh-session/src/types.ts:287-436`）：
```ts
'turn/start':   { turn: number }
'turn/end':     { turn: number; reason: TurnEndReason }
'step/start':   { turn: number; step: number }
'step/end':     { turn: number; step: number }
'request/header': { header: EpochHeader; reason: 'initial'|'resume'|'change'|'series'; startsSeries?: true }
'request/context': RequestContext
'assistant/message': {
  turn: number; step: number;
  message: AssistantMessage;          // 不读正文，只可能用到 message.source.{provider,model}
  stream: AssistantStreamRecord[];
  usage?: TokenUsage;
  interrupted?: true;
}
'assistant/attempt': { turn: number; step: number; stream: AssistantStreamRecord[] }
'llm/retry': {
  retryId: string; turn: number; step: number; provider: string;
  mode: 'normal'|'always'; policyKey: string; retry: number;
  maxRetries?: number; delayMs: number; failure: LlmFailure;
}
'llm/retry-started': { retryId: string; turn: number; step: number; retry: number }
```

```ts
interface EpochHeader {                                // types.ts:246-257
  config: { provider: string; model: string; reasoningEffort?: string; temperature?: number; maxTokens?: number; stop?: string[] }
  adapterDefaults?: { reasoningEffort?: true; maxTokens?: true }
  tools?: unknown[]
}
interface RequestContext { provider: string; model: string; contextWindow?: number; systemPromptUpdate?: string }  // types.ts:260-269
interface TokenUsage {                                 // dsh-llm
  inputTokens: number; outputTokens: number; totalTokens?: number
  cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number
}
interface LlmFailure {
  message: string; code: string; status?: number
  providerRetryAfterMs?: number; requestId?: string
}
type TurnEndReason = { kind: 'stop'|'max-tokens'|'tool-calls'|'aborted'|'error'|'cancelled'|...; error?: LlmFailure; [k: string]: unknown }
```
> `TurnEndReason` 的 `error` 字段**只在 `kind:'error'` 时存在**；其他 variant 可能没有。类型里把它写宽松（可选），实现里先判 `kind==='error'` 再取。

`AssistantStreamRecord` 有 4 种；**只有第 4 种 `chunk` 里才有 usage**（源码 `dsh-llm/lib/types/assistant-stream.js:102-107`）：
```ts
type AssistantStreamRecord =
  | { type: 'text-chunks'; time: number; text: string }
  | { type: 'reasoning-chunks'; time: number; text: string }
  | { type: 'tool-call-chunks'; time: number; id: string; name?: string; argumentsChunks: string[] }
  | { type: 'chunk'; time: number; chunk: StreamChunk }

type StreamChunk =
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: { kind: string }; replayState?: unknown }
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'block-end'; index: number; block: unknown }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
```
> **注意**：`text-chunks` / `reasoning-chunks` / `text-delta` / `reasoning-delta` 里有模型正文。**只允许读 `type==='usage'` 和 `type==='finish'`，其他分支一律不读其内容字段**（类型里可以声明，但代码不得访问、不得落盘）。

### 2.2 语义事实（已核实，照此实现，不要重新发明）

1. **usage 每 attempt 最多一次，且在 finish 之前**；组装器是 **last-wins**（`dsh-llm/lib/types/assembler.js:73-76`）。**禁止对 stream 里的 usage 求和。**
2. 持久化的 `stream` **逐条保留**每个 usage chunk；`assistant/message.usage` 是最终权威。取值优先级：`data.usage`（若存在）＞ `stream` 里**最后一个** `usage` chunk ＞ 无。
3. `assistant/attempt` **没有** `usage` 顶层字段，只能从 `stream` 取。
4. 失败/重试的结构化错误：**重试路径**在 `llm/retry.failure`（`code` / `status` / `requestId`）；**未重试即终止**只在 `turn/end.data.reason.error`。两处都要接。
5. 每次重试 = **新的真实网络 attempt** = 新一条 `assistant/message` 或 `assistant/attempt`，两者在同一个 `(turn, step)` 内可能多条。
6. `interrupted: true` 的 `assistant/message` = 用户取消但有可见前缀 → 记一笔，但**不得计为能力样本**。
7. `inputTokens` 语义：**已扣除 cache**（DeepSeek 的 `prompt_tokens` 在适配器内减掉 cache 命中）。所以正确关系是
   `expectedTotal = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`。
8. `reasoningTokens`：本机两个适配器**都不赋值**，实际恒 `undefined`。要能区分"字段缺失"与"值为 0"。
9. **raw usage 不可得**（适配器丢弃原始字段）→ 每条 route 记一次 `RAW_USAGE_UNAVAILABLE` 能力标记。
10. 延迟：`step/start.time` → attempt 事件 `time`。

## 3. 必须实现的行为

### 3.1 脱敏与白名单

`src/redact.ts`（新增文件）：

- `pseudonym(kind: string, raw: string): string` → `HMAC-SHA256(hashKey, kind + '\0' + raw)` 取前 12 个 hex。
- `hashKey`：32 字节随机，持久化在 `state.jsonl` 的第一条 `{kind:'meta', v:1, hashKey: <base64>}` 记录里；不存在则生成并写入。
- `shortId(raw)` = `pseudonym('id', raw)`；`argsDigest(canonicalString)` = `pseudonym('args', canonicalString)`。
- **禁止**任何函数返回可逆的原始值。**禁止**把 `hashKey` 写进 `telemetry.jsonl` / `audit.jsonl`。

白名单投影（`src/observe.ts` 里的 `projectUsageRecord()`）：只有 §4 列出的字段能进 telemetry。**用显式字面量对象构造每条记录**，不要 `{...spread}` 一个来源对象（防字段泄漏）。

### 3.2 RouteKey

```
routeKeyInput = [provider, endpointId, modelVersion, reasoningEffort ?? 'default', protocol]
routeKey      = pseudonym('route', routeKeyInput.join('\0'))   // 16 hex
```
- `provider`：来自最近一次 `request/header.data.header.config.provider`；缺失则 `'unknown'`。
- `endpointId`：本机**没有**端点字段（已核实），用 provider 名代替，并在记录里写 `endpointKnown: false`。
- `modelVersion`：`request/header.header.config.model`；缺失 → `'unknown'` 且 `modelVersionKnown: false`。**不能用别名假定版本相同**——我们只记录字面量。
- `reasoningEffort`：`header.config.reasoningEffort`，缺失时若 `adapterDefaults.reasoningEffort===true` 记 `'adapter-default'`，否则 `'default'`。
- `protocol`：由 provider 名静态映射到协议族（`anthropic-messages` / `openai-completions`）。只列**公开产品**的 provider id，未知一律 `'unknown'`，不做猜测；映射表见 `observe.ts` 的 `PROVIDER_PROTOCOL` 常量，需要时在那里补。

### 3.3 采集状态（有界）

按 `sessionKey = pseudonym('session', session.id)` 维护，最多 **512** 个会话（超出按最久未活动淘汰）。每个会话：

```ts
{
  header?: { provider: string; model: string; reasoningEffort?: string; adapterReasoningDefault: boolean }
  context?: { provider: string; model: string; contextWindow?: number }
  stepStartedAt: Map<`${turn}:${step}`, number>
  attempts: Map<`${turn}:${step}`, { count: number; lastIndex: number }>   // attempt 序号
  retry: Map<`${turn}:${step}`, { retryId: string; retry: number }>
  lastTurn: number
  seenSeq: 有界集合（最多 4096 个 seq，超出丢最旧）
  startedAt: number
}
```

- **幂等**：`seenSeq` 已有该 `event.seq` → 直接 return，不产生任何记录。这是"同一真实 attempt 的重复事件幂等"的实现方式。
- **attempt 序号**：每处理一条 `assistant/message`/`assistant/attempt`，对应 `(turn,step)` 的 `count++`，本条的 `attempt` = 递增后的值（从 1 开始）。
- **重试标记**：`llm/retry` 时把 `{retryId, retry}` 记到该 `(turn,step)`；下一条 attempt 记录带 `retryIndex = retry`（来自刚发生的 retry），上一条记录补 `retryAfterCode`（若已写出则不改记录，只在**新**记录里带 `afterFailureCode`）。简化规则：**每条 attempt 记录带 `retryIndex`（0 = 首次，>0 = 第 n 次重试）与 `afterFailureCode`（触发本次重试的 `LlmFailure.code`，首次为 undefined）。**

### 3.4 每条 attempt 生成一条 usage 记录

```ts
interface UsageRecord {
  kind: 'usage'
  v: 1
  t: number                    // 事件 time
  routeKey: string
  session: string              // pseudonym('session', session.id)
  agent: string                // 本机 agent 与 session 1:1，取同一个 pseudonym，注释说明
  turn: number
  step: number
  attempt: number              // 1-based
  seq: number                  // 该 durable 事件的 seq
  eventType: 'assistant/message' | 'assistant/attempt'
  provider?: string            // routeKeyInput 里的 provider 字面量（非密钥，可明文）
  model?: string               // 请求模型字面量
  endpointKnown: boolean
  modelVersionKnown: boolean
  protocol: Protocol
  finishReason?: string        // 'stop'|'tool-calls'|'max-tokens'|'aborted'|'error'（来自 stream 的 finish chunk）
  interrupted?: true
  usageSource: 'message' | 'stream' | 'none'
  normalized?: {               // 各字段可能缺失；缺失就省略键
    inputTokens: number
    outputTokens: number
    totalTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    reasoningTokens?: number
  }
  latencyMs?: number
  errorClass?: string          // LlmFailure.code
  errorStatus?: number
  requestId?: string           // pseudonym('request', LlmFailure.requestId)
  retryIndex: number
  afterFailureCode?: string
  verdict: 'consistent' | 'disagrees' | 'unverifiable' | 'no-usage'
  checks: string[]             // 见 §3.5，排序稳定
  countsAsCapabilitySample: boolean
}
```

**判定规则（务必按序实现）：**

- `usageSource`：`data.usage` 存在 → `'message'`；否则 stream 里找到最后一个 usage chunk → `'stream'`；否则 `'none'`。
- `usageSource === 'none'` → `verdict:'no-usage'`，无 `normalized`，`countsAsCapabilitySample:false`。
- `checks` 依次追加（去重、稳定排序）：
  - `RAW_USAGE_UNAVAILABLE`：恒追加（本机事实）。
  - `NEGATIVE_VALUE`：任一桶 < 0。
  - `REASONING_GT_OUTPUT`：`reasoningTokens !== undefined && outputTokens !== undefined && reasoningTokens > outputTokens`。
  - `REASONING_ABSENT`：`reasoningTokens === undefined`（**不是** 0）。
  - `TOTAL_DISAGREES`：`totalTokens !== undefined` 且四个桶都存在 且 `totalTokens !== input+output+cacheRead+cacheWrite`（`cacheRead`/`cacheWrite` 缺省按 0 参与计算，但此时不算"都存在"，只追加 `TOTAL_UNVERIFIED`）。
  - `TOTAL_UNVERIFIED`：`totalTokens === undefined` 或 四个桶有一个以上缺失。
  - `ZERO_OUTPUT`：`outputTokens === 0`。
  - `FAILED_ATTEMPT`：`errorClass !== undefined`。
  - `INTERRUPTED`：`interrupted === true`。
- `verdict`：有 `NEGATIVE_VALUE` → `'disagrees'`；否则有 `TOTAL_DISAGREES` → `'disagrees'`；否则有 `TOTAL_UNVERIFIED` 或 `RAW_USAGE_UNAVAILABLE` → `'unverifiable'`；否则 `'consistent'`。
- `countsAsCapabilitySample`：`true` 仅当 ①`usageSource!=='none'` ②无 `errorClass` ③`interrupted!==true` ④`outputTokens>0`。其余一律 `false`。

### 3.5 错误类归属

- 收到 `llm/retry`：把 `failure.code` / `failure.status` / `failure.requestId` 存到该 `(turn,step)` 的 `pendingRetry` 里，供**下一条** attempt 记录填 `afterFailureCode`；同时给**上一条已写记录**不做事后修改（append-only）。
- 收到 `turn/end` 且 `reason.kind==='error'`：给该 `turn` **最后一条** attempt 记录补一个**新的** `audit.jsonl` 记录 `{kind:'error-attribution', v:1, t, session, turn, step, seq, errorClass, errorStatus, requestId?}`，因为 `assistant/attempt` 本身不带 failure。**不要**改写 telemetry 行。
- 收到 `turn/end` 且 `reason.kind==='aborted'`：同上但 `kind:'abort-attribution'`。

### 3.6 JSONL 存储（`src/state.ts`）

只允许三个长期文件，位于 `storeDir`：
```
telemetry.jsonl   L0 白名单数据
audit.jsonl       探针、预算、脱敏建议（Step 1 只写 repair/attribution 记录）
state.jsonl       状态转换与门禁审计；Step 1 只写 meta（hashKey）与 store 版本
```
`storeDir` 解析：配置 `storeDir` 非空则用之；否则 `$DSH_HOME/model-quality-guard`；`$DSH_HOME` 缺省 `path.join(os.homedir(), '.dsh')`。**不要**写进 `~/.dsh/storages`（那是 storage 后端目录，有 unit 冲突风险，已核实无 append API）。

```ts
export class JsonlFile {
  constructor(file: string)                       // 不触盘
  async open(): Promise<{ repairs: Repair[]; corruptAt?: number }>   // 建目录、尾部半行修复、扫描中间损坏
  async append(record: unknown): Promise<void>    // 串行 + 跨进程锁 + 追加
  async readAll(): Promise<{ records: unknown[]; corruptAt?: number }>
  get file(): string
}
```

硬要求：
- **串行化**：类内部用一个 `Promise` 链（`this.chain = this.chain.then(op)`），保证同进程内不并发写。
- **跨进程互斥**：`append` 内部用 `withFileLock(this.file, async () => { ... })`。**注意 `withFileLock` 要求父目录已存在**，先 `mkdir`。
- **追加**用 `fs.promises.appendFile(this.file, JSON.stringify(record) + '\n', { encoding: 'utf8' })`；**不要**用 `writeFileAtomic`（那是整文件替换，会丢并发追加）。
- **末尾半行修复**（`open()` 内，必须在锁内）：读全文；若末尾无 `\n` 且文件非空，找到最后一个 `\n`，把其后的残片：
  - 写一条 `{kind:'tail-repair', v:1, t, bytes, sha256, previewLength}` 到**同一个文件**（先补 `\n` 再追加该记录）——或更简单：补一个 `\n`（把残片单独成行，后续 `readAll` 会把它当损坏行报告，`corruptAt` 标记为"尾行"），**并把残片的 `sha256` 与字节数报告给调用方**。选这条更简单的路，注释说明。
  - 修复后允许继续追加。
- **中间损坏**：`readAll()` 中出现 `JSON.parse` 失败且**不是最后一行** → 返回 `corruptAt`（行号）。调用方（Step 3）据此把受影响状态标为不可用；Step 1 只需把它报告到 status 与 `audit.jsonl` 的 `{kind:'corrupt', v:1, t, line}`。
- 权限：文件 `0o600`、目录 `0o700`（`fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })`、`appendFile(..., { mode: 0o600 })`）。
- 单条记录上限：`JSON.stringify` 后 > 8 KiB 直接拒绝并抛错（防意外巨型记录）。

### 3.7 插件入口（`src/index.ts`，约 70–110 行）

```ts
export const name = 'dsh-model-quality-guard'
export const inject = ['commands', 'tools']          // 只用这两个；其余用 ctx.get() 可选探测
export function apply(ctx: Ctx): void
```
- 配置：`export interface Config` + 手动解析（**不要**依赖 schemastery）。默认值按规格 §五-5：
  ```
  maxRoutineRequestsPerDay: 12, maxProbeInputTokens: 1500, maxProbeOutputTokens: 512,
  maxOfficialCostPerDayUSD: 0.05, maxOfficialCostPerMonthUSD: 1.00,
  maxGoAuditAllowancePercent: 1, minRemainingGoAllowancePercent: 20,
  allowExtraUsage: false, allowPaidFallback: false,
  enabled: true, storeDir: '', activeAuditEnabled: false
  ```
  Step 1 只用到 `enabled` / `storeDir` / `activeAuditEnabled`，其余原样保存以便 Step 3 使用。数字型做范围钳制，非法值回落默认。
- `apply` 里：创建 store → `void store.open()`（失败不影响插件装载，但 `status` 要报告 `storeReady:false` 与错误类）→ `ctx.on('session/event', ...)` → 注册命令 → 注册工具。
- 注册命令（**只有一个**根命令）：
  ```ts
  ctx.commands.register({
    name: 'mqg',
    description: 'DSH Model Quality Guard：查看路由状态、手动检测、授权一次高危操作',
    input: { hint: 'status | check [1|2|3] | unlock <id>' },
    handler: invocation => handleCommand(invocation),
  })
  ```
  handler 必须返回 `{kind:'success', text}` 或 `{kind:'error', text}`（类型见 §2，不要抛异常）。`invocation.agent` 是活 Agent，`invocation.rawInput` 是原始字符串。
  Step 1 支持：`status`（完整输出）、其余子命令返回 `{kind:'error', text:'该子命令尚未在 Step 1 实现'}`。
- 注册工具 `mqg_status`：只读，`parameters: { type:'object', properties:{}, additionalProperties:false }`，返回当前路由摘要 JSON 字符串。**不得**触发调度、联网、授权、预算变动或状态变更。
- `status` 输出必须包含（中文，纯文本，稳定顺序）：
  - `enabled` / `storeReady` / `activeAuditEnabled`
  - `operator: unverified`：**必须显式存在**，并附一句说明「本机无法证明命令来自有权操作该会话的用户」。
  - `authorization: none`（Step 1 未实现授权）
  - `storeDir` 与三个文件的记录条数、`repairs` 计数、`corrupt` 状态
  - 已观测 route 数、每个 route 的 `routeKey` 前 12 位 + provider + model + 尝试数 + 最近一次 verdict
  - `capabilities` 段落：`rawUsage: 'unavailable'`、`reasoningField: 'never-populated-by-adapters'`、`providerRequestId: 'failure-path-only'`、`goChannel: 'not-configured'`
- 卸载/重载：所有注册必须通过 `ctx.on` / `ctx.commands.register`（返回 disposer 被 Cordis 自动收）；`apply` 里额外用 `ctx.effect(() => () => { /* flush + release */ })` 保证退出时 flush 队列。**内存中的一次性授权与探针状态不得持久化**（Step 1 尚无，写注释留待 Step 4）。

### 3.8 写入策略

- `session/event` 是热路径。**禁止**在监听器里 `await` 磁盘写。做法：`observe.ts` 只做纯计算，把记录 push 进一个有界队列（上限 256），由 `index.ts` 里的 drain 循环（微任务 + `setTimeout(0)` 节流）批量 `append`。
- 队列溢出：丢弃最旧并累计 `droppedRecords` 计数，`status` 里报告。**禁止**无界增长。
- 写失败：记 `storeErrorClass`，`status` 报告；**不得**抛出到事件链上（会污染宿主）。

## 4. 记录类型清单（`src/types.ts`）

必须导出这些类型（名字可微调，字段不可少）：
- `TokenUsage`、`LlmFailure`、`EpochHeader`、`RequestContext`、`AssistantStreamRecord`、`StreamChunk`、`TurnEndReason`
- `SessionEvent`（`{type,seq,time,data}`，`data` 用 `Record<string, unknown>` 收口 + 各事件的具体接口）
- 上面 §3.4 的 `UsageRecord`、§3.5 的 `ErrorAttribution`、§3.6 的 `Repair`、`TelemetryMeta`
- `Protocol = 'anthropic-messages' | 'openai-completions' | 'unknown'`
- `MqgConfig`（§3.7 的解析结果）
- 一个最小 `Ctx` 接口，只声明用到的成员：
  ```ts
  export interface Ctx {
    on(event: string, listener: (...args: any[]) => void): () => void
    effect(fn: () => (() => void) | void): () => void
    get(service: string): unknown
    commands: { register(definition: CommandDefinition): () => void }
    tools: { register(definition: ToolDefinition, options?: unknown): () => void }
  }
  ```
  用 `any` 会触发 `noUnusedLocals`/lint 之外的问题不大，但请在注释里说明「这是本机核实的结构副本，不 import DSH 私有类型」。

## 5. `@deepseek-ai/dsh-atomic-write` 的真实签名（已核实，直接用）

```ts
export declare function withFileLock<T>(filename: string, operation: () => Promise<T>, options?: { signal?: AbortSignal; waitMs?: number }): Promise<T>
export declare function writeFileAtomic(filename: string, content: string | Uint8Array, options: { mode: number; dirMode?: number }): Promise<void>
```
- 锁是 `<filename>.lock`（`wx` 创建），记录 holder PID，陈旧锁可被接管；**父目录必须已存在**。
- 默认 `waitMs` 未声明具体值，请显式传 `{ waitMs: 5000 }`。
- 导入方式：`import { withFileLock } from '@deepseek-ai/dsh-atomic-write'`。

## 6. 测试（`tests/fixtures.ts` + `tests/mqg.test.ts`）

用 `node:test` + `node:assert/strict`。**测试直接从 `../src/*.ts` 导入**（Node 24 原生类型剥离已实测可用，导入必须写 `.ts` 扩展名）。

`tests/fixtures.ts` 提供构造器：
```ts
export function ev(seq: number, time: number, type: string, data: unknown): SessionEvent
export const header = (provider, model, opts?) => ...
export function usageStream(...usages: TokenUsage[]): AssistantStreamRecord[]   // 每个 usage 一条 {type:'chunk', chunk:{type:'usage'}}
export const messageEvent = (turn, step, opts) => ...
export const attemptEvent = (turn, step, opts) => ...
```
**fixtures 里不得出现任何真实 Prompt 文本或用户数据**；需要正文占位时用 `'SYNTHETIC'`。

`tests/mqg.test.ts` 至少覆盖（每条一个 `test()`）：

1. **重复流式快照不重复求和**：同一 attempt 的 stream 内含 3 个 usage chunk（100→150→180），断言只产生 1 条 UsageRecord，`normalized.outputTokens === 180`（不是 430）。
2. **`assistant/message.usage` 优先于 stream**：两者都在且不同，断言取 `message` 的。
3. **同 attempt 重复事件幂等**：同一 `seq` 的 `assistant/message` 投递两次，断言只 1 条记录。
4. **不同 attempt 分别结算**：`(turn,step)` 内先 `assistant/attempt`（失败）再 `assistant/message`（成功），中间夹 `llm/retry`，断言生成 2 条记录，`attempt` 分别为 1、2，第二条 `retryIndex===1`、`afterFailureCode` 等于失败码。
5. **缓存桶**：`{inputTokens:10, cacheReadTokens:1000, cacheWriteTokens:50, outputTokens:20, totalTokens:1080}` → `verdict==='consistent'`，无 `TOTAL_DISAGREES`。
6. **total 不一致**：`totalTokens: 999` → `TOTAL_DISAGREES` 且 `verdict==='disagrees'`。
7. **缺 total**：无 `totalTokens` → `TOTAL_UNVERIFIED`、`verdict==='unverifiable'`，且记录里**不存在** `totalTokens` 键（用 `'totalTokens' in normalized === false` 断言）。
8. **reasoning 缺失 ≠ 0**：`reasoningTokens` 缺省 → `REASONING_ABSENT` 在 checks 里；`reasoningTokens: 0` → **不**含 `REASONING_ABSENT`。
9. **reasoning > output** → `REASONING_GT_OUTPUT` + `verdict==='disagrees'`。
10. **取消**：`interrupted:true` 的 message 带 usage → 记录存在、`checks` 含 `INTERRUPTED`、`countsAsCapabilitySample===false`。
11. **失败 attempt 不算能力样本**：带 `errorClass` → `FAILED_ATTEMPT`、`countsAsCapabilitySample===false`。
12. **无 usage**：`assistant/attempt` 的 stream 里没有任何 usage → `usageSource==='none'`、`verdict==='no-usage'`、无 `normalized` 键。
13. **turn/end error 归属**：先一条 attempt，再 `turn/end` `{turn, step, reason:{kind:'error', error:{code:'SERVER', message:'x'}}}`，断言 audit 收到 `error-attribution` 记录且 `errorClass==='SERVER'`。
14. **routeKey 稳定性与隔离**：同 provider/model 的两次请求 routeKey 相同；改 `reasoningEffort` 后不同；`model` 缺失时 `modelVersionKnown===false`。
15. **JSONL 末尾半行修复**：写一个临时目录，手动写入 `'{"a":1}\n{"b":2'`（无结尾换行），`open()` 后断言报告了 repair、且再 `append` 一条后 `readAll()` 能读到第 1 条、第 3 条是能解析的新记录（第 2 条残片被标记为 corrupt 或单独成行）。
16. **并发追加不丢行**：`Promise.all` 并发 `append` 50 条，断言 `readAll()` 正好 50 条且全部可解析。
17. **白名单**：构造一条含 `text-chunks`（内容 `'SECRET_PROMPT'`）的 stream，断言 `JSON.stringify(allRecords)` **不包含** `'SECRET_PROMPT'`。
18. **有界**：连续喂 600 个不同 seq 的事件，断言内存/记录数没有超过设定上限，且 `droppedRecords` 或淘汰计数被报告（按你的实现断言对应行为）。

测试必须**不依赖网络、不依赖 DSH 运行时、不写用户真实目录**（全部用 `os.tmpdir()` 下的临时目录，测试后清理）。

## 7. `tsconfig.test.json`

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "rootDir": "."
  },
  "include": ["src/**/*.ts", "tests/**/*.ts"]
}
```
并把 `package.json` 的 scripts 改成：
```json
"build": "tsc -p tsconfig.json",
"check": "tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json",
"test": "node --test tests/mqg.test.ts"
```
> 注意 `src` 内部互相导入仍用 `.js` 扩展名（NodeNext 规范，编译后可用）；`tests/` 导入 `src` 用 `.ts` 扩展名。

## 8. 其它交付物

- `cordis.patch.yml`：
  ```yaml
  - insert:
      - id: model-quality-guard
        name: dsh-model-quality-guard
        config:
          enabled: true
          activeAuditEnabled: false
          storeDir: ''
  ```
  （顶部加注释说明这是加载行，用户在 profile 里可用它调参。）
- `README.md`（中文）：安装方式、配置项表、`/mqg` 用法、状态含义、**Step 1 实际测试结果与限制清单**（必须写明：raw usage 不可得、reasoningTokens 恒缺、成功请求无 provider requestId、Go 通道未配置、操作者身份不可验证、无 schemastery Config schema）。
- 代码风格：中文注释；**不要**留 `TODO` 空实现冒充完成；每个导出的函数有简短用途注释。

## 9. 验收命令（你必须全部跑通并把输出贴进最终回复）

```
pnpm run check      # 两个 tsconfig 都零错误
pnpm run build      # 生成 lib/*.js
pnpm run test       # 18 条测试全绿
```

额外自检：
- `node -e "import('./lib/index.js').then(m=>console.log(typeof m.apply, m.name))"` 能打印 `function dsh-model-quality-guard`。
- `git status --short` 里**不应出现** `lib/`、`node_modules/`、`*.jsonl`（`.gitignore` 已覆盖）。

## 10. 汇报格式

最终回复给我：
1. 实际创建/修改的文件列表（相对路径）。
2. 三个验收命令的真实输出（可截断，但失败信息必须原样）。
3. 与规格不一致或你做了取舍的地方（逐条，说明原因）。
4. 你认为 Step 1 未覆盖、需要主代理决定的问题。