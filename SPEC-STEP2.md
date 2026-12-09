# MQG V1 · Step 2 实现规格：Coding 工具轨迹与循环检测

## 0. 边界

工作目录 `<repo>`（已有 Step 1 代码，commit `89d9ffa`，19 条测试全绿）。

**你只允许改这些文件**：
- 新建 `src/trajectory.ts`（工具轨迹 + 循环检测，纯计算）
- 新建 `tests/trajectory.test.ts`
- 追加 `src/types.ts` 末尾（不要改动已有类型）
- 修改 `src/index.ts`（把 trajectory 接进现有 `session/event` 监听器与 status）
- 修改 `README.md`（追加 Step 2 章节）

**禁止**改 `src/observe.ts`、`src/state.ts`、`src/redact.ts`（另有并行任务在改 state.ts）。
**禁止** `git add/commit/push`、禁止装包、禁止联网、禁止装到 profile。

## 1. 已有的可复用设施（直接用，别重写）

- `Pseudonymizer`（`src/redact.ts`）：`pseudonym(kind, raw, hexLen?)`、`shortId(raw)`、`argsDigest(canonical)`、`session(raw)`、`route(...)`。
- `BoundedSet`、`BoundedRecordQueue`、`MAX_QUEUE_RECORDS`（`src/observe.ts`，只读导入即可，不要改它）。
- `Observer` 已经消费了 `turn/start`、`step/start`、`step/end`、`request/header`、`assistant/*`、`llm/retry`、`turn/end`。
- `QualityGuard`（`src/index.ts`）持有 `#observer`、`#queue`（`BoundedRecordQueue<PendingRecord>`）、`scheduleDrain()`。
- 队列元素类型 `PendingRecord` 目前只有 `{target:'telemetry'|'audit', record}` 两种；你需要扩展它以支持新的记录种类。

**关键**：`src/index.ts` 的 `onSessionEvent(session, event)` 是热路径，**绝不能 await 磁盘**。你的 trajectory 也必须是纯同步计算。

## 2. 本机已核实的事件契约（照此写）

```ts
'tool/call': {
  turn: number; step: number
  callId: string        // branded ToolCallId
  name: string          // 工具名
  arguments: string     // 模型产出的**原始未解析 JSON 字符串**
}
'tool/result': {
  turn: number; step: number
  message: {
    role: 'tool'; source: { kind: 'tool'; callId: string }; toolCallId: string
    content: unknown[]; isError?: boolean
  }
  error?: { name: string; code: string; reason?: string }   // 仅 isError:true 时存在
  meta?: unknown
}
```
来源：`dsh-session/src/types.ts:364-393`（本机 0.2.2-rc.5）。

**参数校验失败的唯一可程序化标识**：`error.code === 'INVALID_ARGS'`（来自 `dsh-tools/src/schema.ts:461-471,598-602`，只有 `defineTool` 注册的工具会有；MCP/raw 工具没有）。
**证据缺失处理**：若某会话从未出现过任何 `INVALID_ARGS`，则该规则标为 `unavailable` 并在 status 报告，**不得**当作"0 次失败"。

## 3. 必须实现的行为

### 3.1 每条工具调用产生一条轨迹记录（telemetry.jsonl）

```ts
interface ToolRecord {
  kind: 'tool'
  v: 1
  t: number                 // tool/result 的 event.time
  session: string           // pseudonym('session', sessionId)
  agent: string             // 同 session（本机 1:1），注释说明
  turn: number
  step: number
  call: string              // pseudonym('id', callId)
  tool: string              // 工具名字面量（不是敏感数据）
  family: ToolFamily        // 'read' | 'write' | 'exec' | 'network' | 'other'
  mutating: boolean
  args: string              // argsDigest(规范化参数)
  target?: string           // targetDigest(规范化目标)；无法确定时省略
  targetKind?: 'path' | 'verb' | 'url' | 'name'
  status: 'ok' | 'error'
  errorClass?: string       // error.code
  durationMs?: number       // 同一 callId 的 tool/call → tool/result 时间差
}
```

- `tool/call` 到达时只登记（`callId → {t, name, argsDigest, target, turn, step}`），**不产记录**；`tool/result` 到达时才产出记录。
- `tool/call` 没有配对的 `tool/result`（取消/崩溃/未完成）→ 在 `turn/end` 时对**该 turn 内未配对**的 call 产出 `status:'error'`、`errorClass:'CALL_ABANDONED'` 的记录（有界：每次最多 32 条），随后清空。
- 幂等：同一 `callId` 的 `tool/result` 重复投递只产一条（用有界 set）。

### 3.2 family / mutating / target 的规范化（必须按此表，未知一律 other）

| 工具名 | family | mutating | target 取法 | targetKind |
|---|---|---|---|---|
| `read`、`read_image`、`glob`、`grep` | read | false | `arguments.file_path` / `path` / `pattern`（按存在顺序取其一） | path |
| `write`、`edit`、`str_replace_editor` | write | true | `arguments.file_path` / `path` | path |
| `pwsh`、`bash`、`terminal` | exec | true（见下） | `arguments.command` 的**第一个词**（按空白切分，去掉引号） | verb |
| `web_fetch` | network | false | `arguments.url` 的 scheme+host（去掉 path/query） | url |
| `web_search`、`meme-search__search` | network | false | `arguments.query`（**不要**存原文：只用于 digest） | name |
| `mqg_status` | other | false | — | — |
| 其他（含 MCP、子代理、脚本） | other | true | 无 | — |

- `exec` 的 `mutating`：默认 `true`。仅当第一个词在**只读动词白名单**内时为 `false`：
  `['ls','dir','cat','type','head','tail','echo','pwd','whoami','grep','rg','find','stat','wc','git','node','npm','pnpm','yarn','tsc','python','python3','pytest','cargo','go','make','dotnet']`
  —— 注意 `git`/`npm`/`node` 等**不在**只读白名单（它们能改状态），所以只有纯观察类动词进白名单。请把白名单写成常量并注释：这是**静态启发式，不是命令语义解析**，无法解析的一律按 `mutating:true` 处理（fail-closed）。
- 规范化：
  - path：`replace(/\\/g,'/')`、折叠重复 `/`、去尾部 `/`、`toLowerCase()`。**不解析符号链接、不做真实路径归一**（无 I/O）。
  - url：`new URL(url)` 失败则整串；取 `origin + pathname`？**不要**，只取 `protocol//host`（去掉 path 与 query，避免把敏感路径写进 digest 输入……digest 本身不可逆，但保持最小化）。
  - verb：第一个词，`toLowerCase()`，去掉首尾引号。
- 所有 `args` / `target` 都是 **HMAC digest**，绝不落原文。
- `args` 的规范化输入：`tool + '\0' + normalizedArgumentsJson`。`normalizedArgumentsJson` 用**稳定键序**（键名字典序）序列化 `arguments` 解析结果；解析失败则用原始字符串。若序列化后 > 256 KiB，取前 256 KiB 并在末尾追加 `|len=<总字节数>` 再 digest（注释说明）。

### 3.3 循环检测（四条规则 + 排除 + 可用性标注）

按 `(sessionKey, agentKey)` 隔离状态；循环窗口按 `turn` 隔离并在"已验证进展"处截断。每个会话保留有界窗口（最多 24 条最近调用），全局最多 512 个会话。

**进展（progress）定义**：一条 `status:'ok'` 且 `mutating:true` 的记录，或一条 `status:'ok'` 的 `network` 记录。只读成功**不算**进展。

**规则 1 `LOOP_REPEAT_FAILURE`**：同样的 `(tool, args, errorClass)` 连续 3 次（同一 turn 内，中间没有 progress）。

**规则 2 `LOOP_PATTERN_AB` / `LOOP_PATTERN_ABC`**：
- 在最近 6 条"合格调用"内，存在连续 3 轮 `A B A B A B`（A≠B，按 `(tool,args)` 判等）→ `LOOP_PATTERN_AB`
- 在最近 9 条内，存在连续 3 轮 `A B C A B C A B C`（A、B、C 两两不同）→ `LOOP_PATTERN_ABC`
- 期间**不得有** progress。
- 合格调用 = 排除掉 `EXCLUDED_*` 的记录（见下）。

**规则 3 `SCHEMA_FAILURE_STREAK`**：最近 10 次工具尝试中 ≥3 条 `errorClass === 'INVALID_ARGS'`。
**可用性**：若该会话**累计**从未观测到 `INVALID_ARGS`，规则标 `unavailable`（原因 `NO_VALIDATION_EVENT_SOURCE`），并在 audit 写一条 `tool-rule-status`。

**规则 4a `REPEAT_EDIT_FAILURE`**：同一 `target` 连续 3 次 `write`/`edit` 失败（`status:'error'`），中间没有该 target 的成功修改，也没有新的只读证据（对该 target 的成功 `read`）。
**规则 4b `SAME_ERROR_NO_ADJUST`**：同一 `errorClass` 连续 3 次（跨工具也算），中间没有 progress。

**排除（EXCLUDED_*）**——这些记录**不进**循环窗口，但要在统计里计数并能在 status 显示：
- `EXCLUDED_READ_AFTER_WRITE`：`write`/`edit` 成功后对同一 path 的 `read`（正常改后重读）。
- `EXCLUDED_POLLING`：同一 `read` `target` 连续 ≥3 次成功且期间无 progress（已知轮询）。
- `EXCLUDED_TEST_ITERATION`：`exec` 且 verb 属于 `['pytest','npm','pnpm','yarn','cargo','go','make','dotnet','tsc','node']` 的**连续**调用（测试迭代），最多豁免 5 条，超过则不再豁免。
- 用户明确要求的重复：本机**无**可靠信号 → 规则标 `unavailable`，原因 `NO_USER_INTENT_SIGNAL`（这是一条必须报告的能力缺口）。

**信号输出**（audit.jsonl）：
```ts
interface ToolSignal {
  kind: 'tool-signal'
  v: 1
  t: number
  session: string
  agent: string
  turn: number
  rule: 'LOOP_REPEAT_FAILURE' | 'LOOP_PATTERN_AB' | 'LOOP_PATTERN_ABC' | 'SCHEMA_FAILURE_STREAK' | 'REPEAT_EDIT_FAILURE' | 'SAME_ERROR_NO_ADJUST'
  evidence: {
    window: number          // 检查窗口大小
    count: number           // 命中次数 / 不一致数
    tools: string[]         // 涉及的**工具名**（非敏感）
    targets: string[]       // 涉及的 target digest（最多 3 个）
    errorClasses: string[]
  }
  severity: 'signal'
}
```
去重：同一 `(session, turn, rule, evidence.tools 排序后 join)` 在**同一 turn 内**只发一次（有界 set，最多 64 键/会话）。

**规则可用性**（audit.jsonl）：
```ts
interface ToolRuleStatus {
  kind: 'tool-rule-status'
  v: 1
  t: number
  session: string
  rule: string
  available: boolean
  reason?: 'NO_VALIDATION_EVENT_SOURCE' | 'NO_USER_INTENT_SIGNAL' | 'NO_PARENT_AGENT_SIGNAL'
}
```

**父子 Agent 隔离**：本机 `session/event` 的回调只给 `session`（=该会话），父子天然分属不同 session，因此按 session 隔离即满足"不混算父子 Agent"。**但**：无法从事件里证明某个 session 的父会话身份 → 规则 `NO_PARENT_AGENT_SIGNAL` 标 unavailable，并在 README 说明这是本机能力缺口（`session.id` 与 agent 1:1，父会话关系需 `ctx.subagents.rootOf()`，而 `session/event` 不携带 agent 对象）。

### 3.4 统计（喂给 status，纯内存、有界）

按 session 与全局维护：
- `toolCalls` / `toolErrors` / `abandoned`
- 按 `family` 的计数与错误数
- `errorClass` 直方图（最多 16 个键，超出归 `OTHER`）
- `durationMs` 的 p50 / p95（用有界样本，最多 256 个数值，排序取分位）
- `excluded` 各类型计数
- 每会话 `signals` 计数

### 3.5 index.ts 的接线

- 在现有 `onSessionEvent` 里，把 `tool/call`、`tool/result`、`turn/end` 也喂给 `Trajectory`（与 Observer 并列，两者都同步纯计算）。
- 扩展 `PendingRecord`：
  ```ts
  type PendingRecord =
    | { target: 'telemetry'; record: UsageRecord | ToolRecord }
    | { target: 'audit'; record: ErrorAttribution | ToolSignal | ToolRuleStatus }
  ```
- **store 未就绪时**：与 Step 1 一致，事件先进有界缓冲，open 后按原序重放给 Observer **和** Trajectory。
- `statusText()` / `statusValue()` 追加 `trajectory` 段：
  - `toolCalls` / `toolErrors` / `errorRate` / `abandoned`
  - `byFamily` 计数
  - `topErrorClasses`（最多 5 个）
  - `latency.p50` / `latency.p95`
  - `excluded` 计数
  - `signals` 计数（按规则）
  - `rules`：每条规则 `available|unavailable(reason)` 一行 —— **必须显式列出 `NO_USER_INTENT_SIGNAL` 与 `NO_PARENT_AGENT_SIGNAL`**
- 保持 Step 1 的 `operator: unverified` / `authorization: none` / `capabilities` 段不变，并把 `capabilities` 增加：
  ```
  schemaValidation: 'invalid-args-code-only'
  parentAgentLink: 'unavailable'
  userIntentSignal: 'unavailable'
  ```

## 4. 测试（`tests/trajectory.test.ts`）

用 `node:test` + `node:assert/strict`，从 `../src/trajectory.ts` 与 `../tests/fixtures.ts` 导入（`.ts` 扩展名）。**不得**依赖网络/磁盘/DSH。所有内容用 `'SYNTHETIC'`。

至少这些用例：

1. **配对与耗时**：`tool/call`(t=1000) + `tool/result`(t=1250) → 一条 `status:'ok'`、`durationMs:250`、`family`/`mutating` 正确。
2. **失败记录**：`tool/result` 带 `error:{name:'ToolArgsError',code:'INVALID_ARGS'}` → `status:'error'`、`errorClass:'INVALID_ARGS'`。
3. **重复 result 幂等**：同 `callId` 的 result 投两次 → 只 1 条轨迹。
4. **未配对调用**：有 `tool/call` 无 result，`turn/end` → 产出 `CALL_ABANDONED` 记录。
5. **规则 1**：同 tool+args+errorClass 连续 3 次失败 → 一条 `LOOP_REPEAT_FAILURE`。
6. **规则 1 不误报**：3 次失败但中间有一次 progress（成功 write）→ 不发信号。
7. **规则 2 AB**：`A B A B A B`（A=read:x, B=edit:y 都失败/无进展）→ `LOOP_PATTERN_AB`。
8. **规则 2 ABC**：`A B C A B C A B C` → `LOOP_PATTERN_ABC`。
9. **规则 3**：10 次尝试中 3 条 INVALID_ARGS → `SCHEMA_FAILURE_STREAK`。
10. **规则 3 不可用**：会话从未观测到 INVALID_ARGS → `tool-rule-status` 里 `available:false, reason:'NO_VALIDATION_EVENT_SOURCE'`。
11. **规则 4a**：同一 path 连续 3 次 write 失败 → `REPEAT_EDIT_FAILURE`。
12. **规则 4a 不误报**：3 次失败中间夹一次该 path 的成功 read → 不发。
13. **规则 4b**：同一 errorClass 连续 3 次（不同工具）→ `SAME_ERROR_NO_ADJUST`。
14. **排除 READ_AFTER_WRITE**：write 成功 → 同 path read 成功 → 该 read 记为 `EXCLUDED_READ_AFTER_WRITE`，且不参与循环窗口。
15. **排除 POLLING**：同 target 连续 3 次成功 read → `EXCLUDED_POLLING` ≥1。
16. **排除 TEST_ITERATION**：连续 5 次 `pwsh` 跑 `pnpm test` 不触发任何循环信号。
17. **可用性缺口**：任何会话都应报 `NO_USER_INTENT_SIGNAL` 与 `NO_PARENT_AGENT_SIGNAL` 两条 unavailable。
18. **父子/会话隔离**：两个 session 各失败 3 次相同组合 → 各自独立计数，`LOOP_REPEAT_FAILURE` 不会跨会话合并（每个 session 各自一条）。
19. **白名单（脱敏）**：构造一次 `write`，`arguments.file_path = 'C:\\SECRET\\creds.txt'`、内容 `'SECRET_CONTENT'`，以及一次 `pwsh` `arguments.command='curl SECRET_TOKEN'`。断言 `JSON.stringify(所有记录)` 不含 `SECRET`、不含 `creds.txt`、不含 `C:\\`。
20. **有界**：600 条不同 session 的调用 → 会话数 ≤ 512、每会话窗口 ≤ 24、内存计数有淘汰统计。
21. **target 归一化**：`C:\a\b\c.ts`、`C:/a/b/c.TS`、`C:\\a\\b\\c.ts\\` 三种写法得到**同一** `target` digest。
22. **status 集成**：用假 ctx 跑 `apply()`，喂 2 条工具事件，等 drain 后读 `statusValue().trajectory`，断言 `toolCalls`/`byFamily`/`rules` 存在且 `rules` 里含两条 unavailable。

## 5. 验收

```
pnpm run check
pnpm run build
pnpm run test    # Step 1 的 19 条 + 你的 22 条，全绿
```
另外：`node -e "import('./lib/index.js')..."` 仍能打印 `function dsh-model-quality-guard`。

## 6. 汇报

1. 文件清单（相对路径）。
2. 三条命令真实输出。
3. 与规格的取舍/偏差（逐条）。
4. 需要主代理决定的问题。
5. **明确报告**：`src/trajectory.ts` 与 `src/index.ts` 的最终行数（规格允许超行数但要说明）。