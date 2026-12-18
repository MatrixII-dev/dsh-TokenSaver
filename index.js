import {
  archiveNotice,
  blocksToText,
  duplicateNotice,
  estimateTextTokens,
  hashText,
  isTokenSaverNotice,
  resolveConfig,
  safeToolName,
  TOKEN_SAVER_PREFIX,
} from './lib/core.js'

/** Cordis plugin identity. */
export const name = 'token-saver'

const RETRIEVAL_TOOLS = new Set(['read', 'grep', 'run_code', 'bash', 'pwsh'])

function emptyStats() {
  return {
    archived: 0,
    archivedOriginalTokens: 0,
    archivedReplacementTokens: 0,
    deduped: 0,
    dedupeOriginalTokens: 0,
    dedupeReplacementTokens: 0,
  }
}

function formatCount(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * Token saver: keep active context lean without another model call.
 * Older bulky text-only tool results are archived after a spill write succeeds;
 * exact duplicate successful results are elided with a backup path.
 * @param {any} ctx Cordis context.
 * @param {unknown} rawConfig plugin row config.
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const protectedTools = new Set(config.protectedTools)
  const stats = new WeakMap()
  const toolNameCaches = new WeakMap()
  const logger = ctx.logger ?? console

  const warn = (...args) => {
    try {
      logger.warn?.(...args)
    } catch {
      // Logging must never fail a model step or tool call.
    }
  }
  const info = (...args) => {
    try {
      logger.info?.(...args)
    } catch {
      // Logging must never fail a model step or tool call.
    }
  }

  function statsFor(session) {
    let value = stats.get(session)
    if (value === undefined) {
      value = emptyStats()
      stats.set(session, value)
    }
    return value
  }

  /**
   * Price a message with the same estimator used by the compaction protocol.
   * The local fallback only matters outside a full Host composition.
   */
  function estimate(message) {
    try {
      const meter = ctx.get('tokenMeter')
      const value = meter?.estimateMessage?.(message)
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
    } catch {
      // Fall through to the conservative local estimate.
    }
    const text = blocksToText(message?.content) ?? ''
    return estimateTextTokens(text) + 4
  }

  /**
   * Keep a session's callId -> tool-name index without rescanning the whole log.
   * Tool-result messages carry only the callId, so this recovers the tool name.
   */
  async function toolNamesFor(session) {
    let cache = toolNameCaches.get(session)
    if (cache === undefined) {
      cache = { scanned: 0, names: new Map() }
      toolNameCaches.set(session, cache)
    }
    const end = session.seq
    if (cache.scanned < end) {
      const events = await session.readEvents(cache.scanned, end)
      for (const event of events) {
        if (event?.type === 'tool/call' && event.data && event.data.callId !== undefined) {
          cache.names.set(event.data.callId, event.data.name)
        }
      }
      cache.scanned = end
    }
    return cache.names
  }

  /** We only archive where the model has a real way to retrieve the full text. */
  function canRetrieve(agent) {
    try {
      const tools = ctx.get('tools')
      if (typeof tools?.getAll !== 'function') return false
      return tools.getAll(agent).some(tool => RETRIEVAL_TOOLS.has(tool?.name))
    } catch {
      return false
    }
  }

  /**
   * Archive oldest eligible results until the tool-text estimate is at or below
   * targetToolTokens. No content is dropped without a successful spill write.
   */
  async function archiveOldResults(agent, signal) {
    if (signal?.aborted) return
    const session = agent.session
    const spill = ctx.get('spillStore')
    if (typeof spill?.saveText !== 'function') return

    const names = await toolNamesFor(session)
    if (signal?.aborted) return

    const toolEvents = []
    for (const seq of [...session.surface.nodes]) {
      const event = session.eventAt(seq)
      if (event?.type === 'tool/result') toolEvents.push({ seq, event })
    }
    if (toolEvents.length === 0) return
    const recent = new Set(toolEvents.slice(-config.keepRecentResults).map(entry => entry.seq))

    const entries = []
    for (const { seq, event } of toolEvents) {
      const message = session.deriveEventMessage(event)
      if (message?.role !== 'tool') continue
      const text = blocksToText(message.content)
      if (text === null || text.length === 0) continue
      const toolName = names.get(message.source?.callId) ?? 'tool'
      entries.push({
        seq,
        event,
        message,
        text,
        toolName,
        tokens: estimate(message),
        recent: recent.has(seq),
        isError: message.isError === true || event.data?.message?.isError === true,
        isNotice: isTokenSaverNotice(text),
        isProtected: protectedTools.has(toolName),
      })
    }

    let total = entries.reduce((sum, entry) => sum + entry.tokens, 0)
    if (total <= config.maxToolTokens) return

    let archived = 0
    let originalTokens = 0
    let replacementTokens = 0

    for (const entry of entries) {
      if (total <= config.targetToolTokens) break
      if (signal?.aborted) break
      if (entry.recent || entry.isError || entry.isNotice || entry.isProtected) continue
      if (entry.tokens < config.minResultTokens) continue

      let nextMessage
      let nextTokens
      try {
        const ref = await spill.saveText({
          owner: { sessionId: session.id },
          source: {
            kind: 'tool',
            toolName: entry.toolName,
            callId: entry.message.source.callId,
            label: 'token-saver-archived-result',
          },
          suggestedName: `${safeToolName(entry.toolName)}-archived-result.txt`,
          content: entry.text,
        })
        if (signal?.aborted) break
        const notice = archiveNotice(entry.toolName, ref)
        if (notice.length >= entry.text.length) continue
        nextMessage = {
          ...entry.message,
          content: [{ type: 'text', text: notice }],
        }
        nextTokens = estimate(nextMessage)
        if (nextTokens >= entry.tokens) continue
      } catch (error) {
        warn(`token-saver: could not archive tool result ${entry.seq}; keeping it inline: ${String(error)}`)
        continue
      }

      try {
        // Same replay-safe protocol as the shipped tool-result pruner: price the
        // shadowed surface node immediately before appending its replacement.
        session.append('compaction/prune', {
          shadowedRange: { start: entry.seq, end: entry.seq },
          shadowedSeqs: [entry.seq],
          shadowedTokenCount: entry.tokens,
        })
        session.append('tool/result', {
          ...entry.event.data,
          message: nextMessage,
        }, {
          surfaceOp: { op: 'replace', startSeq: entry.seq, endSeq: entry.seq },
          sourceEventSeqs: [entry.seq],
        })
      } catch (error) {
        warn(`token-saver: could not record an archive replacement for seq ${entry.seq}: ${String(error)}`)
        break
      }

      total = total - entry.tokens + nextTokens
      archived += 1
      originalTokens += entry.tokens
      replacementTokens += nextTokens
    }

    if (archived > 0) {
      const sessionStats = statsFor(session)
      sessionStats.archived += archived
      sessionStats.archivedOriginalTokens += originalTokens
      sessionStats.archivedReplacementTokens += replacementTokens
      info(`token-saver: archived ${archived} older tool result(s); about ${formatCount(originalTokens - replacementTokens)} estimated tokens removed`)
    }
  }

  /** Find an earlier successful result with identical text and the same tool name. */
  async function findEarlierDuplicate(session, names, currentCallId, toolName, textHash) {
    for (const seq of [...session.surface.nodes]) {
      const event = session.eventAt(seq)
      if (event?.type !== 'tool/result') continue
      const message = session.deriveEventMessage(event)
      if (message?.role !== 'tool' || message.isError === true) continue
      const callId = message.source?.callId
      if (callId === undefined || callId === currentCallId) continue
      if (names.get(callId) !== toolName) continue
      const text = blocksToText(message.content)
      if (text === null || text.length < config.dedupeMinChars || isTokenSaverNotice(text)) continue
      if (hashText(text) === textHash) return { seq, callId }
    }
    return undefined
  }

  /**
   * Replace an exact duplicate of an earlier still-visible successful result
   * with a short pointer and a retrievable backup. Any failure preserves the
   * original tool result.
   */
  async function dedupeResult(exec, result, decision) {
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    if (result.isError || exec.parent !== undefined || exec.agent === undefined) return decision
    if (exec.signal?.aborted || protectedTools.has(exec.name)) return decision
    if (!canRetrieve(exec.agent)) return decision

    const content = decision.content ?? result.content
    const text = blocksToText(content)
    if (text === null || text.length < config.dedupeMinChars || isTokenSaverNotice(text)) return decision

    const session = exec.agent.session
    const names = await toolNamesFor(session)
    const earlier = await findEarlierDuplicate(session, names, exec.callId, exec.name, hashText(text))
    if (earlier === undefined || exec.signal?.aborted) return decision

    const spill = ctx.get('spillStore')
    if (typeof spill?.saveText !== 'function') return decision
    let ref
    try {
      ref = await spill.saveText({
        owner: { sessionId: session.id },
        source: { kind: 'tool', toolName: exec.name, callId: exec.callId, label: 'token-saver-duplicate-backup' },
        suggestedName: `${safeToolName(exec.name)}-duplicate-backup.txt`,
        content: text,
      })
    } catch (error) {
      warn(`token-saver: could not back up duplicate ${exec.name} output; keeping it inline: ${String(error)}`)
      return decision
    }
    if (exec.signal?.aborted) return decision

    const notice = duplicateNotice(exec.name, ref)
    if (notice.length >= text.length) return decision
    const oldEstimate = estimate({ role: 'tool', content: [{ type: 'text', text }] })
    const newEstimate = estimate({ role: 'tool', content: [{ type: 'text', text: notice }] })
    if (newEstimate >= oldEstimate) return decision

    const sessionStats = statsFor(session)
    sessionStats.deduped += 1
    sessionStats.dedupeOriginalTokens += oldEstimate
    sessionStats.dedupeReplacementTokens += newEstimate
    info(`token-saver: elided exact duplicate ${exec.name} result; about ${formatCount(oldEstimate - newEstimate)} estimated tokens removed`)
    return { ...decision, content: [{ type: 'text', text: notice }] }
  }

  // Prune before (or around) the shipped compaction waterfall. Internal errors
  // are always contained so token saving can never abort a turn.
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      if (!payload.signal?.aborted && payload.agent && canRetrieve(payload.agent)) {
        await archiveOldResults(payload.agent, payload.signal)
      }
    } catch (error) {
      warn(`token-saver: archive pass skipped: ${String(error)}`)
    }
    return next()
  }, { prepend: true })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      return await dedupeResult(exec, result, decision)
    } catch (error) {
      warn(`token-saver: duplicate check skipped: ${String(error)}`)
      return decision
    }
  })

  function statusText(session) {
    const sessionStats = statsFor(session)
    const archivedSaved = sessionStats.archivedOriginalTokens - sessionStats.archivedReplacementTokens
    const dedupedSaved = sessionStats.dedupeOriginalTokens - sessionStats.dedupeReplacementTokens
    let currentToolTokens = 0
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq)
      if (event?.type !== 'tool/result') continue
      const message = session.deriveEventMessage(event)
      if (message?.role === 'tool') currentToolTokens += estimate(message)
    }
    return [
      `${TOKEN_SAVER_PREFIX}estimated replacement savings for this session since this plugin started counting (not provider usage or a bill)`,
      `Archived older tool results: ${formatCount(sessionStats.archived)} (original ~${formatCount(sessionStats.archivedOriginalTokens)} to replacement ~${formatCount(sessionStats.archivedReplacementTokens)}; saved ~${formatCount(archivedSaved)}).`,
      `Exact duplicate results elided: ${formatCount(sessionStats.deduped)} (saved ~${formatCount(dedupedSaved)}).`,
      `Total estimated replacement savings: ~${formatCount(archivedSaved + dedupedSaved)}. This is not the actual request reduction; KV cache misses can offset part of it.`,
      `Current tool-result context: ~${formatCount(currentToolTokens)} estimated tokens (all tool results, reference only; not a hard request cap).`,
      `Policy: archive above ${formatCount(config.maxToolTokens)} toward ${formatCount(config.targetToolTokens)}; keep newest ${config.keepRecentResults} results verbatim; minimum ${formatCount(config.minResultTokens)} tokens per archived result; dedupe exact text results of at least ${formatCount(config.dedupeMinChars)} chars.`,
      `Protected tools: ${config.protectedTools.length === 0 ? '(none)' : config.protectedTools.join(', ')}.`,
      'Counters are per session and per plugin activation. /token-saver reset clears these counters only; archived content stays replaced and current context is unchanged.',
    ].join('\n')
  }

  // A human-only slash command: it adds no model tokens. It is optional so the
  // core savings behavior still loads in compositions without a command registry.
  ctx.inject(['commands'], (scope) => {
    scope.effect(() => scope.commands.register({
      name: 'token-saver',
      description: 'Show token-saver savings and the current tool-output budget.',
      handler: ({ agent, rawInput }) => {
        if (rawInput.trim().toLowerCase() === 'reset') {
          stats.set(agent.session, emptyStats())
          return { kind: 'success', text: 'Token saver counters reset for this session; existing replacements remain in the conversation.' }
        }
        return { kind: 'success', text: statusText(agent.session) }
      },
    }), 'token-saver: status command')
  })
}
