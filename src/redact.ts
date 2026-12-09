/**
 * 脱敏（pseudonymization）：所有可能标识用户/请求的原始字符串都只以 HMAC 派生串
 * 出现在磁盘上。任何导出函数都**不返回可逆的原始值**（§3.1）。
 *
 * `hashKey` 是 32 字节随机密钥，持久化在 `state.jsonl` 第一条 `{kind:'meta', ...}` 里；
 * 它**绝不**写入 `telemetry.jsonl` / `audit.jsonl`。
 */

import { createHmac, randomBytes } from 'node:crypto'

/** 默认派生长度（hex 字符数）：12 位 = 48 bit，足够区分。 */
const DEFAULT_HEX_LEN = 12

/** RouteKey 需要 16 位 hex（§3.2）。 */
const ROUTE_HEX_LEN = 16

/** 生成新 hashKey（32 字节）。 */
export function generateHashKey(): Buffer {
  return randomBytes(32)
}

/** 计算 `HMAC-SHA256(key, kind + '\0' + raw)` 的 hex 串，截断到 `hexLen`。 */
function hmacHex(key: Buffer, kind: string, raw: string, hexLen: number): string {
  if (!Number.isInteger(hexLen) || hexLen < 8 || hexLen > 64) {
    throw new Error(`MQG_REDACT_BAD_LENGTH: hexLen 必须在 [8,64] 内，收到 ${String(hexLen)}`)
  }
  const mac = createHmac('sha256', key)
    .update(kind, 'utf8')
    .update('\0', 'utf8')
    .update(raw, 'utf8')
    .digest('hex')
  return mac.slice(0, hexLen)
}

/**
 * 脱敏器实例。一个 store 一个实例（密钥不同 → 同一原始值在不同 store 里得到不同
 * pseudonym，跨 store 无法串联）。
 */
export class Pseudonymizer {
  readonly #key: Buffer

  constructor(key: Buffer) {
    if (!Buffer.isBuffer(key) || key.length < 16) {
      throw new Error('MQG_REDACT_BAD_KEY: hashKey 至少需要 16 字节')
    }
    this.#key = Buffer.from(key)
  }

  /** 通用派生：`HMAC-SHA256(hashKey, kind + '\0' + raw)` 前 `hexLen` 个 hex。 */
  pseudonym(kind: string, raw: string, hexLen: number = DEFAULT_HEX_LEN): string {
    return hmacHex(this.#key, kind, raw, hexLen)
  }

  /** 通用短 id（工具 id、requestId 等）。 */
  shortId(raw: string): string {
    return this.pseudonym('id', raw)
  }

  /** 工具参数摘要：输入应是规范化后的字符串（不落原文）。 */
  argsDigest(canonical: string): string {
    return this.pseudonym('args', canonical)
  }

  /** 会话标识。 */
  session(raw: string): string {
    return this.pseudonym('session', raw)
  }

  /** 请求 ID。 */
  requestId(raw: string): string {
    return this.pseudonym('request', raw)
  }

  /** RouteKey：16 hex，输入为 `[provider, endpointId, modelVersion, reasoningEffort, protocol]`。 */
  route(provider: string, endpointId: string, modelVersion: string, reasoningEffort: string, protocol: string): string {
    return this.pseudonym('route', [provider, endpointId, modelVersion, reasoningEffort, protocol].join('\0'), ROUTE_HEX_LEN)
  }
}

/* ------------------------------------------------------------------ *
 * 模块级便捷函数（保持规格 §3.1 的签名）
 * ------------------------------------------------------------------ */

let defaultKey: Buffer | undefined

/** 设置模块级默认 hashKey（由 store 在 open 成功后调用）。 */
export function setHashKey(key: Buffer): void {
  defaultKey = Buffer.from(key)
}

/** 模块级默认脱敏；未初始化时**直接抛错**，绝不退化成明文。 */
export function pseudonym(kind: string, raw: string): string {
  if (defaultKey === undefined) {
    throw new Error('MQG_REDACT_KEY_MISSING: hashKey 尚未初始化，拒绝在没有密钥的情况下处理标识')
  }
  return hmacHex(defaultKey, kind, raw, DEFAULT_HEX_LEN)
}

/** `pseudonym('id', raw)`。 */
export function shortId(raw: string): string {
  return pseudonym('id', raw)
}

/** `pseudonym('args', canonicalString)`。 */
export function argsDigest(canonicalString: string): string {
  return pseudonym('args', canonicalString)
}