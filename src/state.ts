/**
 * 持久化层：只允许三个长期文件（§3.6）。
 *
 *   telemetry.jsonl  L0 白名单数据（每次 attempt 一条）
 *   audit.jsonl      归属/修复/清理记录（Step 1 只写 error/abort attribution）
 *   state.jsonl      meta（hashKey）与 store 版本
 *
 * 写入策略：**同进程 Promise 链串行化** + **跨进程 `withFileLock`** + `appendFile`
 * 追加。不要用 `writeFileAtomic`：那是整文件替换，会丢并发追加。
 */

import { appendFile, chmod, mkdir, open as openFile, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { Repair, StoreVersionRecord, TelemetryMeta } from './types.ts'

/** 单条记录上限：JSON.stringify 后不得超过 8 KiB（§3.6）。 */
export const MAX_RECORD_BYTES = 8 * 1024
/** 增量读取时校验“文件未被替换”的尾部锚点字节数。 */
export const TAIL_ANCHOR_BYTES = 128
/** 跨进程锁等待上限（§5：请显式传 waitMs）。 */
const LOCK_WAIT_MS = 5000
/** 文件权限：仅属主可读写。 */
const FILE_MODE = 0o600
/** 目录权限：仅属主可进入。 */
const DIR_MODE = 0o700

/** `open()` 的结果：修复与损坏报告。 */
export interface OpenResult {
  /** 本次 open 修掉的尾部半行（每处一条）。 */
  repairs: Repair[]
  /** 中间损坏的首个行号（1-based）；无损坏时省略。 */
  corruptAt?: number
  /** open 时能解析的记录条数（供 status 展示，不含本次会话新增）。 */
  recordCount: number
}

/** `readAll()` 的结果。 */
export interface ReadAllResult {
  records: unknown[]
  /** 首个"非最后一行"的解析失败行号（1-based）。 */
  corruptAt?: number
}

/** 在锁内可用的受限文件访问器（避免嵌套取锁导致死锁）。 */
export interface LockedFileAccess {
  /** 读全文（不含锁语义，调用方已持锁）。 */
  read(): Promise<string>
  /** 追加一条记录（调用方已持锁）；返回实际追加的 UTF-8 字节（含换行）。 */
  append(record: unknown): Promise<Buffer>
  /**
   * 从已消费的字节偏移之后增量读取**完整行**（调用方已持锁）。
   *
   * `anchor` 是上次消费位置之前至多 TAIL_ANCHOR_BYTES 字节的内容：若文件被截断、
   * 压缩或替换导致前缀不再匹配，返回 `reset:true`，调用方必须退回全文重放。
   * 末尾尚未换行的半行不会被消费（nextOffset 不跨过它），避免把半行当成记录。
   */
  readFrom(offset: number, anchor: Buffer): Promise<TailReadResult>
}

/** 增量读取结果（调用方必须已持锁）。 */
export interface TailReadResult {
  /** 新增的完整行文本（以换行结尾；没有新增完整行时为空串）。 */
  text: string
  /** 消费到的字节偏移；只在 text 中完整行之后。 */
  nextOffset: number
  /** 新的尾部锚点（至多 TAIL_ANCHOR_BYTES 字节）。 */
  anchor: Buffer
  /** 文件被缩短或前缀与 anchor 不符：必须全文重读。 */
  reset: boolean
}

/** 解析 JSONL 文本：返回可解析记录与首个中间损坏行号。 */
function parseLines(text: string): ReadAllResult {
  const records: unknown[] = []
  let corruptAt: number | undefined
  if (text.length === 0) return { records }
  const endsWithNewline = text.endsWith('\n')
  const lines = text.split('\n')
  // 结尾换行会产生一个空串，去掉。
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  // 先一次性解析，供“残片 + 紧随其后的 tail-repair”配对检查。
  const parsed: Array<{ ok: true; value: unknown } | { ok: false }> = lines.map((line) => {
    try { return { ok: true, value: JSON.parse(line) } } catch { return { ok: false } }
  })
  for (let i = 0; i < lines.length; i += 1) {
    const current = parsed[i]
    if (current?.ok === true) {
      records.push(current.value)
      continue
    }
    // open() 的尾修复会把残片保留成独立行并紧随一条 tail-repair 记录（含 sha256）。
    // 这对证据不是中间损坏：跳过残片，不阻断 StateMachine/BudgetLedger 继续运行。
    const next = parsed[i + 1]
    if (next?.ok === true && repairMatchesFragment(lines[i] ?? '', next.value)) continue
    // 以换行结尾的坏末行已经写完，必须报损坏；只有未换行的最后残片才是正在追加。
    if ((endsWithNewline || i < lines.length - 1) && corruptAt === undefined) corruptAt = i + 1
  }
  return corruptAt === undefined ? { records } : { records, corruptAt }
}

/** tail-repair 记录的 sha256 是否正好描述它前面的残片行。 */
function repairMatchesFragment(fragment: string, candidate: unknown): boolean {
  if (!isRecord(candidate) || candidate.kind !== 'tail-repair' || typeof candidate.sha256 !== 'string') return false
  return createHash('sha256').update(fragment, 'utf8').digest('hex') === candidate.sha256
}

/** 判断一个未知值是不是普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `parseLines` 的公开包装（Step 3 扩展，不改动既有行为）。
 *
 * 上层（statemachine / ledger）需要在 `runExclusive()` 里对**同一份刚读到的文本**
 * 做损坏判定与重放，必须复用同一套"末尾半行不算损坏、中间坏行算损坏"的语义，
 * 否则会出现两个模块对同一文件给出不同 corruptAt 的分歧。
 */
export function parseJsonlText(text: string): ReadAllResult {
  return parseLines(text)
}

/** 取一段字节的尾部锚点（复制，避免继续持有大 Buffer）。 */
export function tailAnchorOf(data: Buffer): Buffer {
  return Buffer.from(data.length > TAIL_ANCHOR_BYTES ? data.subarray(data.length - TAIL_ANCHOR_BYTES) : data)
}

/** 读全文；文件不存在视为空串（`compactJsonl` 用，不需要锁语义）。 */
async function readTextOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (errorClassOf(error) === 'ENOENT') return ''
    throw error
  }
}

/**
 * 追加型 JSONL 文件。
 *
 * - 构造不触盘；
 * - 同进程用 Promise 链串行化，跨进程用 `<file>.lock` 互斥；
 * - `open()` 在锁内修尾部半行（补 `\n` 让残片单独成行，并追加一条 `tail-repair`
 *   记录说明字节数与 sha256 —— 选规格里更简单的那条路），修复后继续可追加。
 */
export class JsonlFile {
  readonly #file: string
  /** 同进程串行化链：保证不并发写、不并发读改写。 */
  #chain: Promise<unknown> = Promise.resolve()
  #appended = 0
  #dirReady = false

  constructor(file: string) {
    this.#file = file
  }

  /** 目标文件绝对路径。 */
  get file(): string {
    return this.#file
  }

  /** 本实例成功追加过的记录条数（进程内计数）。 */
  get appended(): number {
    return this.#appended
  }

  /** 把操作排进同进程串行链；前一个操作失败不影响后续。 */
  #serialize<T>(op: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(op, op)
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 建父目录（`0o700`，已存在则保持原样）。 */
  async #ensureDir(): Promise<void> {
    const dir = dirname(this.#file)
    if (this.#dirReady) return
    await mkdir(dir, { recursive: true, mode: DIR_MODE })
    this.#dirReady = true
  }

  /**
   * 把已存在的文件收紧到 `0o600`（仅 POSIX）。
   *
   * `appendFile` / `writeFile` 的 `mode` 只在**创建**时生效；文件已存在时权限原样保留。
   * SECURITY.md 承诺 store 文件为 `0o600`，所以这里显式 chmod 一次，避免历史遗留的宽松权限
   * 被继承。文件尚未创建（ENOENT）时无事可做。
   */
  async #enforceFileMode(): Promise<void> {
    if (process.platform === 'win32') return
    try {
      await chmod(this.#file, FILE_MODE)
    } catch (error) {
      if (errorClassOf(error) !== 'ENOENT') throw error
    }
  }

  /** 读全文；文件不存在视为空。 */
  async #readText(): Promise<string> {
    try {
      return await readFile(this.#file, 'utf8')
    } catch (error) {
      if (errorClassOf(error) === 'ENOENT') return ''
      throw error
    }
  }

  /** 编码并校验单条记录大小，返回要写入的行（不含换行）。 */
  #encode(record: unknown): string {
    const line = JSON.stringify(record)
    if (typeof line !== 'string') {
      throw new Error('MQG_RECORD_UNSERIALIZABLE: 记录无法序列化')
    }
    const bytes = Buffer.byteLength(line, 'utf8')
    if (bytes > MAX_RECORD_BYTES) {
      throw new Error(`MQG_RECORD_TOO_LARGE: 记录 ${bytes} 字节超过上限 ${MAX_RECORD_BYTES}`)
    }
    return line
  }

  /** 真正落盘一行（调用方必须已持锁）。 */
  async #writeLine(line: string): Promise<void> {
    await appendFile(this.#file, line + '\n', { encoding: 'utf8', mode: FILE_MODE })
    this.#appended += 1
  }

  /** 带锁读取自 offset 之后的新增完整行（见 LockedFileAccess.readFrom 语义）。 */
  async #readTail(offset: number, anchor: Buffer): Promise<TailReadResult> {
    const empty = (): TailReadResult => ({ text: '', nextOffset: offset, anchor, reset: false })
    let handle
    try {
      handle = await openFile(this.#file, 'r')
    } catch (error) {
      if (errorClassOf(error) === 'ENOENT') {
        return offset === 0 ? empty() : { text: '', nextOffset: 0, anchor: Buffer.alloc(0), reset: true }
      }
      throw error
    }
    try {
      const info = await handle.stat()
      if (info.size < offset) return { text: '', nextOffset: 0, anchor: Buffer.alloc(0), reset: true }
      // 前缀校验：固定大小锚点，避免为检测替换而重读整份文件。
      if (offset > 0) {
        const checkLength = Math.min(anchor.length, offset)
        if (checkLength > 0) {
          const actual = Buffer.allocUnsafe(checkLength)
          const checked = await handle.read(actual, 0, checkLength, offset - checkLength)
          if (
            checked.bytesRead !== checkLength ||
            !actual.equals(anchor.subarray(anchor.length - checkLength))
          ) {
            return { text: '', nextOffset: 0, anchor: Buffer.alloc(0), reset: true }
          }
        }
      }
      const remaining = info.size - offset
      if (remaining === 0) return empty()
      const buffer = Buffer.allocUnsafe(remaining)
      let read = 0
      while (read < remaining) {
        const chunk = await handle.read(buffer, read, remaining - read, offset + read)
        if (chunk.bytesRead === 0) break
        read += chunk.bytesRead
      }
      const data = read === remaining ? buffer : buffer.subarray(0, read)
      const newline = data.lastIndexOf(0x0a)
      if (newline < 0) return empty()
      const consumed = data.subarray(0, newline + 1)
      return {
        text: consumed.toString('utf8'),
        nextOffset: offset + consumed.length,
        anchor: tailAnchorOf(Buffer.concat([anchor, consumed])),
        reset: false,
      }
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /**
   * 建目录、尾部半行修复、扫描中间损坏。返回 repairs / corruptAt / 现有记录数。
   * 修复动作全部在锁内完成，避免与另一进程的追加交错。
   */
  async open(): Promise<OpenResult> {
    return this.#serialize(async () => {
      await this.#ensureDir()
      return withFileLock(
        this.#file,
        async (): Promise<OpenResult> => {
          let text = await this.#readText()
          const repairs: Repair[] = []
          if (text.length > 0 && !text.endsWith('\n')) {
            const lastNewline = text.lastIndexOf('\n')
            const fragment = text.slice(lastNewline + 1)
            const repair: Repair = {
              kind: 'tail-repair',
              t: Date.now(),
              bytes: Buffer.byteLength(fragment, 'utf8'),
              sha256: createHash('sha256').update(fragment, 'utf8').digest('hex'),
              previewLength: fragment.length,
            }
            // 简单路线：先补一个 '\n'（残片单独成行，readAll 会把它当损坏行），
            // 再追加 tail-repair 记录说明它。修复后文件以 '\n' 结尾，可继续追加。
            const repairLine = JSON.stringify(repair)
            await appendFile(this.#file, '\n' + repairLine + '\n', { encoding: 'utf8', mode: FILE_MODE })
            text = text + '\n' + repairLine + '\n'
            repairs.push(repair)
          }
          await this.#enforceFileMode()
          const parsed = parseLines(text)
          const result: OpenResult = { repairs, recordCount: parsed.records.length }
          if (parsed.corruptAt !== undefined) result.corruptAt = parsed.corruptAt
          return result
        },
        { waitMs: LOCK_WAIT_MS },
      )
    })
  }

  /** 追加一条记录（串行 + 跨进程锁）。超过 8 KiB 直接拒绝。 */
  async append(record: unknown): Promise<void> {
    const line = this.#encode(record)
    await this.#serialize(async () => {
      await this.#ensureDir()
      await withFileLock(this.#file, () => this.#writeLine(line), { waitMs: LOCK_WAIT_MS })
    })
  }

  /**
   * 批量追加：所有记录先逐条校验，再用一次跨进程锁与一次 appendFile 写入。
   * 任一记录超过 8 KiB 或无法序列化时整批都不落盘（与逐条 append 的部分成功不同）。
   */
  async appendMany(records: readonly unknown[]): Promise<void> {
    if (records.length === 0) return
    const payload = records.map((record) => this.#encode(record)).join('\n') + '\n'
    await this.#serialize(async () => {
      await this.#ensureDir()
      await withFileLock(
        this.#file,
        async () => {
          await appendFile(this.#file, payload, { encoding: 'utf8', mode: FILE_MODE })
          this.#appended += records.length
        },
        { waitMs: LOCK_WAIT_MS },
      )
    })
  }

  /** 读取全部可解析记录；只有"非最后一行"的解析失败会报 corruptAt。 */
  async readAll(): Promise<ReadAllResult> {
    return this.#serialize(async () => parseLines(await this.#readText()))
  }

  /**
   * 在锁内执行"读 → 判定 → 追加"复合操作。`append` 传进来的写入器**不会**再次取锁，
   * 因此不会自我死锁。用于 state.jsonl 的 hashKey 引导。
   */
  async runExclusive<T>(op: (access: LockedFileAccess) => Promise<T>): Promise<T> {
    return this.#serialize(async () => {
      await this.#ensureDir()
      return withFileLock(
        this.#file,
        async () => {
          const access: LockedFileAccess = {
            read: () => this.#readText(),
            append: async (record: unknown) => {
              const line = this.#encode(record)
              await this.#writeLine(line)
              return Buffer.from(line + '\n', 'utf8')
            },
            readFrom: (offset: number, anchor: Buffer) => this.#readTail(offset, anchor),
          }
          return op(access)
        },
        { waitMs: LOCK_WAIT_MS },
      )
    })
  }
}

/** 把错误压成稳定的"错误类"字符串：优先 `code`，其次 `name`，绝不带自由文本。 */
export function errorClassOf(error: unknown): string {
  if (isRecord(error)) {
    const code = error.code
    if (typeof code === 'string' && code.length > 0) return code
    const name = error.name
    if (typeof name === 'string' && name.length > 0) return name
    return 'ERROR'
  }
  return error === undefined || error === null ? 'NONE' : typeof error
}

/**
 * 解析 storeDir：配置非空则用之；否则 `$DSH_HOME/model-quality-guard`；
 * `$DSH_HOME` 缺省 `~/.dsh`。**不写** `~/.dsh/storages`（那是 storage 后端目录）。
 */
export function resolveStoreDir(configured: string, env: NodeJS.ProcessEnv = process.env): string {
  const trimmed = configured.trim()
  if (trimmed.length > 0) return trimmed
  const dshHome = (env.DSH_HOME ?? '').trim()
  const home = dshHome.length > 0 ? dshHome : join(homedir(), '.dsh')
  return join(home, 'model-quality-guard')
}

/** 某个文件的状态摘要（供 `/mqg status` 使用）。 */
export interface FileStatus {
  name: string
  /** open 时的记录数 + 本次会话追加数。 */
  records: number
}

/** store 的一个文件损坏位置。 */
export interface CorruptStatus {
  file: string
  line: number
}

/**
 * 三个 JSONL 文件的容器。负责 hashKey 引导与统计。
 * `open()` 失败**不抛错**：记 `errorClass`、`ready=false`，由 status 报告。
 */
export class Store {
  readonly dir: string
  readonly telemetry: JsonlFile
  readonly audit: JsonlFile
  readonly state: JsonlFile
  /** 脱敏密钥（32 字节）。`open()` 成功前为 undefined。 */
  hashKey: Buffer | undefined
  ready = false
  /** open 失败的错误类（如 `EACCES`）。 */
  errorClass: string | undefined
  /** 累计修复的尾部半行。 */
  readonly repairs: Repair[] = []
  /** 中间损坏位置。 */
  readonly corrupt: CorruptStatus[] = []
  readonly #baseline = new Map<string, number>()

  constructor(dir: string) {
    this.dir = dir
    this.telemetry = new JsonlFile(join(dir, 'telemetry.jsonl'))
    this.audit = new JsonlFile(join(dir, 'audit.jsonl'))
    this.state = new JsonlFile(join(dir, 'state.jsonl'))
  }

  /** 三个文件（顺序稳定，供 status 输出）。 */
  get files(): readonly JsonlFile[] {
    return [this.telemetry, this.audit, this.state]
  }

  /** 文件级记录数摘要。 */
  fileStatus(): FileStatus[] {
    return [
      { name: 'telemetry.jsonl', records: this.#count('telemetry.jsonl') },
      { name: 'audit.jsonl', records: this.#count('audit.jsonl') },
      { name: 'state.jsonl', records: this.#count('state.jsonl') },
    ]
  }

  #count(name: string): number {
    const file = name === 'telemetry.jsonl' ? this.telemetry : name === 'audit.jsonl' ? this.audit : this.state
    return (this.#baseline.get(name) ?? 0) + file.appended
  }

  /**
   * 建目录、打开三个文件、引导 hashKey。失败时记录错误类并返回（不抛）。
   */
  async open(): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true, mode: DIR_MODE })
      for (const file of this.files) {
        const name = basename(file.file)
        const result = await file.open()
        this.#baseline.set(name, result.recordCount)
        if (result.repairs.length > 0) this.repairs.push(...result.repairs)
        if (result.corruptAt !== undefined) this.corrupt.push({ file: name, line: result.corruptAt })
      }
      this.hashKey = await this.#loadOrCreateHashKey()
      this.ready = true
    } catch (error) {
      this.errorClass = errorClassOf(error)
      this.ready = false
    }
  }

  /** 读取（或创建）hashKey + store 版本记录。整个判定在锁内做，避免并发双写。 */
  async #loadOrCreateHashKey(): Promise<Buffer> {
    return this.state.runExclusive(async (access) => {
      const { records } = parseLines(await access.read())
      for (const record of records) {
        if (!isRecord(record)) continue
        if (record.kind !== 'meta' || typeof record.hashKey !== 'string') continue
        const key = Buffer.from(record.hashKey, 'base64')
        if (key.length >= 16) return key
      }
      // 32 字节随机密钥。这里直接用 node:crypto，而不是从 redact.ts 运行时导入：
      // state.ts 需要在测试里被 `node --test` 直接以 .ts 运行，跨文件运行时导入
      // `./redact.js` 在类型剥离下无法解析（详见 README 的测试说明）。
      const key = randomBytes(32)
      const meta: TelemetryMeta = { kind: 'meta', v: 1, hashKey: key.toString('base64') }
      await access.append(meta)
      const version: StoreVersionRecord = { kind: 'store', v: 1, t: Date.now(), store: 'model-quality-guard' }
      await access.append(version)
      return key
    })
  }

  /** 追加一条 telemetry 记录（白名单记录，调用方负责脱敏）。 */
  async appendTelemetry(record: unknown): Promise<void> {
    await this.telemetry.append(record)
  }

  /** 追加一条 audit 记录。 */
  async appendAudit(record: unknown): Promise<void> {
    await this.audit.append(record)
  }

  /** 批量追加 telemetry：一次锁、一次写入。 */
  async appendTelemetryMany(records: readonly unknown[]): Promise<void> {
    await this.telemetry.appendMany(records)
  }

  /** 批量追加 audit：一次锁、一次写入。 */
  async appendAuditMany(records: readonly unknown[]): Promise<void> {
    await this.audit.appendMany(records)
  }

  /**
   * 保留压缩后校正 status 显示的文件记录数。
   * JsonlFile.appended 是历史累计值，不能简单清零（可能已有并发追加）。
   */
  syncRetainedCounts(counts: Partial<Record<'telemetry' | 'audit' | 'state', number>>): void {
    const files = { telemetry: this.telemetry, audit: this.audit, state: this.state } as const
    for (const key of ['telemetry', 'audit', 'state'] as const) {
      const total = counts[key]
      if (typeof total !== 'number' || !Number.isFinite(total)) continue
      const file = files[key]
      const name = basename(file.file)
      this.#baseline.set(name, Math.max(0, total - file.appended))
    }
  }
}

/** `compactJsonl()` 的结果。 */
export interface CompactResult {
  /** 压缩前能解析的记录条数。 */
  before: number
  /** 保留（`keep` 返回 true）的记录条数。 */
  after: number
  /** 真正写回文件的记录条数（当前实现恒等于 `after`）。 */
  written: number
}

/**
 * 30 天清理：按需原子压缩一个 JSONL 文件（Step 3 扩展）。
 *
 * 语义：
 * - 整个"读 → 过滤 → 整文件替换"在**同一个** `withFileLock` 内完成，避免与另一进程的
 *   追加交错（否则压缩会抹掉对方刚写入的行）；
 * - 落盘用 `writeFileAtomic`：它在**同目录**以随机后缀 `wx` 建临时兄弟文件，写完 rename
 *   覆盖目标，因此读方只会看到旧的完整内容或新的完整内容。随机临时文件不是新的长期
 *   数据源：成功即被 rename 消耗，失败由 `writeFileAtomic` 自己删除，本函数不再留痕；
 * - 空文件/文件不存在：不写盘，直接返回 `{0,0,0}`（不凭空创建文件）；
 * - `keep` 抛错时原文件保持不变，锁正常释放。
 *
 * `before` 只统计**能解析**的记录；中间损坏的行既不会保留也不会被当成记录计数，
 * 调用方应先用 `JsonlFile.open()` 的 `corruptAt` 决定是否进入隔离流程。
 */
export async function compactJsonl(
  file: string,
  keep: (record: unknown) => boolean,
): Promise<CompactResult> {
  await mkdir(dirname(file), { recursive: true, mode: DIR_MODE })
  return withFileLock(
    file,
    async (): Promise<CompactResult> => {
      const parsed = parseLines(await readTextOrEmpty(file))
      const kept = parsed.records.filter((record) => keep(record))
      const before = parsed.records.length
      // 空文件（含不存在）：不写盘，避免凭空创建或把空文件重写成空串。
      if (before === 0) return { before: 0, after: 0, written: 0 }
      const body = kept.length === 0 ? '' : kept.map((record) => JSON.stringify(record)).join('\n') + '\n'
      await writeFileAtomic(file, body, { mode: FILE_MODE, dirMode: DIR_MODE })
      return { before, after: kept.length, written: kept.length }
    },
    { waitMs: LOCK_WAIT_MS },
  )
}

/** 中间损坏的诊断描述（由调用方决定写进 `audit.jsonl`）。 */
export interface QuarantineInfo {
  /** 生成诊断的时间戳（毫秒）。 */
  t: number
  /** 只放 basename，避免把绝对路径（可能含用户名）写进审计。 */
  file: string
  reason: string
  /** 首个中间损坏行号（1-based），调用方没给时省略。 */
  line?: number
  /** 被隔离文件当时的总字节数（用于判断截断/追加异常）。 */
  bytes: number
  /** 被隔离文件内容的 sha256（用于跨会话比对同一份损坏内容）。 */
  sha256: string
}

/**
 * 把文件标记为不可用（Step 3 扩展，中间损坏时调用）。
 *
 * **不写旁路文件**：规格 §三 规定只允许三份长期文件，写 `.quarantine` 兄弟文件会引入
 * 第四个数据源（还会随每次损坏无限增长）。这里改为**纯函数式**返回一份描述对象，
 * 由调用方把它记进 `audit.jsonl`（审计域），因此失败也不会有残留文件。
 *
 * 只读：不取锁、不改文件；文件不存在时按空内容计算摘要。
 */
export async function quarantineJsonl(
  file: string,
  info: { reason: string; line?: number },
): Promise<QuarantineInfo> {
  const text = await readTextOrEmpty(file)
  const result: QuarantineInfo = {
    t: Date.now(),
    file: basename(file),
    reason: info.reason,
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
  }
  if (info.line !== undefined) result.line = info.line
  return result
}
