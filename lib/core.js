import { createHash } from 'node:crypto'

/** Marker shared by every plugin-authored replacement result. */
export const TOKEN_SAVER_PREFIX = '[token-saver] '

const ARCHIVE_MARKER = `${TOKEN_SAVER_PREFIX}Archived `
const DUPLICATE_MARKER = `${TOKEN_SAVER_PREFIX}Duplicate `

/** Defaults are deliberately conservative: recent results stay verbatim. */
export const DEFAULTS = Object.freeze({
  maxToolTokens: 16000,
  targetToolTokens: 8000,
  keepRecentResults: 6,
  minResultTokens: 320,
  dedupeMinChars: 1200,
  protectedTools: Object.freeze(['skill']),
})

const NUMBER_RULES = Object.freeze({
  maxToolTokens: { min: 1 },
  targetToolTokens: { min: 0 },
  keepRecentResults: { min: 0 },
  minResultTokens: { min: 0 },
  dedupeMinChars: { min: 0 },
})

/**
 * Validate the plugin row's config without depending on a schema package.
 * @param {unknown} raw
 * @returns {{ maxToolTokens: number, targetToolTokens: number, keepRecentResults: number, minResultTokens: number, dedupeMinChars: number, protectedTools: string[] }}
 */
export function resolveConfig(raw) {
  const input = raw === undefined || raw === null ? {} : raw
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('token-saver: config must be an object')
  }
  const allowed = new Set(Object.keys(DEFAULTS))
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error(`token-saver: unknown config key "${key}"`)
  }
  const config = { ...DEFAULTS, protectedTools: [...DEFAULTS.protectedTools] }
  for (const [key, rule] of Object.entries(NUMBER_RULES)) {
    if (!Object.hasOwn(input, key)) continue
    const value = input[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < rule.min) {
      throw new TypeError(`token-saver: ${key} must be an integer >= ${rule.min}`)
    }
    config[key] = value
  }
  if (config.targetToolTokens >= config.maxToolTokens) {
    throw new Error('token-saver: targetToolTokens must be less than maxToolTokens')
  }
  if (Object.hasOwn(input, 'protectedTools')) {
    if (!Array.isArray(input.protectedTools) || input.protectedTools.some(name => typeof name !== 'string' || name.length === 0)) {
      throw new TypeError('token-saver: protectedTools must be an array of nonempty strings')
    }
    config.protectedTools = [...new Set(input.protectedTools)]
  }
  return config
}

/**
 * Return the concatenated text only when every content block is text.
 * Mixed content (images, files, reasoning, tool calls) is deliberately left alone.
 * @param {readonly any[] | undefined} blocks
 * @returns {string | null}
 */
export function blocksToText(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return null
  let text = ''
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') return null
    text += block.text
  }
  return text
}

/** A cheap character-based estimate used only for display and pure tests. */
export function estimateTextTokens(text) {
  return Math.ceil(text.length / 4)
}

/** Stable digest for exact tool-result text equality. */
export function hashText(text) {
  return createHash('sha256').update(text).digest('base64url')
}

/** Keep a tool name from breaking the notice line. */
export function safeToolName(name) {
  const normalized = String(name ?? 'tool').replace(/[^\p{L}\p{N}_.-]/gu, '_').slice(0, 48)
  return normalized.length > 0 ? normalized : 'tool'
}

/**
 * The entire model-facing replacement for an older large tool result.
 * Its locator and retrieval hint come from the spill backend and stay opaque.
 */
export function archiveNotice(toolName, ref) {
  return `${ARCHIVE_MARKER}${safeToolName(toolName)} result to save tokens; full original (temporary spill): ${ref.locator}. ${ref.retrievalHint}`
}

/** The entire model-facing replacement for an exact duplicate tool result. */
export function duplicateNotice(toolName, ref) {
  return `${DUPLICATE_MARKER}${safeToolName(toolName)} result omitted: byte-identical to an earlier successful result. Temporary backup: ${ref.locator}. ${ref.retrievalHint}`
}

/** Recognize plugin-authored replacements so they are never processed again. */
export function isTokenSaverNotice(text) {
  return typeof text === 'string'
    && (text.startsWith(ARCHIVE_MARKER) || text.startsWith(DUPLICATE_MARKER))
}
