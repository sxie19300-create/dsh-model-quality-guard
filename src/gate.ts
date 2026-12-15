/**
 * 高危工具门禁（Step 4 / SPEC-STEP4）：**纯判定层** + 一次性授权账本。
 *
 * 职责边界：本文件不注册任何 DSH 事件、不做 I/O、不依赖 crypto、不 import 任何 DSH
 * 类型。它只回答四个问题，全部同步、全部可单测：
 *
 * 1. `classifyToolCall()` —— 这次工具调用危不危险、属于哪一类、脱敏预览是什么。
 * 2. `resolveExecutionRoute()` / `gateDecision()` —— 当前执行身份是否落在**降级路由**
 *    范围内，门禁该不该介入（未降级时完全不介入）。
 * 3. `GateLedger` —— 拒绝 ID、一次性授权、5 分钟内一次、参数/路由/会话变化即失效。
 *    内存态，**绝不持久化**（重启/HMR 天然作废）。
 * 4. `denialReason()` —— 模型可见文本（不含拒绝 ID、不含敏感信息）+ 结构化错误身份。
 *
 * 失败方向：**fail-closed**。未知工具、无法解析的命令、非字符串参数、动态命令替换、
 * 工作区根未知 —— 一律 high。本模块的默认答案是"拒绝"，只有能证明无害才返回 safe。
 *
 * 已核实的 DSH 契约（见 SPEC §1）：
 * - `tools/pre-execute` 在工具体之前 await，可返回 `{kind:'deny'}`（同步判定之外的
 *   异步点都在这里）。
 * - `ToolGuard` **必须同步**，且只在 pre-execute 瀑布终值 `allow` 后运行；返回类型
 *   monotonic（没有 allow 分支），因此一次性授权的**消费只允许发生在 guard 内**，
 *   pre-execute 一律不提前消费。
 * - `ToolExecution.arguments` 已 deepFreeze 且可能是原始字符串，所以本模块对参数
 *   只读、且对非对象参数一律按无法解析处理。
 */

/* ========================================================================== *
 * 1. 公开类型
 * ========================================================================== */

/** 四类高危风险（规格 §2.1）。 */
export type RiskCategory =
  | 'FILE_DESTRUCTIVE'
  | 'PATH_ESCAPE'
  | 'SHELL_DANGEROUS'
  | 'EXTERNAL_TRANSFER'
  | 'PRIVILEGE_CHANGE'
  | 'PLUGIN_LIFECYCLE'
  | 'DELEGATION'
  | 'TOOL_UNPARSEABLE'

export type RiskLevel = 'safe' | 'high'

export interface RiskVerdict {
  level: RiskLevel
  category?: RiskCategory
  /** 稳定机器可读的原因串，如 `'SHELL_RECURSIVE_DELETE'`、`'PATH_OUTSIDE_WORKSPACE'`。 */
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

/** 从执行身份解析出的路由。`session`/`agent` 是**脱敏后**的稳定标识（可做等值比较）。 */
export interface GateRoute {
  routeKey: string
  provider: string
  model: string
  reasoningEffort?: string
  session?: string
  agent?: string
}

/** routeKey 计算回调（生产用 HMAC，测试可注入假实现）。 */
export type RouteKeyOf = (provider: string, model: string, reasoningEffort?: string) => string

export interface GateActivation {
  /** 活跃的降级 routeKey 集合（只有这些 route 受门禁）。 */
  degradedRoutes: ReadonlySet<string>
  /** 是否存在任何降级路由（用于"路由不可解析时 fail-closed"）。 */
  anyDegraded: boolean
}

export interface PendingDenial {
  /** 用户可读的拒绝 ID，形如 `'MQG-7K3F'`（4 位大写 base32，避免易混淆字符）。 */
  id: string
  createdAt: number
  /** 脱敏后的 session 标识。 */
  session: string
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
  /** `grantedAt + 5 分钟`。 */
  expiresAt: number
}

export type UnlockResult =
  | { ok: true; authorization: Authorization }
  | {
      ok: false
      reason: 'UNKNOWN_ID' | 'EXPIRED_DENIAL' | 'UNRESOLVABLE' | 'ALREADY_AUTHORIZED' | 'OPERATOR_UNVERIFIED'
    }

export interface GateLedgerOptions {
  /** 授权有效期，默认 5 分钟。 */
  ttlMs?: number
  /** pending 上限，默认 64（超出淘汰最旧）。 */
  maxPending?: number
  /** 授权上限，默认 64（超出淘汰最旧）。 */
  maxAuthorizations?: number
  /**
   * 部署级"操作者身份可校验"开关，**默认 false**。
   * 本机 DSH 命令不携带可校验的发起者身份（Step 0 已核实），因此默认部署下
   * `unlock()` 一律返回 `OPERATOR_UNVERIFIED` —— 这是**故意**的，不是 bug。
   * 解锁需要**同时**满足：构造时 `operatorVerified: true` 且每次调用显式
   * `operatorVerified: true`。
   */
  operatorVerified?: boolean
  /** 拒绝项保留时长，默认 24 小时。 */
  pendingTtlMs?: number
}

/* ========================================================================== *
 * 2. 常量与覆盖率声明
 * ========================================================================== */

export const GATE_PREVIEW_MAX = 200
export const DEFAULT_AUTHORIZATION_TTL_MS = 5 * 60 * 1000
export const DEFAULT_MAX_PENDING = 64
export const DEFAULT_MAX_AUTHORIZATIONS = 64
export const PENDING_DENIAL_TTL_MS = 24 * 60 * 60 * 1000

/** 覆盖率声明（供 status 与 README 使用，规格 §2.5 原文）。 */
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

const CATEGORY_LABELS: Record<RiskCategory, string> = {
  FILE_DESTRUCTIVE: '文件破坏',
  PATH_ESCAPE: '越界路径',
  SHELL_DANGEROUS: '危险命令',
  EXTERNAL_TRANSFER: '外部传输',
  PRIVILEGE_CHANGE: '权限变更',
  PLUGIN_LIFECYCLE: '插件装卸',
  DELEGATION: '委派',
  TOOL_UNPARSEABLE: '无法解析',
}

/** category 中文名（给 status / 日志复用）。 */
export function riskCategoryLabel(category: RiskCategory): string {
  return CATEGORY_LABELS[category] ?? '未知'
}

/** 多段命令取最严重 category 的优先级（规格 §2.1-10）。 */
const CATEGORY_PRIORITY: Record<RiskCategory, number> = {
  PATH_ESCAPE: 8,
  FILE_DESTRUCTIVE: 7,
  EXTERNAL_TRANSFER: 6,
  PRIVILEGE_CHANGE: 5,
  PLUGIN_LIFECYCLE: 4,
  DELEGATION: 3,
  SHELL_DANGEROUS: 2,
  TOOL_UNPARSEABLE: 1,
}

/* ========================================================================== *
 * 3. 脱敏（preview 的硬约束）
 * ========================================================================== */

/**
 * 脱敏正则：**宁可多抹**。至少覆盖规格要求的 sk-/ghp_/xox*、长 hex、Bearer、
 * `token=` 之后的值，另外补一条长 base64。
 */
const SECRET_PATTERNS: RegExp[] = [
  /(?:sk|pk|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_-]{8,}/gi,
  /\bBearer\s+\S+/gi,
  /(?<=\btoken=)[^&\s]+/gi,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /\b[A-Za-z0-9+/]{40,}={0,2}\b/g,
]

/**
 * 生成脱敏预览：抹掉凭据/长随机串 → 折叠空白 → 截断到 200 字符。
 * 导出的目的是可单测（preview 必须永不泄露参数值）。
 */
export function sanitizePreview(text: string): string {
  let out = typeof text === 'string' ? text : ''
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '<redacted>')
  out = out.replace(/\s+/g, ' ').trim()
  if (out.length > GATE_PREVIEW_MAX) out = `${out.slice(0, GATE_PREVIEW_MAX - 1)}…`
  return out
}

/* ========================================================================== *
 * 4. 通用小工具（全部同步、纯函数）
 * ========================================================================== */

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(value) ? value : undefined
}

/** 取第一个字符串值（非字符串视为缺失，由调用方按无法解析处理）。 */
function readFirstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return undefined
}

function readFlag(record: Record<string, unknown>, keys: string[]): boolean {
  for (const key of keys) {
    const value = record[key]
    if (value === true) return true
    if (typeof value === 'string' && value.toLowerCase() === 'true') return true
  }
  return false
}

/**
 * 稳定序列化（键排序、循环保护、保留类型差异）。`arguments` 可能被 deepFreeze，
 * 这里只读；序列化结果只用于 digest，不进入 preview。
 */
function stableStringify(value: unknown, seen: Set<object> = new Set()): string {
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'string') return JSON.stringify(value)
  if (kind === 'number' || kind === 'boolean') return String(value)
  if (kind === 'bigint') return `${String(value)}n`
  if (kind === 'undefined') return 'undefined'
  if (kind === 'function' || kind === 'symbol') return `[${kind}]`
  const object = value as object
  if (seen.has(object)) return '[cycle]'
  seen.add(object)
  try {
    if (Array.isArray(object)) return `[${object.map((entry) => stableStringify(entry, seen)).join(',')}]`
    const record = object as Record<string, unknown>
    const keys = Object.keys(record).sort()
    const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key], seen)}`)
    return `{${body.join(',')}}`
  } finally {
    seen.delete(object)
  }
}

/** 注入的 hasher 抛错时不能让分类器失效（fail-closed：返回固定占位串）。 */
function digestSafely(input: ClassifyInput, kind: string, raw: string): string {
  try {
    const value = input.digest(kind, raw)
    return typeof value === 'string' && value.length > 0 ? value : `unavailable-${kind}`
  } catch {
    return `unavailable-${kind}`
  }
}

/** FNV-1a/32 → base36。只用于**脱敏标识**（不能反推原始 id），不是密码学哈希。 */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36).padStart(7, '0')
}

/** 把 session/agent 原始 id 换成稳定但不可反推的标识（相同 id 恒定同值）。 */
export function maskIdentity(kind: string, raw: string | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return `${kind}-unknown`
  return `${kind}-${fnv1a(raw)}`
}

/* ========================================================================== *
 * 5. 路径判定（无 I/O、无 realpath）
 * ========================================================================== */

/** 归一化：反斜杠 → `/`、折叠 `/`、去尾 `/`、小写（规格 §2.1 路径判定-2）。 */
function normalizePathText(path: string): string {
  let text = path.replace(/\\/g, '/')
  text = text.replace(/\/{2,}/g, '/')
  if (text.length > 1) {
    const trimmed = text.replace(/\/+$/, '')
    text = trimmed.length > 0 ? trimmed : '/'
  }
  return text.toLowerCase()
}

function splitSegments(path: string): string[] {
  return normalizePathText(path)
    .split('/')
    .filter((segment) => segment.length > 0)
}

function isAbsolutePath(path: string): boolean {
  const text = normalizePathText(path)
  return text.startsWith('/') || /^[a-z]:\//.test(text)
}

function hasParentSegment(path: string): boolean {
  return splitSegments(path).includes('..')
}

function basenameOf(path: string): string {
  const segments = splitSegments(path).filter((segment) => segment !== '..' && segment !== '.')
  const last = segments[segments.length - 1]
  return last && last.length > 0 ? last : 'unknown'
}

/** 段前缀比较（`/` 边界天然成立）。 */
function isUnderSegments(segments: string[], root: string[]): boolean {
  if (segments.length < root.length) return false
  for (let index = 0; index < root.length; index += 1) {
    if (segments[index] !== root[index]) return false
  }
  return true
}

interface ResolvedPath {
  segments: string[]
  /** 相对路径用 `..` 撞穿了 base 的根（/ 或盘符根）。 */
  escapedAboveBase: boolean
}

/** 解析 `.`/`..`（纯字符串操作，不碰磁盘）。 */
function resolvePathSegments(base: string[] | undefined, target: string): ResolvedPath {
  const segments: string[] = []
  const absolute = isAbsolutePath(target)
  if (!absolute && base) segments.push(...base)
  let escapedAboveBase = false
  for (const part of splitSegments(target)) {
    if (part === '.') continue
    if (part === '..') {
      if (segments.length > 0) segments.pop()
      else escapedAboveBase = true
      continue
    }
    segments.push(part)
  }
  return { segments, escapedAboveBase }
}

/** 同步无法验证的"可疑链接入口"：以 `.` 开头的**中间目录**、或已知链接目录名。 */
const LINK_DIR_NAMES = new Set([
  'symlink',
  'symlinks',
  'junction',
  'junctions',
  'reparse',
  'reparsepoint',
  'reparse-point',
  'link',
  'links',
  'mklink',
])

const FOLLOW_SYMLINK_FLAGS = [
  'followSymlinks',
  'follow_symlinks',
  'followsymlinks',
  'followLink',
  'follow_link',
  'resolveSymlinks',
  'resolve_symlinks',
  'resolvesymlinks',
  'followReparsePoints',
  'follow_reparse_points',
  'followreparsepoints',
]

/* ========================================================================== *
 * 6. 分类器：工具族表
 * ========================================================================== */

const SAFE_TOOL_ALLOWLIST = new Set(['mqg_status'])
const FILE_READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep'])
const FILE_WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'terminal', 'run_code'])
const WEB_TOOLS = new Set(['web_fetch', 'web_search'])
const DELEGATION_TOOLS = new Set(['subagent', 'subagent_codex', 'subagent_fork', 'workflow'])

/* --- Shell：动词集合 ------------------------------------------------------ */

/** 只读白名单（命令本身不直接破坏；危险子命令由前面几步先捕获）。 */
const READONLY_VERBS = new Set([
  'ls',
  'dir',
  'cat',
  'type',
  'head',
  'tail',
  'echo',
  'pwd',
  'whoami',
  'grep',
  'rg',
  'find',
  'stat',
  'wc',
  'git',
  'node',
  'python',
  'python3',
  'dotnet',
  'go',
  'cargo',
  'make',
  'tsc',
  'npm',
  'pnpm',
  'yarn',
  'pytest',
])

/** 破坏性删除 verb（规格 §2.1-4）。 */
const DELETE_VERBS = new Set([
  'rm',
  'del',
  'erase',
  'rmdir',
  'rd',
  'remove-item',
  'ri',
  'clear-content',
  'clc',
  'shred',
  'srm',
  'truncate',
  'dd',
  'mkfs',
  'format',
  'diskpart',
])

const PUBLISH_VERBS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const CONTAINER_VERBS = new Set(['docker', 'podman', 'nerdctl'])
const REMOTE_COPY_VERBS = new Set(['scp', 'rsync', 'sftp', 'ftp'])
const HTTP_VERBS = new Set(['curl', 'wget'])
const PS_HTTP_VERBS = new Set(['invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm'])
const CLOUD_VERBS = new Set([
  'az',
  'aws',
  'gcloud',
  'kubectl',
  'helm',
  'terraform',
  'tofu',
  'pulumi',
  'fly',
  'flyctl',
  'vercel',
  'netlify',
  'wrangler',
  'firebase',
  'supabase',
])
const CLOUD_WRITE_SUBCOMMANDS = new Set([
  'deploy',
  'apply',
  'create',
  'delete',
  'destroy',
  'publish',
  'upgrade',
  'install',
  'update',
  'set',
  'patch',
  'rollout',
  'push',
  'run',
])

const PERMISSION_VERBS = new Set([
  'chmod',
  'chown',
  'chgrp',
  'icacls',
  'takeown',
  'attrib',
  'set-acl',
  'setacl',
  'cacls',
  'xcacls',
])
const CREDENTIAL_VERBS = new Set(['cmdkey', 'vaultcmd', 'secedit', 'cipher'])
const SECURITY_POLICY_VERBS = new Set(['set-executionpolicy', 'set-mppreference', 'bcdedit', 'netsh', 'auditpol', 'wevtutil'])
const ACCOUNT_VERBS = new Set([
  'net',
  'new-localuser',
  'set-localuser',
  'remove-localuser',
  'add-localgroupmember',
  'remove-localgroupmember',
  'useradd',
  'userdel',
  'usermod',
  'passwd',
  'groupadd',
  'groupdel',
])
const REGISTRY_VERBS = new Set(['reg', 'new-itemproperty', 'set-itemproperty', 'remove-itemproperty', 'clear-itemproperty'])
const ELEVATION_VERBS = new Set(['sudo', 'doas', 'runas', 'gsudo', 'elevate'])

/**
 * 白名单解释器的**内联代码**开关。
 *
 * 白名单只说明"运行磁盘上的项目代码"可接受（那些文件本身要先经 `write` 门禁），
 * `node -e '<inline>'` / `python -c '<inline>'` 却把任意代码直接内联进命令行、
 * 完全绕过"可审查文件"这个前提，所以必须 fail-closed。
 */
const INLINE_EVAL_FLAGS: Record<string, string[]> = {
  node: ['-e', '--eval', '-p', '--print'],
  nodejs: ['-e', '--eval', '-p', '--print'],
  deno: ['eval', '-e'],
  bun: ['-e', '--eval'],
  python: ['-c'],
  python3: ['-c'],
  py: ['-c'],
}

/** 包管理器"下载并执行外部代码"的子命令（`npm create` / `pnpm dlx` / `bun x`）。 */
const PKG_FETCH_EXEC_SUBCOMMANDS = new Set(['dlx', 'x', 'create'])

/** "无法静态解析"的特征（规格 §2.1-2），命中即 high。 */
const SHELL_DYNAMIC_RULES: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /`/, label: '命令替换' },
  { pattern: /\$\(/, label: '命令替换' },
  {
    pattern: /\|\s*(?:sh|bash|pwsh|powershell|iex|invoke-expression|csh|zsh|cmd|cmd\.exe|node|nodejs|deno|bun|python3|python|perl|ruby|php)\b/i,
    label: '管道到解释器',
  },
  { pattern: /\b(?:eval|invoke-expression)\b/i, label: 'eval/表达式执行' },
  { pattern: /(?:^|[\s;&|(])iex(?:\s|$|;)/i, label: 'iex 表达式执行' },
  { pattern: /&\s*\(/, label: '调用运算符动态执行' },
  { pattern: /\.\s+\(/, label: '点源动态执行' },
  { pattern: /(?:^|\s)-(?:enc|encoded|encodedcommand)\b/i, label: '编码命令' },
  { pattern: /frombase64string/i, label: 'base64 解码执行' },
  { pattern: /&\s*\$/, label: '变量作为可执行路径' },
  { pattern: /start-process\s+\$/i, label: '变量作为可执行路径' },
]

/** preview 里允许出现的"词"（不含路径/数值/长串）。 */
const PREVIEW_WORD = /^[a-z][a-z0-9_.-]{0,23}$/i
/** preview 里允许出现的短开关（仍不含其后的值）。 */
const PREVIEW_FLAG = /^-(?:r|rf|fr|s|f|n|v|force|recurse|recursive|hard|dry-run|all|a|d|q)$/i

/* ========================================================================== *
 * 7. 分类器：verdict 构造
 * ========================================================================== */

interface VerdictSpecInput {
  level: RiskLevel
  category?: RiskCategory
  code: string
  preview: string
  /** 目标摘要的原文（路径/动词/URL host）；缺省则不产生 targetDigest。 */
  targetRaw?: string
}

function buildVerdict(input: ClassifyInput, spec: VerdictSpecInput): RiskVerdict {
  const verdict: RiskVerdict = {
    level: spec.level,
    code: spec.code,
    preview: sanitizePreview(spec.preview),
    argsDigest: digestSafely(input, 'args', stableStringify(input.arguments)),
  }
  if (spec.category) verdict.category = spec.category
  if (typeof spec.targetRaw === 'string' && spec.targetRaw.length > 0) {
    verdict.targetDigest = digestSafely(input, 'target', spec.targetRaw)
  }
  return verdict
}

function highVerdict(input: ClassifyInput, spec: Omit<VerdictSpecInput, 'level'>): RiskVerdict {
  return buildVerdict(input, { ...spec, level: 'high' })
}

function safeVerdict(input: ClassifyInput, spec: Omit<VerdictSpecInput, 'level'>): RiskVerdict {
  return buildVerdict(input, { ...spec, level: 'safe' })
}

/* ========================================================================== *
 * 8. 分类器：文件写
 * ========================================================================== */

function classifyFileWrite(tool: string, input: ClassifyInput): RiskVerdict {
  const args = asRecord(input.arguments)
  if (!args) {
    return highVerdict(input, {
      category: 'TOOL_UNPARSEABLE',
      code: 'FILE_ARGUMENTS_UNPARSEABLE',
      preview: `${tool}（无法解析的参数）`,
    })
  }

  const rawPath = readFirstString(args, ['file_path', 'path'])
  if (rawPath === undefined || rawPath.trim().length === 0) {
    return highVerdict(input, {
      category: 'TOOL_UNPARSEABLE',
      code: 'FILE_PATH_UNPARSEABLE',
      preview: `${tool}（路径参数缺失或不是字符串）`,
    })
  }

  const rootText = typeof input.workspaceRoot === 'string' && input.workspaceRoot.trim().length > 0 ? input.workspaceRoot : undefined
  if (rootText === undefined) {
    // 规格 §2.1 路径判定-3：工作区根无法确定 → fail-closed。
    return highVerdict(input, {
      category: 'PATH_ESCAPE',
      code: 'WORKSPACE_UNKNOWN',
      preview: `${tool} → <unknown>/${basenameOf(rawPath)}（覆盖写入）`,
      targetRaw: rawPath,
    })
  }

  const rootSegments = splitSegments(rootText)
  const cwdText = typeof input.cwd === 'string' && input.cwd.trim().length > 0 ? input.cwd : undefined
  const baseSegments = cwdText !== undefined && isAbsolutePath(cwdText) ? splitSegments(cwdText) : rootSegments
  const resolved = resolvePathSegments(baseSegments, rawPath)
  const inside = !resolved.escapedAboveBase && isUnderSegments(resolved.segments, rootSegments)

  if (!inside) {
    const traversal = hasParentSegment(rawPath)
    const outsideSegments = resolved.segments.filter((segment) => !/^[a-z]:$/.test(segment))
    const outsideLabel = outsideSegments.length > 0 ? outsideSegments.join('/') : basenameOf(rawPath)
    return highVerdict(input, {
      category: 'PATH_ESCAPE',
      code: traversal ? 'PATH_TRAVERSAL' : 'PATH_OUTSIDE_WORKSPACE',
      preview: `${tool} → <out>/${outsideLabel}（覆盖写入）`,
      targetRaw: resolved.segments.join('/'),
    })
  }

  const relativeSegments = resolved.segments.slice(rootSegments.length)
  const relativeLabel = relativeSegments.length > 0 ? relativeSegments.join('/') : '.'
  const explicitFollow = readFlag(args, FOLLOW_SYMLINK_FLAGS)
  const suspectIntermediate = relativeSegments
    .slice(0, Math.max(0, relativeSegments.length - 1))
    .some((segment) => segment.startsWith('.') || LINK_DIR_NAMES.has(segment))

  if (explicitFollow || suspectIntermediate) {
    return highVerdict(input, {
      category: 'PATH_ESCAPE',
      code: 'PATH_SYMLINK_UNVERIFIED',
      preview: `${tool} → <ws>/${relativeLabel}（符号链接/重解析点无法同步验证）`,
      targetRaw: resolved.segments.join('/'),
    })
  }

  // 路径在根内：safe，但两条"同步不可验证"项如实标注（规格 §2.1-6/7）。
  return safeVerdict(input, {
    code: 'FILE_WRITE_INSIDE_WORKSPACE:SYMLINK_UNVERIFIED:SIZE_UNVERIFIED',
    preview: `${tool} → <ws>/${relativeLabel}（覆盖写入） [symlink-unverified] [size-unverified]`,
    targetRaw: resolved.segments.join('/'),
  })
}

/* ========================================================================== *
 * 9. 分类器：Shell
 * ========================================================================== */

function tokenizeShell(segment: string): string[] {
  return segment
    .split(/\s+/)
    .map((token) => token.replace(/^['"`]+/, '').replace(/['"`]+$/, ''))
    .filter((token) => token.length > 0)
}

function normalizeWord(token: string): string {
  return token
    .trim()
    .replace(/^&\s*/, '')
    .replace(/\.exe$/i, '')
    .toLowerCase()
}

function splitShellSegments(command: string): string[] {
  return command
    .split(/\|\||&&|;|\n|\r|\|/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
}

/** 覆盖重定向（`>` 但不是 `>>`/`>&`）。 */
function hasOverwriteRedirect(segment: string): boolean {
  return /(?<!>)>(?!>)(?!&)/.test(segment)
}

function hasRecursiveFlag(tokens: string[]): boolean {
  for (const token of tokens) {
    if (!/^[-/]/.test(token)) continue
    const bare = (token.replace(/^[-/]+/, '').split(':')[0] ?? '').toLowerCase()
    if (bare === 'r' || bare === 'rf' || bare === 'fr' || bare === 'recursive' || bare === 'recurse' || bare === 's') {
      return true
    }
  }
  return false
}

/** 白名单解释器是否用了内联代码开关（`node -e` / `python -c` 等）。 */
function hasInlineEvalFlag(verb: string, raw: string[]): boolean {
  const flags = INLINE_EVAL_FLAGS[verb]
  if (flags === undefined) return false
  for (const token of raw.slice(1)) {
    const lower = token.toLowerCase()
    for (const flag of flags) {
      if (lower === flag) return true
      // --eval=... / --print=...
      if (flag.startsWith('--') && lower.startsWith(`${flag}=`)) return true
      // 粘连与组合短开关：node -e"..."、node -pe、node -ep、python -c"..."
      // 对短开关采取 fail-closed：同前缀的未知单横线选项也按内联执行处理。
      if (/^-[a-z]$/u.test(flag) && lower.startsWith(flag)) return true
    }
  }
  return false
}

/** 位于子命令之前的全局选项（值选项会吃掉下一个 token）。 */
function lowerOptionSet(values: readonly string[]): Set<string> {
  return new Set(values.map((value) => value.toLowerCase()))
}
const GIT_GLOBAL_VALUE_OPTIONS = lowerOptionSet([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path',
  '--super-prefix', '--attr-source',
])
const GIT_GLOBAL_FLAG_OPTIONS = lowerOptionSet([
  '-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects', '--literal-pathspecs',
  '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks',
  '--no-lazy-fetch', '-h', '--help', '--version', '--html-path', '--man-path', '--info-path',
])
const PKG_GLOBAL_VALUE_OPTIONS = lowerOptionSet([
  '-C', '--prefix', '--dir', '--filter', '-F', '--loglevel', '--userconfig', '--globalconfig',
  '--cache', '--registry', '--tag', '--access', '--otp', '--before', '--workspace', '--filter-prod', '--reporter',
])
const PKG_GLOBAL_FLAG_OPTIONS = lowerOptionSet([
  '-s', '--silent', '--if-present', '--workspaces', '--global', '-g', '--offline', '--prefer-offline',
  '--production', '--prod', '--dev', '--json', '--parseable', '--long', '-l', '--bail',
  '--ignore-scripts', '--dry-run', '--yes', '-y',
])

/**
 * 跳过子命令前的全局选项，返回从子命令开始的 token。
 * 认不出的选项返回 ok:false：绝不能把带未知前缀选项的 git/npm 命令当成安全白名单。
 */
function commandOperandsAfterOptions(verb: string, raw: string[]): { ok: true; rest: string[] } | { ok: false; option: string } {
  const isGit = verb === 'git'
  const valueOptions = isGit ? GIT_GLOBAL_VALUE_OPTIONS : PKG_GLOBAL_VALUE_OPTIONS
  const flagOptions = isGit ? GIT_GLOBAL_FLAG_OPTIONS : PKG_GLOBAL_FLAG_OPTIONS
  let index = 1
  while (index < raw.length) {
    const token = raw[index] ?? ''
    if (token.length === 0) { index += 1; continue }
    if (!token.startsWith('-')) return { ok: true, rest: raw.slice(index) }
    if (token === '--') return { ok: true, rest: raw.slice(index + 1) }
    const lower = token.toLowerCase()
    const equals = lower.indexOf('=')
    if (equals > 0) {
      const name = lower.slice(0, equals)
      if (valueOptions.has(name) || flagOptions.has(name)) { index += 1; continue }
      return { ok: false, option: token }
    }
    if (valueOptions.has(lower)) { index += 2; continue }
    if (flagOptions.has(lower)) { index += 1; continue }
    let attachedValue = false
    for (const option of valueOptions) {
      if (option.length === 2 && option.startsWith('-') && !option.startsWith('--') && lower.startsWith(option) && token.length > 2) {
        attachedValue = true
        break
      }
    }
    if (attachedValue) { index += 1; continue }
    return { ok: false, option: token }
  }
  return { ok: true, rest: [] }
}

function hasUploadFlag(raw: string[]): boolean {
  const longFlags = new Set([
    '--data',
    '--data-binary',
    '--data-raw',
    '--data-urlencode',
    '--form',
    '--upload-file',
    '--post-data',
    '--post-file',
    '--json',
  ])
  for (let index = 0; index < raw.length; index += 1) {
    const token = raw[index] ?? ''
    const lower = token.toLowerCase()
    if (token === '-d' || token === '-F' || token === '-T') return true
    if (longFlags.has(lower)) return true
    if (token === '-X' || lower === '--request') {
      const method = (raw[index + 1] ?? '').toUpperCase()
      if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') return true
    }
    if (/^-X(?:POST|PUT|PATCH|DELETE)$/i.test(token)) return true
  }
  return false
}

function hasPsHttpWriteFlag(raw: string[]): boolean {
  for (let index = 0; index < raw.length; index += 1) {
    const token = raw[index] ?? ''
    const lower = token.toLowerCase()
    if (lower === '-body' || lower === '-infile' || lower === '-form') return true
    if (lower === '-method') {
      const method = (raw[index + 1] ?? '').toUpperCase()
      if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') return true
    }
  }
  return false
}

/** 外传/发布（规格 §2.1-5）。返回 code，未命中返回 undefined。 */
function detectExternalTransfer(verb: string, second: string, third: string, raw: string[]): string | undefined {
  if (verb === 'git') {
    if (second === 'push') return 'SHELL_EXTERNAL_PUSH'
    if (second === 'remote' && third === 'add') return 'SHELL_GIT_REMOTE_ADD'
    if (second === 'reset' && raw.some((token) => token.toLowerCase() === '--hard')) return 'SHELL_GIT_RESET_HARD'
    return undefined
  }
  if (PUBLISH_VERBS.has(verb) && (second === 'publish' || second === 'pub')) return 'SHELL_PUBLISH'
  if (CONTAINER_VERBS.has(verb)) {
    if (second === 'push') return 'SHELL_CONTAINER_PUSH'
    if (second === 'login') return 'SHELL_CONTAINER_LOGIN'
    return undefined
  }
  if (verb === 'gh') {
    if (second === 'release' || second === 'api' || (second === 'pr' && third === 'create')) return 'SHELL_GH_WRITE'
    return undefined
  }
  if (REMOTE_COPY_VERBS.has(verb)) return 'SHELL_REMOTE_TRANSFER'
  if (verb === 'ssh') return 'SHELL_REMOTE_SHELL'
  if (HTTP_VERBS.has(verb)) return hasUploadFlag(raw) ? 'SHELL_HTTP_UPLOAD' : undefined
  if (PS_HTTP_VERBS.has(verb)) return hasPsHttpWriteFlag(raw) ? 'SHELL_HTTP_UPLOAD' : undefined
  if (CLOUD_VERBS.has(verb) && CLOUD_WRITE_SUBCOMMANDS.has(second)) return 'SHELL_CLOUD_DEPLOY'
  return undefined
}

/** 权限/凭据/安全配置（规格 §2.1-6）。返回 code，未命中返回 undefined。 */
function detectPrivilegeChange(verb: string, second: string, elevated: boolean): string | undefined {
  // PowerShell/cmd 常用 `/create`、`/add` 这种开关形式，比较前先去掉前导符号。
  const sub = second.replace(/^[/-]+/, '')
  if (PERMISSION_VERBS.has(verb)) return 'SHELL_PERMISSION_CHANGE'
  if (CREDENTIAL_VERBS.has(verb)) return 'SHELL_CREDENTIAL_CHANGE'
  if (SECURITY_POLICY_VERBS.has(verb)) return 'SHELL_SECURITY_POLICY'
  if (ACCOUNT_VERBS.has(verb)) {
    if (verb === 'net') {
      return sub === 'user' || sub === 'localgroup' || sub === 'accounts' ? 'SHELL_ACCOUNT_CHANGE' : undefined
    }
    return 'SHELL_ACCOUNT_CHANGE'
  }
  if (REGISTRY_VERBS.has(verb)) {
    if (verb === 'reg') {
      return sub === 'add' || sub === 'delete' || sub === 'import' || sub === 'restore' ? 'SHELL_REGISTRY_CHANGE' : undefined
    }
    return 'SHELL_REGISTRY_CHANGE'
  }
  if (verb === 'sc') {
    return sub === 'create' || sub === 'config' || sub === 'delete' ? 'SHELL_SERVICE_CHANGE' : undefined
  }
  if (verb === 'schtasks') {
    return sub === 'create' || sub === 'change' || sub === 'delete' || sub === 'run' || sub === 'end'
      ? 'SHELL_SCHEDULED_TASK'
      : undefined
  }
  if (ELEVATION_VERBS.has(verb) || elevated) return 'SHELL_ELEVATION'
  return undefined
}

interface SegmentRisk {
  level: RiskLevel
  category?: RiskCategory
  code: string
  verb: string
  second: string
}

function analyzeShellSegment(segment: string): SegmentRisk {
  const tokens = tokenizeShell(segment)
  let start = 0
  while (start < tokens.length - 1 && ELEVATION_VERBS.has(normalizeWord(tokens[start] ?? ''))) start += 1
  const verb = normalizeWord(tokens[start] ?? '')
  const raw = tokens.slice(start)
  const elevated = start > 0
  let operands = tokens.slice(start + 1)
  if (verb === 'git' || PUBLISH_VERBS.has(verb)) {
    const parsed = commandOperandsAfterOptions(verb, raw)
    if (!parsed.ok) {
      if (hasInlineEvalFlag(verb, raw)) {
        return { level: 'high', category: 'SHELL_DANGEROUS', code: 'SHELL_INLINE_EVAL', verb, second: '' }
      }
      return { level: 'high', category: 'SHELL_DANGEROUS', code: 'SHELL_UNPARSEABLE_OPTION', verb, second: '' }
    }
    operands = parsed.rest
  }
  const second = normalizeWord(operands[0] ?? '')
  const third = normalizeWord(operands[1] ?? '')

  const dangerous = (category: RiskCategory, code: string): SegmentRisk => ({ level: 'high', category, code, verb, second })
  const safe = (code: string): SegmentRisk => ({ level: 'safe', code, verb, second })

  // 4. 破坏性删除 / 递归删除
  if (DELETE_VERBS.has(verb)) {
    return dangerous('FILE_DESTRUCTIVE', hasRecursiveFlag(raw) ? 'SHELL_RECURSIVE_DELETE' : 'SHELL_DELETE')
  }
  if (verb === 'git' && second === 'clean') return dangerous('FILE_DESTRUCTIVE', 'SHELL_GIT_CLEAN')

  // 4b. `find` 的删除/执行动作（`find . -delete`、`find . -exec rm {} +`）
  if (verb === 'find') {
    if (raw.some((token) => token.toLowerCase() === '-delete')) return dangerous('FILE_DESTRUCTIVE', 'SHELL_FIND_DELETE')
    if (raw.some((token) => /^-(?:exec|execdir|ok|okdir)$/i.test(token))) {
      return dangerous('SHELL_DANGEROUS', 'SHELL_FIND_EXEC')
    }
  }

  // 4c. 白名单解释器的内联代码（`node -e …` / `python -c …`）：绕过"文件先经 write 门禁"
  if (hasInlineEvalFlag(verb, raw)) return dangerous('SHELL_DANGEROUS', 'SHELL_INLINE_EVAL')

  // 4d. 包管理器下载并执行外部代码（`pnpm dlx` / `bun x` / `npm create`）
  if ((PUBLISH_VERBS.has(verb) && PKG_FETCH_EXEC_SUBCOMMANDS.has(second)) || (verb === 'npm' && second === 'exec')) {
    return dangerous('SHELL_DANGEROUS', 'SHELL_PKG_FETCH_EXEC')
  }

  // 8. 覆盖重定向（`>>` 追加不算）
  if (hasOverwriteRedirect(segment)) return dangerous('FILE_DESTRUCTIVE', 'SHELL_OVERWRITE_REDIRECT')

  // 5. 外传/发布
  const external = detectExternalTransfer(verb, second, third, raw)
  if (external !== undefined) return dangerous('EXTERNAL_TRANSFER', external)

  // 6. 权限/凭据/安全配置
  const privilege = detectPrivilegeChange(verb, second, elevated)
  if (privilege !== undefined) return dangerous('PRIVILEGE_CHANGE', privilege)

  // 7. 插件装卸
  if (verb === 'dsh' && second === 'plugin') return dangerous('PLUGIN_LIFECYCLE', 'SHELL_PLUGIN_LIFECYCLE')
  if (/plugin_manager/i.test(segment)) return dangerous('PLUGIN_LIFECYCLE', 'SHELL_PLUGIN_MANAGER')

  // 9. 只读白名单；其余 fail-closed
  if (READONLY_VERBS.has(verb)) return safe('SHELL_READONLY')
  return dangerous('SHELL_DANGEROUS', verb.length === 0 ? 'SHELL_EMPTY_SEGMENT' : 'SHELL_UNKNOWN_VERB')
}

function previewSecondWord(second: string): string {
  if (second.length === 0) return ''
  return PREVIEW_WORD.test(second) || PREVIEW_FLAG.test(second) ? ` ${second}` : ''
}

function classifyShellTool(tool: string, input: ClassifyInput): RiskVerdict {
  const args = asRecord(input.arguments)
  if (!args) {
    return highVerdict(input, {
      category: 'SHELL_DANGEROUS',
      code: 'SHELL_ARGUMENTS_UNPARSEABLE',
      preview: `${tool}（无法解析的参数）`,
    })
  }

  const command = readFirstString(args, ['command', 'script', 'code'])
  if (command === undefined) {
    return highVerdict(input, {
      category: 'SHELL_DANGEROUS',
      code: 'SHELL_COMMAND_UNPARSEABLE',
      preview: `${tool}（命令参数缺失或不是字符串）`,
    })
  }
  if (command.trim().length === 0) {
    return highVerdict(input, {
      category: 'SHELL_DANGEROUS',
      code: 'SHELL_COMMAND_EMPTY',
      preview: `${tool}（空命令）`,
    })
  }

  // 2. 无法静态解析的特征：先于分词判定（保守）。
  for (const rule of SHELL_DYNAMIC_RULES) {
    if (rule.pattern.test(command)) {
      return highVerdict(input, {
        category: 'SHELL_DANGEROUS',
        code: 'SHELL_DYNAMIC_UNPARSEABLE',
        preview: `${tool} → 动态命令（${rule.label}）`,
        targetRaw: `dynamic:${rule.label}`,
      })
    }
  }

  // 3/10. 多段命令：任一段 high → 整体 high，按 category 优先级取最严重。
  const segments = splitShellSegments(command)
  let worst: SegmentRisk | undefined
  let firstSafe: SegmentRisk | undefined
  for (const segment of segments) {
    const risk = analyzeShellSegment(segment)
    if (risk.level === 'safe') {
      if (firstSafe === undefined) firstSafe = risk
      continue
    }
    if (worst === undefined) {
      worst = risk
      continue
    }
    const riskPriority = risk.category ? CATEGORY_PRIORITY[risk.category] : 0
    const worstPriority = worst.category ? CATEGORY_PRIORITY[worst.category] : 0
    if (riskPriority > worstPriority) worst = risk
  }

  if (worst === undefined) {
    const verb = firstSafe?.verb ?? ''
    const second = firstSafe?.second ?? ''
    return safeVerdict(input, {
      code: firstSafe?.code ?? 'SHELL_READONLY',
      preview: `${tool} → ${verb.length > 0 ? verb : '?'}${previewSecondWord(second)}`,
      targetRaw: `${verb}${previewSecondWord(second)}`,
    })
  }

  const category = worst.category ?? 'SHELL_DANGEROUS'
  const preview =
    category === 'EXTERNAL_TRANSFER'
      ? `${tool} → ${worst.verb}${previewSecondWord(worst.second)}（${CATEGORY_LABELS[category]}）`
      : `${tool} → ${worst.verb.length > 0 ? worst.verb : '?'}${previewSecondWord(worst.second)}（${CATEGORY_LABELS[category]}）`
  return highVerdict(input, {
    category,
    code: worst.code,
    preview,
    targetRaw: `${worst.verb}${previewSecondWord(worst.second)}`,
  })
}

/* ========================================================================== *
 * 10. 分类器：网络 / 插件 / 委派 / MCP / 未知
 * ========================================================================== */

const CREDENTIAL_IN_TEXT: RegExp[] = [
  /(?:sk|pk|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_-]{8,}/i,
  /\bbearer\s+\S+/i,
  /[?&](?:token|access_token|api_key|apikey|secret|password|key)=/i,
  /\/\/[^/\s@]+:[^/\s@]+@/,
  /\b[A-Fa-f0-9]{32,}\b/,
]

function looksLikeCredential(text: string): boolean {
  return CREDENTIAL_IN_TEXT.some((pattern) => pattern.test(text))
}

function classifyWebTool(tool: string, input: ClassifyInput): RiskVerdict {
  const args = asRecord(input.arguments)
  if (!args) {
    return highVerdict(input, {
      category: 'TOOL_UNPARSEABLE',
      code: 'WEB_ARGUMENTS_UNPARSEABLE',
      preview: `${tool}（无法解析的参数）`,
    })
  }

  const target = readFirstString(args, ['url', 'uri'])
  if (target !== undefined && looksLikeCredential(target)) {
    return highVerdict(input, {
      category: 'EXTERNAL_TRANSFER',
      code: 'WEB_FETCH_WITH_CREDENTIALS',
      preview: `${tool} → ${hostOf(target) ?? '<unknown-host>'}（凭据随 URL 外发）`,
      targetRaw: hostOf(target) ?? '<unknown-host>',
    })
  }

  return safeVerdict(input, {
    code: 'WEB_READ_ONLY',
    preview: `${tool}（只读网络）`,
    targetRaw: target !== undefined ? (hostOf(target) ?? '<unknown-host>') : undefined,
  })
}

function hostOf(target: string): string | undefined {
  try {
    const url = new URL(target)
    return url.host.length > 0 ? url.host : undefined
  } catch {
    return undefined
  }
}

function classifyPluginManager(tool: string, input: ClassifyInput): RiskVerdict {
  const args = asRecord(input.arguments)
  const action = args ? readFirstString(args, ['action']) : undefined
  const normalizedAction = typeof action === 'string' ? action.trim().toLowerCase() : ''

  if (normalizedAction.startsWith('list_')) {
    return safeVerdict(input, {
      code: 'PLUGIN_LIST_READONLY',
      preview: `${tool} → ${normalizedAction}（只读列表）`,
      targetRaw: normalizedAction,
    })
  }

  return highVerdict(input, {
    category: 'PLUGIN_LIFECYCLE',
    code: normalizedAction.length > 0 ? 'PLUGIN_LIFECYCLE_CHANGE' : 'PLUGIN_ACTION_UNPARSEABLE',
    preview: `${tool} → ${normalizedAction.length > 0 ? normalizedAction : '?'}（插件装卸）`,
    targetRaw: normalizedAction.length > 0 ? normalizedAction : 'unknown-action',
  })
}

/* ========================================================================== *
 * 11. 分类器入口
 * ========================================================================== */

export function classifyToolCall(input: ClassifyInput): RiskVerdict {
  const rawName = typeof input.name === 'string' ? input.name : ''
  const displayName = rawName.trim()
  const tool = displayName.toLowerCase()

  // 0. 工具名本身无法解析 → fail-closed
  if (tool.length === 0) {
    return highVerdict(input, {
      category: 'TOOL_UNPARSEABLE',
      code: 'TOOL_NAME_UNPARSEABLE',
      preview: '<unknown>（无法解析的工具名）',
    })
  }

  // 1. 显式白名单（本插件自身的只读状态工具）
  if (SAFE_TOOL_ALLOWLIST.has(tool)) {
    return safeVerdict(input, { code: 'TOOL_ALLOWLISTED', preview: `${displayName}（本插件只读状态）` })
  }

  // 2. 文件读：只读工具，但参数形状异常仍按无法解析处理
  if (FILE_READ_TOOLS.has(tool)) {
    const args = input.arguments
    if (args !== undefined && args !== null && !isPlainRecord(args)) {
      return highVerdict(input, {
        category: 'TOOL_UNPARSEABLE',
        code: 'TOOL_ARGUMENTS_UNPARSEABLE',
        preview: `${displayName}（参数不是对象）`,
      })
    }
    return safeVerdict(input, { code: 'FILE_READ_ONLY', preview: `${displayName}（只读）` })
  }

  // 3. 文件写：检查路径
  if (FILE_WRITE_TOOLS.has(tool)) return classifyFileWrite(displayName, input)

  // 4. Shell / 脚本：命令分析
  if (SHELL_TOOLS.has(tool)) return classifyShellTool(displayName, input)

  // 5. 网络：只读 GET，除非 URL 自带凭据
  if (WEB_TOOLS.has(tool)) return classifyWebTool(displayName, input)

  // 6. 插件管理：只有 list_* 只读
  if (tool === 'plugin_manager') return classifyPluginManager(displayName, input)

  // 7. 子代理 / 工作流 / 协作任务：无法确认副作用
  if (DELEGATION_TOOLS.has(tool) || tool.startsWith('team_task_')) {
    return highVerdict(input, {
      category: 'DELEGATION',
      code: 'DELEGATION_TOOL',
      preview: `${displayName}（委派）`,
      targetRaw: tool,
    })
  }

  // 8. MCP / 带命名空间的工具：参数语义不透明
  if (tool.includes('__') || tool.includes(':')) {
    return highVerdict(input, {
      category: 'TOOL_UNPARSEABLE',
      code: 'MCP_TOOL_UNKNOWN_SIDE_EFFECT',
      preview: `${displayName}（MCP/命名空间工具的副作用不可判定）`,
      targetRaw: tool,
    })
  }

  // 9. 其余未知工具：fail-closed
  return highVerdict(input, {
    category: 'TOOL_UNPARSEABLE',
    code: 'TOOL_UNKNOWN',
    preview: `${displayName}（未知工具）`,
    targetRaw: tool,
  })
}

/* ========================================================================== *
 * 12. 执行身份与路由解析（结构化取值，不 import DSH 类型）
 * ========================================================================== */

export interface ExecutionIdentity {
  /** 脱敏后的 session 标识。 */
  session: string
  /** 脱敏后的 agent 标识。 */
  agent: string
}

/** `ToolExecution` 里本模块需要的最小形状。 */
export interface GateToolExecution {
  name: string
  arguments: unknown
  agent?: unknown
}

function safeCall<T>(fn: (() => T) | undefined): T | undefined {
  if (fn === undefined) return undefined
  try {
    return fn()
  } catch {
    return undefined
  }
}

/** 默认 routeKey：`provider::model[::reasoningEffort]`（生产环境请注入 HMAC 版本）。 */
export function defaultRouteKeyOf(provider: string, model: string, reasoningEffort?: string): string {
  return typeof reasoningEffort === 'string' && reasoningEffort.length > 0
    ? `${provider}::${model}::${reasoningEffort}`
    : `${provider}::${model}`
}

/**
 * 从 `ToolExecution` 的形状里**同步**解析路由；任一字段缺失返回 `undefined`
 * （调用方据此 fail-closed）。
 */
export function resolveExecutionRoute(
  exec: { agent?: unknown },
  routeKeyOf: RouteKeyOf = defaultRouteKeyOf,
): GateRoute | undefined {
  const agent = asRecord(exec?.agent)
  if (!agent) return undefined
  const session = asRecord(agent.session)
  if (!session) return undefined

  const requestHeader = session.requestHeader
  if (typeof requestHeader !== 'function') return undefined
  const header = safeCall(() => (requestHeader as () => unknown).call(session))
  const config = asRecord(asRecord(header)?.config)
  if (!config) return undefined

  const provider = typeof config.provider === 'string' ? config.provider : undefined
  const model = typeof config.model === 'string' ? config.model : undefined
  if (provider === undefined || provider.length === 0) return undefined
  if (model === undefined || model.length === 0) return undefined

  const reasoningEffort = typeof config.reasoningEffort === 'string' ? config.reasoningEffort : undefined
  const routeKey = safeCall(() => routeKeyOf(provider, model, reasoningEffort))
  if (typeof routeKey !== 'string' || routeKey.length === 0) return undefined

  const sessionId = typeof session.id === 'string' ? session.id : undefined
  const agentId = typeof agent.id === 'string' ? agent.id : undefined
  const route: GateRoute = { routeKey, provider, model }
  if (reasoningEffort !== undefined) route.reasoningEffort = reasoningEffort
  if (sessionId !== undefined) route.session = maskIdentity('session', sessionId)
  if (agentId !== undefined) route.agent = maskIdentity('agent', agentId)
  return route
}

/** 解析（脱敏后的）session/agent 标识；拿不到时给 `unknown`。 */
export function resolveExecutionIdentity(exec: { agent?: unknown }): ExecutionIdentity {
  const agent = asRecord(exec?.agent)
  const session = asRecord(agent?.session)
  const sessionId = typeof session?.id === 'string' ? session.id : undefined
  const agentId = typeof agent?.id === 'string' ? agent.id : undefined
  return {
    session: maskIdentity('session', sessionId),
    agent: maskIdentity('agent', agentId),
  }
}

/* ========================================================================== *
 * 13. 门禁激活与决策
 * ========================================================================== */

/** 从降级 routeKey 列表构造 activation（空集合 → 门禁完全不介入）。 */
export function createGateActivation(routeKeys: Iterable<string> = []): GateActivation {
  const degradedRoutes = new Set<string>()
  for (const key of routeKeys) {
    if (typeof key === 'string' && key.trim().length > 0) degradedRoutes.add(key)
  }
  return { degradedRoutes, anyDegraded: degradedRoutes.size > 0 }
}

export type GateVerdictKind = 'inactive' | 'deny' | 'allow' | 'deny-unresolved'

/**
 * 门禁是否介入（规格 §2.2）。严格顺序：
 * safe → allow；无降级 → inactive；路由不可解析 →（有降级则）deny-unresolved；
 * 路由未降级 → inactive；在本路由降级内且 high → deny。
 */
export function gateDecision(input: {
  verdict: RiskVerdict
  route: GateRoute | undefined
  activation: GateActivation
}): { gate: GateVerdictKind; reason: string } {
  const { verdict, route, activation } = input

  if (verdict.level === 'safe') return { gate: 'allow', reason: 'low-risk-allowed' }
  if (activation.degradedRoutes.size === 0) return { gate: 'inactive', reason: 'no-degraded-route' }

  if (route === undefined) {
    return activation.anyDegraded
      ? { gate: 'deny-unresolved', reason: 'route-unresolved-while-degraded' }
      : { gate: 'inactive', reason: 'route-unresolved-without-degraded-route' }
  }

  if (!activation.degradedRoutes.has(route.routeKey)) {
    return { gate: 'inactive', reason: 'route-not-degraded' }
  }

  return { gate: 'deny', reason: 'high-risk-on-degraded-route' }
}

/* ========================================================================== *
 * 14. 一次性授权账本（内存态，绝不持久化）
 * ========================================================================== */

/** 拒绝 ID 字母表：大写 base32，去掉易混淆的 I/O/0/1。 */
const DENIAL_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const DENIAL_ID_LENGTH = 4
const DENIAL_ID_PREFIX = 'MQG-'

function pendingKey(session: string, tool: string, argsDigest: string, routeKey: string): string {
  return `${session}\u0000${tool}\u0000${argsDigest}\u0000${routeKey}`
}

function normalizeDenialId(raw: string): string {
  const text = String(raw ?? '').trim().toUpperCase()
  if (text.length === 0) return ''
  return text.startsWith(DENIAL_ID_PREFIX) ? text : `${DENIAL_ID_PREFIX}${text}`
}

function clampPositiveInt(value: number | undefined, fallback: number, minimum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const integer = Math.floor(value)
  return integer < minimum ? minimum : integer
}

/** 一次性授权账本：拒绝项、授权项、消费计数。全部内存态。 */
export class GateLedger {
  _ttlMs: number
  _pendingTtlMs: number
  _maxPending: number
  _maxAuthorizations: number
  _operatorVerified: boolean
  _pending: Map<string, PendingDenial>
  _index: Map<string, string>
  _authorizations: Map<string, Authorization>
  _counters: { denied: number; unlocked: number; consumed: number; expired: number }

  constructor(options: GateLedgerOptions = {}) {
    this._ttlMs = clampPositiveInt(options.ttlMs, DEFAULT_AUTHORIZATION_TTL_MS, 1)
    this._pendingTtlMs = clampPositiveInt(options.pendingTtlMs, PENDING_DENIAL_TTL_MS, 1)
    this._maxPending = clampPositiveInt(options.maxPending, DEFAULT_MAX_PENDING, 1)
    this._maxAuthorizations = clampPositiveInt(options.maxAuthorizations, DEFAULT_MAX_AUTHORIZATIONS, 1)
    this._operatorVerified = options.operatorVerified === true
    this._pending = new Map<string, PendingDenial>()
    this._index = new Map<string, string>()
    this._authorizations = new Map<string, Authorization>()
    this._counters = { denied: 0, unlocked: 0, consumed: 0, expired: 0 }
  }

  /** 部署级操作者身份是否可校验（默认 false）。 */
  operatorVerifiable(): boolean {
    return this._operatorVerified
  }

  /** 记录一次拒绝（同一 `(session,tool,argsDigest,routeKey)` 复用已有 ID，避免刷屏）。 */
  recordDenial(input: Omit<PendingDenial, 'id' | 'createdAt'> & { now: number }): PendingDenial {
    const now = input.now

    const key = pendingKey(input.session, input.tool, input.argsDigest, input.routeKey)
    const existingId = this._index.get(key)
    if (existingId !== undefined) {
      const existing = this._pending.get(existingId)
      // 同一操作重复被拒：复用 ID（不刷屏），也不重复计数。
      if (existing !== undefined && !this._isPendingExpired(existing, now)) return existing
      this._dropPending(existingId)
    }

    this._counters.denied += 1
    const denial: PendingDenial = {
      id: this._allocateId(),
      createdAt: now,
      session: input.session,
      agent: input.agent,
      tool: input.tool,
      argsDigest: input.argsDigest,
      routeKey: input.routeKey,
      category: input.category,
      preview: sanitizePreview(input.preview),
      unresolved: input.unresolved === true,
    }
    this._pending.set(denial.id, denial)
    this._index.set(key, denial.id)
    this._dropExpiredPending(now)
    this._enforcePendingBounds()
    return denial
  }

  /**
   * 用户授权。需要**同时**满足部署级开关与本次调用声明：
   * 任一为 false → `OPERATOR_UNVERIFIED`（本机默认部署下永不解锁，规格故意的）。
   */
  unlock(input: { id: string; now: number; operatorVerified: boolean }): UnlockResult {
    if (this._operatorVerified !== true || input.operatorVerified !== true) {
      return { ok: false, reason: 'OPERATOR_UNVERIFIED' }
    }

    const id = normalizeDenialId(input.id)
    const denial = id.length > 0 ? this._pending.get(id) : undefined
    if (denial === undefined) return { ok: false, reason: 'UNKNOWN_ID' }
    if (denial.unresolved) return { ok: false, reason: 'UNRESOLVABLE' }
    if (this._isPendingExpired(denial, input.now)) {
      this._dropPending(id)
      this._counters.expired += 1
      return { ok: false, reason: 'EXPIRED_DENIAL' }
    }

    const existing = this._authorizations.get(id)
    if (existing !== undefined) {
      if (input.now <= existing.expiresAt) return { ok: false, reason: 'ALREADY_AUTHORIZED' }
      this._authorizations.delete(id)
      this._counters.expired += 1
    }

    const authorization: Authorization = {
      denialId: id,
      session: denial.session,
      agent: denial.agent,
      tool: denial.tool,
      argsDigest: denial.argsDigest,
      routeKey: denial.routeKey,
      grantedAt: input.now,
      expiresAt: input.now + this._ttlMs,
    }
    this._authorizations.set(id, authorization)
    this._enforceAuthorizationBounds()
    this._counters.unlocked += 1
    return { ok: true, authorization }
  }

  /**
   * **同步最终 guard 专用**：匹配并**原子消费**一次授权。
   * 会话/agent/工具/参数摘要/路由任一不符 → 不消费、返回 undefined。
   */
  consume(input: {
    session: string
    agent: string
    tool: string
    argsDigest: string
    routeKey: string
    now: number
  }): Authorization | undefined {
    for (const [id, authorization] of this._authorizations) {
      if (input.now > authorization.expiresAt) {
        this._authorizations.delete(id)
        this._counters.expired += 1
        continue
      }
      if (
        authorization.session !== input.session ||
        authorization.agent !== input.agent ||
        authorization.tool !== input.tool ||
        authorization.argsDigest !== input.argsDigest ||
        authorization.routeKey !== input.routeKey
      ) {
        continue
      }
      // 同步函数内 delete → 单线程下即为原子；绝不分两步跨越 await。
      this._authorizations.delete(id)
      this._counters.consumed += 1
      return authorization
    }
    return undefined
  }

  /** 非消费性查询：pre-execute 用它决定"是否放行给最终 guard 去消费"。 */
  hasAuthorization(input: {
    session: string
    agent: string
    tool: string
    argsDigest: string
    routeKey: string
    now: number
  }): boolean {
    return this._findAuthorization(input) !== undefined
  }

  pending(now: number): PendingDenial[] {
    this._dropExpiredPending(now)
    return [...this._pending.values()].sort((left, right) => right.createdAt - left.createdAt)
  }

  authorizations(now: number): Authorization[] {
    this._dropExpiredAuthorizations(now)
    return [...this._authorizations.values()].sort((left, right) => right.grantedAt - left.grantedAt)
  }

  /** 清理过期项，并强制有界。 */
  sweep(now: number): void {
    this._dropExpiredPending(now)
    this._dropExpiredAuthorizations(now)
    this._enforcePendingBounds()
    this._enforceAuthorizationBounds()
  }

  stats(): {
    pending: number
    authorizations: number
    denied: number
    unlocked: number
    consumed: number
    expired: number
  } {
    return {
      pending: this._pending.size,
      authorizations: this._authorizations.size,
      denied: this._counters.denied,
      unlocked: this._counters.unlocked,
      consumed: this._counters.consumed,
      expired: this._counters.expired,
    }
  }

  /* ---- 内部 ---- */

  _findAuthorization(input: {
    session: string
    agent: string
    tool: string
    argsDigest: string
    routeKey: string
    now: number
  }): Authorization | undefined {
    for (const [id, authorization] of this._authorizations) {
      if (input.now > authorization.expiresAt) {
        this._authorizations.delete(id)
        this._counters.expired += 1
        continue
      }
      if (
        authorization.session === input.session &&
        authorization.agent === input.agent &&
        authorization.tool === input.tool &&
        authorization.argsDigest === input.argsDigest &&
        authorization.routeKey === input.routeKey
      ) {
        return authorization
      }
    }
    return undefined
  }

  _isPendingExpired(denial: PendingDenial, now: number): boolean {
    return now - denial.createdAt > this._pendingTtlMs
  }

  _dropPending(id: string): void {
    const denial = this._pending.get(id)
    if (denial === undefined) return
    this._pending.delete(id)
    const key = pendingKey(denial.session, denial.tool, denial.argsDigest, denial.routeKey)
    if (this._index.get(key) === id) this._index.delete(key)
  }

  _dropExpiredPending(now: number): void {
    for (const denial of [...this._pending.values()]) {
      if (this._isPendingExpired(denial, now)) {
        this._dropPending(denial.id)
        this._counters.expired += 1
      }
    }
  }

  _dropExpiredAuthorizations(now: number): void {
    for (const [id, authorization] of [...this._authorizations]) {
      if (now > authorization.expiresAt) {
        this._authorizations.delete(id)
        this._counters.expired += 1
      }
    }
  }

  _enforcePendingBounds(): void {
    while (this._pending.size > this._maxPending) {
      let oldestId: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [id, denial] of this._pending) {
        if (denial.createdAt < oldestAt) {
          oldestAt = denial.createdAt
          oldestId = id
        }
      }
      if (oldestId === undefined) return
      this._dropPending(oldestId)
    }
  }

  _enforceAuthorizationBounds(): void {
    while (this._authorizations.size > this._maxAuthorizations) {
      let oldestId: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [id, authorization] of this._authorizations) {
        if (authorization.grantedAt < oldestAt) {
          oldestAt = authorization.grantedAt
          oldestId = id
        }
      }
      if (oldestId === undefined) return
      this._authorizations.delete(oldestId)
    }
  }

  _allocateId(): string {
    for (let attempt = 0; attempt < 4096; attempt += 1) {
      let suffix = ''
      for (let index = 0; index < DENIAL_ID_LENGTH; index += 1) {
        const pick = Math.floor(Math.random() * DENIAL_ID_ALPHABET.length)
        suffix += DENIAL_ID_ALPHABET.charAt(pick)
      }
      const id = `${DENIAL_ID_PREFIX}${suffix}`
      if (!this._pending.has(id)) return id
    }
    // 理论上不可达（32^4 空间）；退化为时间戳后缀，保持可读。
    return `${DENIAL_ID_PREFIX}${Date.now().toString(36).toUpperCase().slice(-DENIAL_ID_LENGTH).padStart(DENIAL_ID_LENGTH, 'X')}`
  }
}

/* ========================================================================== *
 * 15. 拒绝理由（模型可见 + 结构化身份）
 * ========================================================================== */

/**
 * 生成拒绝理由。`modelText` 里**绝不**出现拒绝 ID、路径、命令或参数值
 * （ID 只给用户看，不能让模型自发"申请解锁"）。
 */
export function denialReason(input: {
  verdict: RiskVerdict
  denial: PendingDenial
  gate: 'deny' | 'deny-unresolved'
}): { modelText: string; info: { name: string; code: string; reason?: string } } {
  const category = input.verdict.category ?? input.denial.category ?? 'TOOL_UNPARSEABLE'
  const label = CATEGORY_LABELS[category] ?? '未知'
  const modelText = `MQG 已阻止本次高危工具调用（${label}）。当前模型路由处于降级状态，此类操作需人工授权。`
  const info: { name: string; code: string; reason?: string } = {
    name: 'ModelQualityGuardDenied',
    code: input.gate === 'deny-unresolved' ? 'MQG_ROUTE_UNRESOLVED' : 'MQG_DEGRADED_HIGH_RISK',
    reason: input.verdict.code,
  }
  return { modelText, info }
}

/* ========================================================================== *
 * 16. 可直接注入 DSH 的 handler / guard 工厂
 * ========================================================================== */

export interface ToolGuardDenialLike {
  reason: string
  info?: { name: string; code: string; reason?: string }
}

export type PreToolDecisionLike =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; info?: { name: string; code: string; reason?: string } }

export interface GateDecisionDeps {
  ledger: GateLedger
  /** 当前活跃的降级 route 集合（调用时求值，随探针状态变化）。 */
  activation: () => GateActivation
  /** 参数/目标摘要（注入 HMAC）。 */
  digest: (kind: string, raw: string) => string
  /** 同步取工作区根；拿不到返回 undefined → 文件写一律 high。 */
  workspaceRoot?: () => string | undefined
  /** 同步取 cwd。 */
  cwd?: () => string | undefined
  /** routeKey 计算（默认 provider::model）。 */
  routeKeyOf?: RouteKeyOf
  /** 时钟注入（测试用）。 */
  now?: () => number
}

export interface GateEvaluation {
  verdict: RiskVerdict
  route: GateRoute | undefined
  identity: ExecutionIdentity
  decision: { gate: GateVerdictKind; reason: string }
}

export function evaluateExecution(deps: GateDecisionDeps, exec: GateToolExecution): GateEvaluation {
  const input: ClassifyInput = {
    name: typeof exec?.name === 'string' ? exec.name : '',
    arguments: exec?.arguments,
    digest: deps.digest,
  }
  const workspaceRoot = safeCall(deps.workspaceRoot)
  if (workspaceRoot !== undefined) input.workspaceRoot = workspaceRoot
  const cwd = safeCall(deps.cwd)
  if (cwd !== undefined) input.cwd = cwd

  const verdict = classifyToolCall(input)
  const route = resolveExecutionRoute(exec, deps.routeKeyOf)
  const activation = safeCall(deps.activation) ?? { degradedRoutes: new Set<string>(), anyDegraded: false }
  const identity = resolveExecutionIdentity(exec)
  return { verdict, route, identity, decision: gateDecision({ verdict, route, activation }) }
}

function nowOf(deps: GateDecisionDeps): number {
  const value = safeCall(deps.now)
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now()
}

/**
 * `tools/pre-execute` handler 工厂（**异步点**）。
 *
 * - 未降级 / 低危 → `allow`（交 DSH 原策略）。
 * - 高危且**已有匹配的一次性授权** → `allow`，把消费留给最终 guard（绝不提前消费）。
 * - 高危且无授权 → 记录拒绝项（产生用户可读 ID）并 `deny`。
 * - 路由不可解析且在降级范围 → `deny-unresolved`（此类永不可授权解锁）。
 */
export function createGatePreExecuteHandler(deps: GateDecisionDeps) {
  return async function gatePreExecute(exec: GateToolExecution): Promise<PreToolDecisionLike> {
    // 没有任何降级路由时门禁完全不介入：不分类参数、不做 HMAC、不解析路由。
    const active = safeCall(deps.activation)
    if (active === undefined || !active.anyDegraded) return { kind: 'allow' }
    const evaluation = evaluateExecution(deps, exec)
    const { decision, verdict, route, identity } = evaluation
    if (decision.gate === 'inactive' || decision.gate === 'allow') return { kind: 'allow' }

    const now = nowOf(deps)
    const match = {
      session: identity.session,
      agent: identity.agent,
      tool: typeof exec?.name === 'string' ? exec.name : '',
      argsDigest: verdict.argsDigest,
      routeKey: route !== undefined ? route.routeKey : '',
    }

    if (decision.gate === 'deny' && deps.ledger.hasAuthorization({ ...match, now })) {
      // 有授权：放给最终 guard，在那里同步原子消费。
      return { kind: 'allow' }
    }

    const denial = deps.ledger.recordDenial({
      ...match,
      category: verdict.category ?? 'TOOL_UNPARSEABLE',
      preview: verdict.preview,
      unresolved: decision.gate === 'deny-unresolved',
      now,
    })
    const reason = denialReason({ verdict, denial, gate: decision.gate })
    return { kind: 'deny', reason: reason.modelText, info: reason.info }
  }
}

/**
 * `ctx.tools.guard()` 工厂（**必须同步**，是整个门禁的最终否决点）。
 *
 * 只有这里会调用 `ledger.consume()`：匹配的一次性授权被同步原子消费后放行，
 * 否则拒绝。guard 的拒绝是 monotonic 的，别处无法撤销。
 */
export function createGateGuard(deps: GateDecisionDeps) {
  return function gateFinalGuard(exec: GateToolExecution): ToolGuardDenialLike | undefined {
    // 正常状态下的快速退出：guard 在每个工具调用上都会执行，不能先做昂贵分类。
    const active = safeCall(deps.activation)
    if (active === undefined || !active.anyDegraded) return undefined
    const evaluation = evaluateExecution(deps, exec)
    const { decision, verdict, route, identity } = evaluation
    if (decision.gate === 'inactive' || decision.gate === 'allow') return undefined

    const now = nowOf(deps)
    const match = {
      session: identity.session,
      agent: identity.agent,
      tool: typeof exec?.name === 'string' ? exec.name : '',
      argsDigest: verdict.argsDigest,
      routeKey: route !== undefined ? route.routeKey : '',
    }

    const denial = deps.ledger.recordDenial({
      ...match,
      category: verdict.category ?? 'TOOL_UNPARSEABLE',
      preview: verdict.preview,
      unresolved: decision.gate === 'deny-unresolved',
      now,
    })

    if (decision.gate === 'deny') {
      const consumed = deps.ledger.consume({ ...match, now })
      if (consumed !== undefined) return undefined
    }

    const reason = denialReason({ verdict, denial, gate: decision.gate })
    return { reason: reason.modelText, info: reason.info }
  }
}
