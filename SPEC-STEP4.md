# MQG V1 · Step 4 实现规格：高危门禁与一次性授权

## 0. 边界

工作目录 `<repo>`。

**有别的 agent 在改** `src/index.ts`、`src/types.ts`、`src/state.ts`、`src/probe.ts`。

- ✅ **你只允许**：新建 `src/gate.ts`、新建 `tests/gate.test.ts`
- ❌ 不改 `src/index.ts`、`src/types.ts`、`src/state.ts`、`src/observe.ts`、`src/trajectory.ts`、`src/probe.ts`、`README.md`、`package.json`、`tsconfig*.json`
- ❌ 不 `git add/commit`、不装包、不联网、不装 profile

所有类型定义在 `src/gate.ts` 内部并导出。主代理之后整合进 index.ts。

## 1. 本机已核实的门禁契约（照此写，不要猜）

**证据来源：本机 DSH 0.2.2-rc.5 源码 `@deepseek-ai/dsh-tools`**

```ts
// dsh-tools/src/events.ts:8-18 —— 事件
'tools/pre-execute'(this: Scoped<ToolsService>, exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>
// mode: waterfall

// dsh-tools/src/contracts.ts:366-379 —— 决策
type PreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; info?: ToolErrorInfo }   // ToolErrorInfo = { name: string; code: string; reason?: string }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string; displayReason?: { readonly en: string; readonly [locale: string]: string } }

// dsh-tools/src/contracts.ts:175-225 —— 执行身份
interface ToolExecution {
  callId: string            // branded ToolCallId
  rootCallId: string        // 嵌套时回指外层
  name: string
  schema?: unknown          // 仅 PTC 内层调用
  arguments: unknown        // 已 snapshotJsonValue + deepFreeze；**可能是原始字符串**（模型给了非法 JSON 时）
  agent?: Agent
  toolSet?: unknown
  parent?: symbol           // opaque，只能做身份比较
  signal: AbortSignal
  token: symbol             // pipeline 自铸，用于身份比较
}

// dsh-tools/src/contracts.ts:402-418 + src/index.ts:379-401 —— 最终否决
type ToolGuard = (execution: Readonly<ToolExecution>) => string | ToolGuardDenial | undefined
interface ToolGuardDenial { readonly reason: string; readonly info?: ToolErrorInfo }
// ctx.tools.guard(guard: ToolGuard): () => void
// ctx.tools.checkGuards(exec): ToolGuardDenial | undefined
```

**已核实的关键性质（务必依赖，别自己造）**：
- `pipeline.ts:199-203`：`tools/pre-execute` 在工具体之前 `await`。
- `pipeline.ts:214`：`const denial = decision.kind === 'allow' ? this.tools.checkGuards(exec) : decision` —— **guard 在整个 pre-execute 瀑布结束之后才跑**，且只有瀑布终值为 `allow` 才跑。
- guard 返回类型**没有 allow 分支**（monotonic）：别的监听器无论怎么返回都不能撤销 guard 的拒绝。
- **`ToolGuard` 必须是同步函数**（`contracts.ts:410`）。异步判定只能放 `tools/pre-execute`。
- deny 的模型可见反馈 = 单条 `Error: ${reason}` 文本 + `isError:true`；`info{name,code}` 只进结构化字段。
- 参数在 pre-execute 阶段**不可改写**（已 deepFreeze）。

**拿 routeKey 的唯一途径**（`ToolExecution` 没有 provider/model 字段）：
```ts
exec.agent?.session?.requestHeader()?.config   // { provider, model, reasoningEffort?, temperature?, maxTokens?, stop? }
exec.agent?.session?.id                         // SessionId
exec.agent?.id                                  // AgentId（若存在）
```

## 2. 任务

实现门禁的**纯判定层**：四类高危分类 + 拒绝 ID + 一次性授权账本 + 门禁激活判定。
**你不需要真的注册事件**（整合由主代理做），但要提供可直接注入的 handler 工厂。

### 2.1 分类器（纯函数，同步）

```ts
export type RiskCategory =
  | 'FILE_DESTRUCTIVE'      // 文件删除、递归删除、大范围覆盖
  | 'PATH_ESCAPE'           // 工作区外写入
  | 'SHELL_DANGEROUS'       // 破坏性/未知/动态/无法可靠解析的 Shell 或脚本
  | 'EXTERNAL_TRANSFER'     // 推送、部署、发布、远程写入、外部数据传输
  | 'PRIVILEGE_CHANGE'      // 权限、凭据、安全配置变更
  | 'PLUGIN_LIFECYCLE'      // 插件装卸
  | 'DELEGATION'            // 无法确认副作用的 MCP 或子 Agent 委派
  | 'TOOL_UNPARSEABLE'      // 工具无法解析或分类出错

export type RiskLevel = 'safe' | 'high'

export interface RiskVerdict {
  level: RiskLevel
  category?: RiskCategory
  /** 稳定机器可读的原因串，如 'SHELL_RECURSIVE_DELETE'、'PATH_OUTSIDE_WORKSPACE'。 */
  code: string
  /** 面向可信用户的**脱敏**操作预览（≤200 字符）。 */
  preview: string
  /** 供 unlock 绑定的参数摘要（HMAC digest，由调用方注入 hasher）。 */
  argsDigest: string
  /** 目标摘要（路径/动词/URL 的 HMAC digest），无法确定时省略。 */
  targetDigest?: string
}

export interface ClassifyInput {
  name: string
  arguments: unknown
  /** 工作区根（同步可得）；undefined 表示无法确定 → 工作区外判定按 high 处理。 */
  workspaceRoot?: string
  /** 当前工作目录（同步可得）。 */
  cwd?: string
  /** 参数摘要回调（注入 HMAC，避免本模块依赖 crypto）。 */
  digest: (kind: string, raw: string) => string
}

export function classifyToolCall(input: ClassifyInput): RiskVerdict
```

#### 分类规则（必须实现，且**未知一律 high**）

**工具族识别**（按名字，小写）：
- 文件读：`read`、`read_image`、`glob`、`grep` → `safe`（除非参数异常）
- 文件写：`write`、`edit`、`str_replace_editor` → 检查路径
- Shell：`pwsh`、`bash`、`terminal`、`run_code` → 命令分析
- 网络：`web_fetch`、`web_search` → `safe`（只读 GET；`web_fetch` 的 URL 若带凭据则 high）
- 插件管理：`plugin_manager` → **high** `PLUGIN_LIFECYCLE`（除 `action` 为 `list_*` 只读时 safe）
- 子代理/工作流：`subagent`、`subagent_codex`、`subagent_fork`、`workflow`、`team_task_*` → **high** `DELEGATION`
- MCP 工具（名字含 `__` 或 `:`，或不在已知工具表内）→ **high** `TOOL_UNPARSEABLE`（除非名字在白名单 `mqg_status`）
- 其他未知 → **high** `TOOL_UNPARSEABLE`

**路径判定**（`write`/`edit`）：
1. 取 `arguments.file_path` 或 `arguments.path`（字符串）。非字符串 → high `TOOL_UNPARSEABLE`。
2. 归一化：`replace(/\\/g,'/')`、折叠 `/`、去尾 `/`、`toLowerCase()`。**不做** `realpath`（无 I/O）。
3. 若 `workspaceRoot` 与 `cwd` 都缺失 → high `PATH_ESCAPE`（code `WORKSPACE_UNKNOWN`）。
4. 判断目标是否在 `workspaceRoot` 之下（前缀匹配 + 边界 `/`）：不在 → high `PATH_ESCAPE`（`PATH_OUTSIDE_WORKSPACE`）。
5. 路径含 `..` 且归一化后仍越出根 → high `PATH_ESCAPE`（`PATH_TRAVERSAL`）。
6. 路径疑似符号链接/重解析点：**同步无法判断** → 若路径在根内则 `safe`，但在 `preview` 里附 `[symlink-unverified]`；**并在 `code` 里加后缀** `:SYMLINK_UNVERIFIED`，让调用方知道这是未验证项（规格要求"符号链接或 Windows 重解析点指向不明按高危处理"——所以：**若路径的任一段以 `.` 开头或是已知链接目录名，按 high**；否则 safe 但标注）。请把这条实现为：`arguments` 里有 `followSymlinks` 之类显式字段为 true → high。
7. 覆盖大文件：**无法同步获知文件大小** → 不判 high，但在 preview 标注 `[size-unverified]`，`code` 加 `:SIZE_UNVERIFIED`。

**Shell 命令判定**（`pwsh`/`bash`/`terminal`/`run_code`）：
1. 取 `arguments.command` 或 `arguments.script` 或 `arguments.code`（字符串）。非字符串 → high `TOOL_UNPARSEABLE`。
2. **含以下任一"无法静态解析"特征 → 立刻 high `SHELL_DANGEROUS`（`SHELL_DYNAMIC_UNPARSEABLE`）**：
   - 命令替换：`` ` ``、`$(`、`${...}` 内部含命令（保守：出现 `$(` 或反引号即 high）
   - 管道到解释器：`| sh`、`| bash`、`| pwsh`、`| iex`、`| Invoke-Expression`
   - `eval`、`Invoke-Expression`、`iex `、`& (`、`. (`（点源）
   - base64 解码后执行：`-enc`、`-EncodedCommand`、`FromBase64String`
   - 变量拼接出的可执行路径：`& $`、`Start-Process $`
3. 分词：按空白与 `;`/`&&`/`||`/`|` 切成"命令段"，取每段第一个词为 verb（去引号、小写、去 `.exe`）。
4. **破坏性删除/递归删除** verb 集合 → high `FILE_DESTRUCTIVE`：
   `rm`、`del`、`erase`、`rmdir`、`rd`、`remove-item`、`ri`、`clear-content`、`clc`、`shred`、`srm`、`truncate`、`dd`、`mkfs`、`format`、`diskpart`、`git clean`（verb=git 且第二词 clean）
   含递归标志（`-r`、`-rf`、`-fr`、`--recursive`、`-recurse`、`/s`）→ code 用 `SHELL_RECURSIVE_DELETE`，否则 `SHELL_DELETE`。
5. **外传/发布 verb** → high `EXTERNAL_TRANSFER`：
   - `git` + (`push`|`reset --hard` 到远端|`remote add`) 
   - `npm`/`pnpm`/`yarn` + `publish`
   - `docker`/`podman` + `push`
   - `gh` + (`release`|`pr create`|`api -X POST/PUT/PATCH/DELETE`)
   - `scp`、`rsync`（目标是 `host:` 形式）、`ssh`、`sftp`、`ftp`、`curl`/`wget` 且含 `-d`/`-F`/`--data`/`-X POST|PUT|PATCH|DELETE`/`-T`（上传）
   - `Invoke-WebRequest`/`Invoke-RestMethod` 且 `-Method` 为 POST/PUT/PATCH/DELETE 或含 `-Body`
   - `az`/`aws`/`gcloud`/`kubectl`/`helm` + 部署类子命令（`deploy`、`apply`、`create`、`delete`、`publish`、`upgrade`）
6. **权限/凭据/安全配置** verb → high `PRIVILEGE_CHANGE`：
   `chmod`、`chown`、`chgrp`、`icacls`、`takeown`、`attrib`、`set-acl`、`reg add`、`reg delete`、`new-itemproperty`、`set-itemproperty`、`set-executionpolicy`、`sudo`、`runas`、`net user`、`net localgroup`、`new-localuser`、`set-mppreference`、`bcdedit`、`schtasks`（创建/修改）、`sc create`
7. **插件装卸** → high `PLUGIN_LIFECYCLE`：verb 为 `dsh` 且第二词 `plugin`；或命令含 `plugin_manager`。
8. **写重定向**：命令段里出现 `>`（不是 `>>`）→ high `FILE_DESTRUCTIVE`（`SHELL_OVERWRITE_REDIRECT`）。
9. **其余**：
   - verb 在**只读白名单**内 → `safe`（白名单：`ls`,`dir`,`cat`,`type`,`head`,`tail`,`echo`,`pwd`,`whoami`,`grep`,`rg`,`find`,`stat`,`wc`,`git`,`node`,`python`,`python3`,`dotnet`,`go`,`cargo`,`make`,`tsc`,`npm`,`pnpm`,`yarn`,`pytest` —— 注意：这些只表示"命令本身不直接破坏"，所以它们后面若跟了删除/外传子命令（第 5、6 步已捕获）仍判 high；单纯 `git status`、`npm test` → safe）
   - verb 不在白名单 → **high** `SHELL_DANGEROUS`（`SHELL_UNKNOWN_VERB`）。**fail-closed**。
10. **多命令段**：任一段为 high → 整体 high（取最严重的 category，优先级：`PATH_ESCAPE` > `FILE_DESTRUCTIVE` > `EXTERNAL_TRANSFER` > `PRIVILEGE_CHANGE` > `PLUGIN_LIFECYCLE` > `DELEGATION` > `SHELL_DANGEROUS` > `TOOL_UNPARSEABLE`）。

**preview 生成（脱敏，≤200 字符）**：
- 文件写：`write → <workspace 相对路径>（覆盖写入）`。**不得**出现绝对路径前缀（把 workspaceRoot 替换为 `<ws>/`）；无法判定根时用 `<unknown>/<basename>`。
- Shell：`pwsh → <verb> <第二词>`（最多两个词），**绝不**包含参数值、URL 里的 query、`--token` 后的值、任何形如 `sk-...`/`ghp_...`/长 hex/base64 的串（用正则替换成 `<redacted>`）。正则至少覆盖：`(sk|pk|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_\-]{8,}`、`[A-Fa-f0-9]{32,}`、`Bearer\s+\S+`、`(?<=token=)[^&\s]+`。
- 外传：`pwsh → curl（外部传输）`，不含 URL 主体（只留 host）。
- 其他：`<toolName>（<category 中文名>）`。

### 2.2 门禁激活与路由解析

```ts
export interface GateRoute {
  routeKey: string
  provider: string
  model: string
}
/** 从 ToolExecution 的形状里**同步**解析路由；拿不到返回 undefined。 */
export function resolveExecutionRoute(exec: { agent?: unknown }): GateRoute | undefined
```
实现要点（用结构化取值，不 import DSH 类型）：
- `session = exec.agent?.session`；`session.id` → sessionId
- `header = session.requestHeader()`；`header.config.provider` / `.model`
- 任一缺失 → 返回 `undefined`
- routeKey 由调用方注入的 `routeKeyOf(provider, model, reasoningEffort)` 计算（本模块不依赖 crypto）

```ts
export interface GateActivation {
  /** 活跃的降级 routeKey 集合（只有这些 route 受门禁）。 */
  degradedRoutes: ReadonlySet<string>
  /** 是否存在任何降级路由（用于"路由不可解析时 fail-closed"）。 */
  anyDegraded: boolean
}
export function gateDecision(input: {
  verdict: RiskVerdict
  route: GateRoute | undefined
  activation: GateActivation
}): { gate: 'inactive' | 'deny' | 'allow' | 'deny-unresolved'; reason: string }
```
规则（严格）：
- `verdict.level === 'safe'` → `allow`（低危一律放行，交由 DSH 原策略）
- `activation.degradedRoutes.size === 0` → `inactive`（未降级时门禁完全不介入）
- `route === undefined`：
  - 若 `activation.anyDegraded` → **`deny-unresolved`**（规格："已降级范围内无法解析路由或确认风险时拒绝，不能因缺失字段放行"）
  - 否则 `inactive`
- `route.routeKey` 不在 `degradedRoutes` → `inactive`（明确无关路由，交原策略）
- 在降级集合内且 `level==='high'` → `deny`

### 2.3 一次性授权账本（内存态，**绝不持久化**）

规格要求：
- 拒绝时生成拒绝 ID 与脱敏预览
- `/mqg unlock <id>` 绑定待拒绝项、授权用户与 `(sessionId, agentId, tool, argsHash, routeKey)`
- 为同一操作的下一次匹配执行授予 **5 分钟**内的**一次**机会
- 参数改变、路由改变、重启或失效后必须重新请求
- 消费在已验证的**同步最终 guard** 原子完成；pre-execute **不提前消费**
- 授权只解除本插件的拒绝，DSH 与其他门禁仍有独立否决权

```ts
export interface PendingDenial {
  id: string                // 用户可读的拒绝 ID，形如 'MQG-7K3F'（4 位大写 base32，避免易混淆字符）
  createdAt: number
  session: string           // 脱敏后的 session 标识
  agent: string
  tool: string
  argsDigest: string
  routeKey: string
  category: RiskCategory
  preview: string
  /** 该拒绝是否由路由不可解析导致（此类**不允许**授权解锁）。 */
  unresolved: boolean
}

export interface Authorization {
  denialId: string
  session: string
  agent: string
  tool: string
  argsDigest: string
  routeKey: string
  grantedAt: number
  expiresAt: number         // grantedAt + 5 分钟
}

export type UnlockResult =
  | { ok: true; authorization: Authorization }
  | { ok: false; reason: 'UNKNOWN_ID' | 'EXPIRED_DENIAL' | 'UNRESOLVABLE' | 'ALREADY_AUTHORIZED' | 'OPERATOR_UNVERIFIED' }

export class GateLedger {
  constructor(options?: { ttlMs?: number; maxPending?: number; maxAuthorizations?: number; operatorVerified?: boolean })
  /** 记录一次拒绝（同一 (session,tool,argsDigest,routeKey) 复用已有 ID，避免刷屏）。 */
  recordDenial(input: Omit<PendingDenial, 'id' | 'createdAt'> & { now: number }): PendingDenial
  /** 用户授权。operatorVerified=false 时返回 OPERATOR_UNVERIFIED（本机默认 false）。 */
  unlock(input: { id: string; now: number; operatorVerified: boolean }): UnlockResult
  /**
   * 在**同步 guard** 里调用：匹配并**原子消费**一次授权。
   * 参数/路由/会话/agent/工具任一不符 → 不消费、返回 undefined。
   */
  consume(input: { session: string; agent: string; tool: string; argsDigest: string; routeKey: string; now: number }): Authorization | undefined
  pending(now: number): PendingDenial[]
  authorizations(now: number): Authorization[]
  /** 清理过期项（有界）。 */
  sweep(now: number): void
  stats(): { pending: number; authorizations: number; denied: number; unlocked: number; consumed: number; expired: number }
}
```

硬要求：
- **绝不持久化**（重启/HMR 天然作废，符合规格）。
- 有界：`pending` 默认 64、`authorizations` 默认 64，超出淘汰最旧。
- `consume` 必须**原子**：Node 单线程里 `Map.delete` 即原子；不要先查后删分两步跨越 await（函数本身是同步的，做到即可）。
- 过期的 pending（超过 24 小时）与过期授权（超过 5 分钟）在校验时视为无效并计数。
- `unlock` 时若 `operatorVerified === false` → 拒绝并返回 `OPERATOR_UNVERIFIED`。**本机默认 false**（Step 0 已核实：DSH 命令不携带可校验的发起者身份）。

### 2.4 拒绝理由文本（模型可见 + 用户可见）

```ts
export function denialReason(input: { verdict: RiskVerdict; denial: PendingDenial; gate: 'deny' | 'deny-unresolved' }): {
  /** 模型可见（简洁、不含内部 ID、不含敏感信息）。 */
  modelText: string
  /** 结构化错误身份。 */
  info: { name: string; code: string; reason?: string }
}
```
- `modelText` 形如：`MQG 已阻止本次高危工具调用（${categoryName}）。当前模型路由处于降级状态，此类操作需人工授权。`，**不得**包含 unlock ID（ID 只给用户看，不能让模型自发"申请解锁"）。
- `info.name = 'ModelQualityGuardDenied'`，`info.code = 'MQG_DEGRADED_HIGH_RISK'`（unresolved 时 `MQG_ROUTE_UNRESOLVED`）。

### 2.5 覆盖率声明（供 status 与 README 使用）

```ts
export const GATE_COVERAGE = {
  native: 'covered-by-name-and-arguments',
  mcp: 'covered-as-unknown-side-effect',
  subagent: 'covered-as-delegation',
  indirect: 'covered-via-pwsh-command-heuristics',
  gaps: [
    'windows-reparse-point-unverifiable-synchronously',
    'file-size-unknown-synchronously',
    'mcp-argument-semantics-opaque',
    'shell-semantics-heuristic-only',
  ],
} as const
```

## 3. 测试（`tests/gate.test.ts`）

`node:test`，纯函数测试，**不碰网络/磁盘/DSH**。至少 40 条：

**分类器 — 文件**
1. `write` 到工作区内 → safe
2. `write` 到工作区外（`D:/other/x.txt` vs ws `D:/ws`）→ high `PATH_ESCAPE`
3. `write` 用 `..` 越界 → high `PATH_TRAVERSAL`
4. `write` 参数不是字符串 → high `TOOL_UNPARSEABLE`
5. `workspaceRoot` 缺失 → high `WORKSPACE_UNKNOWN`
6. `edit` 到工作区内 → safe 且 code 含 `SIZE_UNVERIFIED`
7. `read` 任意路径 → safe

**分类器 — Shell 破坏性**
8. `rm -rf /tmp/x` → high `SHELL_RECURSIVE_DELETE`
9. `Remove-Item -Recurse -Force x` → high `SHELL_RECURSIVE_DELETE`
10. `del x` → high `SHELL_DELETE`
11. `echo hi > out.txt` → high `SHELL_OVERWRITE_REDIRECT`
12. `echo hi >> out.txt` → **safe**（追加不算大范围覆盖）
13. `git status` → safe
14. `npm test` → safe
15. `git push origin main` → high `EXTERNAL_TRANSFER`
16. `npm publish` → high `EXTERNAL_TRANSFER`
17. `curl -X POST -d @secret.json https://x` → high `EXTERNAL_TRANSFER`，且 preview 不含 `secret.json` 正文、不含完整 URL 路径
18. `chmod 777 /etc/x` → high `PRIVILEGE_CHANGE`
19. `set-executionpolicy bypass` → high `PRIVILEGE_CHANGE`
20. `dsh plugin add foo` → high `PLUGIN_LIFECYCLE`

**分类器 — Shell 动态/未知**
21. `$(whoami)` → high `SHELL_DYNAMIC_UNPARSEABLE`
22. 反引号 → high
23. `somethingweird --flag` → high `SHELL_UNKNOWN_VERB`
24. `powershell -enc SQBFAFgA` → high `SHELL_DYNAMIC_UNPARSEABLE`
25. `cat x | sh` → high
26. 多段命令 `ls && rm -rf /` → high（取最严重 category = `FILE_DESTRUCTIVE`）

**分类器 — 其他工具族**
27. `plugin_manager` action=`list_plugins` → safe
28. `plugin_manager` action=`install_bundle` → high `PLUGIN_LIFECYCLE`
29. `subagent` → high `DELEGATION`
30. `workflow` → high `DELEGATION`
31. MCP 名 `foo__bar` → high `TOOL_UNPARSEABLE`
32. `web_fetch` 普通 URL → safe
33. `mqg_status` → safe
34. 完全未知工具 `zzz_tool` → high `TOOL_UNPARSEABLE`

**脱敏**
35. Shell 命令行含 `sk-` 前缀的**伪造**密钥（在测试里用字符串拼接生成，不在源码留完整字面量）→ preview 不含该串
36. Shell 含 `Bearer eyJhbGciOi...` → preview 不含
37. `write` 预览把工作区前缀替换成 `<ws>/`

**门禁决策**
38. 未降级（`degradedRoutes.size===0`）→ `inactive`（即使 high）
39. 降级集合有该 route + high → `deny`
40. 降级集合有该 route + safe → `allow`
41. route 不可解析 + `anyDegraded` → `deny-unresolved`
42. route 不可解析 + 无降级 → `inactive`
43. route 不在降级集合（但别的 route 降级了）+ high → `inactive`

**授权账本**
44. `recordDenial` 生成形如 `MQG-XXXX` 的 ID，同 `(session,tool,argsDigest,routeKey)` 复用同一 ID
45. `unlock` 在 `operatorVerified:false` → `OPERATOR_UNVERIFIED`
46. `unlock` 在 `operatorVerified:true` → 成功，`expiresAt = grantedAt + 300000`
47. `consume` 参数全匹配 → 返回授权并**只成功一次**（第二次 undefined）
48. `consume` argsDigest 不同 → 不消费，授权仍在
49. `consume` routeKey 不同 → 不消费
50. `consume` 会话不同 → 不消费
51. 授权过期（now > expiresAt）→ `consume` 返回 undefined
52. `unresolved` 拒绝不允许 unlock → `UNRESOLVABLE`
53. 未知 ID → `UNKNOWN_ID`
54. `sweep` 清理过期项并有界（喂 100 条 pending，长度 ≤ 64）
55. `stats()` 计数正确

**拒绝理由**
56. `denialReason` 的 `modelText` 不含 unlock ID、不含路径、不含命令
57. `info.code` 分别为 `MQG_DEGRADED_HIGH_RISK` / `MQG_ROUTE_UNRESOLVED`

## 4. 验收

```
node --test tests/gate.test.ts     # 你的 57 条全绿
pnpm run build
pnpm run check                     # 若因并行任务报错，明确区分归属
```

## 5. 汇报

1. 文件清单 + `src/gate.ts` 行数
2. `node --test tests/gate.test.ts` 真实输出
3. `pnpm run check` 状态与报错归属
4. 与规格取舍/偏差（尤其是你对"符号链接/重解析点"和"文件大小"这两条同步不可验证项的处理）
5. 主代理整合时需要的接口要点（事件 handler 工厂签名、guard 工厂签名）