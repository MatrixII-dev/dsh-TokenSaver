import assert from 'node:assert/strict'
import {
  DEFAULTS,
  archiveNotice,
  blocksToText,
  duplicateNotice,
  estimateTextTokens,
  isTokenSaverNotice,
  resolveConfig,
  safeToolName,
} from '../lib/core.js'
import { apply, name as pluginName } from '../index.js'

const tests = []
const test = (title, fn) => tests.push({ title, fn })

function makeMessage(callId, text, extra = {}) {
  return {
    id: `message-${callId}`,
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: [{ type: 'text', text }],
    ...extra,
  }
}

function makeSession() {
  let nextSeq = 0
  const events = []
  let nodes = []
  let id = 'session-token-saver-test'
  const session = {
    get id() { return id },
    get seq() { return events.length },
    surface: {
      get nodes() { return nodes },
      get replaceGeneration() { return events.filter(event => event.surfaceOp?.op === 'replace').length },
      get contentGeneration() { return this.replaceGeneration },
    },
    eventAt(seq) { return events[seq] },
    async readEvents(from = 0, to = events.length) { return events.slice(from, to) },
    deriveEventMessage(event) {
      if (event.type === 'tool/result') return event.data.message
      if (event.type === 'user/message') return event.data
      return null
    },
    append(type, data, opts) {
      const event = { type, seq: nextSeq++, time: 1, data }
      if (opts !== undefined) {
        event.surfaceOp = opts.surfaceOp
        if (opts.sourceEventSeqs !== undefined) event.sourceEventSeqs = opts.sourceEventSeqs
      }
      events.push(event)
      if (opts?.surfaceOp === 'append' || opts?.surfaceOp?.op === 'append') nodes.push(event.seq)
      if (opts?.surfaceOp?.op === 'replace') {
        const start = nodes.indexOf(opts.surfaceOp.startSeq)
        const end = nodes.indexOf(opts.surfaceOp.endSeq)
        assert.ok(start >= 0 && end >= start, 'replacement range is on the current surface')
        nodes.splice(start, end - start + 1, event.seq)
      }
      return event
    },
  }
  return { session, events, get nodes() { return nodes }, setNodes(next) { nodes = next } }
}

function addCall(session, callId, toolName) {
  session.append('tool/call', { turn: 1, step: 1, callId, name: toolName, arguments: '{}' })
}

function addResult(session, callId, content, extra = {}) {
  const { meta, ...messageExtra } = extra
  const message = {
    id: `message-${callId}`,
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content,
    ...messageExtra,
  }
  session.append('tool/result', { turn: 1, step: 1, message, ...(meta === undefined ? {} : { meta }) }, { surfaceOp: 'append' })
  return message
}

function makeHarness(config = {}, options = {}) {
  const handlers = new Map()
  const commands = []
  const spillSaves = []
  const warnings = []
  const infos = []
  let spillNumber = 0
  let commandsScope
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')), info: (...args) => infos.push(args.join(' ')) },
    on(event, handler, opts) {
      handlers.set(event, { handler, opts })
      return () => {}
    },
    get(service) {
      if (service === 'spillStore') {
        return {
          async saveText(input) {
            if (options.failSpill) throw new Error('simulated disk full')
            spillNumber += 1
            const locator = `C:/temp/token-saver-${spillNumber}.txt`
            spillSaves.push({ ...input, locator })
            return {
              locator,
              bytes: Buffer.byteLength(input.content),
              retrievalHint: 'Use read with offset/limit, or grep this path to search within it.',
            }
          },
        }
      }
      if (service === 'tokenMeter') {
        return {
          estimateMessage(message) {
            const text = blocksToText(message.content) ?? ''
            return Math.ceil(text.length / 4) + 5
          },
        }
      }
      if (service === 'tools') {
        return {
          getAll(agent) {
            return options.toolNames?.map(toolName => ({ name: toolName })) ?? [{ name: 'read' }]
          },
        }
      }
      return undefined
    },
    inject(deps, callback) {
      assert.deepEqual(deps, ['commands'])
      const scope = {
        commands: {
          register(definition) {
            commands.push(definition)
            return () => {}
          },
        },
        effect(fn) { return fn() },
      }
      callback(scope)
    },
  }
  apply(ctx, config)
  return { handlers, commands, spillSaves, warnings, infos }
}

test('plugin identity and defaults', () => {
  assert.equal(pluginName, 'token-saver')
  assert.deepEqual(resolveConfig(), { ...DEFAULTS, protectedTools: ['skill'] })
  assert.equal(resolveConfig({ maxToolTokens: 20000 }).maxToolTokens, 20000)
})

test('config validation rejects unsafe values', () => {
  assert.throws(() => resolveConfig({ unknown: 1 }), /unknown config key/)
  assert.throws(() => resolveConfig({ maxToolTokens: 10, targetToolTokens: 10 }), /must be less/)
  assert.throws(() => resolveConfig({ keepRecentResults: -1 }), /integer/)
  assert.throws(() => resolveConfig({ keepRecentResults: 1.5 }), /integer/)
  assert.throws(() => resolveConfig({ protectedTools: [''] }), /nonempty/)
  assert.throws(() => resolveConfig([]), /must be an object/)
})

test('text-only extraction preserves exact text and rejects mixed blocks', () => {
  assert.equal(blocksToText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'ab')
  assert.equal(blocksToText([{ type: 'text', text: 'a' }, { type: 'image', attachment: {} }]), null)
  assert.equal(blocksToText([{ type: 'reasoning', text: 'hmm' }]), null)
  assert.equal(blocksToText([]), null)
  assert.equal(blocksToText([{ type: 'text' }]), null)
})

test('notice formatting and recognition', () => {
  const ref = { locator: 'C:/spill/x.txt', retrievalHint: 'Read this path.' }
  const archive = archiveNotice('read', ref)
  assert.ok(archive.startsWith('[token-saver] Archived read result'))
  assert.ok(archive.includes('C:/spill/x.txt'))
  assert.ok(isTokenSaverNotice(archive))
  const duplicate = duplicateNotice('grep', ref)
  assert.ok(duplicate.startsWith('[token-saver] Duplicate grep result'))
  assert.ok(isTokenSaverNotice(duplicate))
  assert.equal(isTokenSaverNotice('ordinary tool output'), false)
  assert.equal(safeToolName('a b'), 'a_b')
  assert.equal(estimateTextTokens('abcdefgh'), 2)
})

test('archive old oversized results with paired prune/replacement events and backups', async () => {
  const { session, events, nodes } = makeSession()
  const originalTexts = []
  for (let i = 0; i < 5; i++) {
    const callId = `call-${i}`
    addCall(session, callId, 'read')
    const text = `original-${i}:` + 'x'.repeat(600)
    originalTexts.push(text)
    addResult(session, callId, [{ type: 'text', text }], { meta: { marker: i } })
  }
  const harness = makeHarness(
    { maxToolTokens: 500, targetToolTokens: 300, keepRecentResults: 2, minResultTokens: 10 },
  )
  assert.equal(harness.commands.length, 1)
  assert.equal(harness.commands[0].name, 'token-saver')
  const preStep = harness.handlers.get('agent/pre-step')
  assert.equal(preStep.opts.prepend, true)
  let nextCalled = false
  const result = await preStep.handler(
    { agent: { session }, signal: new AbortController().signal },
    async () => { nextCalled = true; return { kind: 'enter', messages: [] } },
  )
  assert.equal(nextCalled, true)
  assert.deepEqual(result, { kind: 'enter', messages: [] })

  assert.equal(nodes.length, 5, 'each replacement keeps the surface length')
  const replaced = nodes.map(seq => session.eventAt(seq))
  assert.equal(harness.spillSaves.length, 3, 'the three older results are archived')
  for (let i = 0; i < 3; i++) {
    assert.ok(replaced[i].data.message.content[0].text.startsWith('[token-saver] Archived read result'))
    assert.equal(harness.spillSaves[i].content, originalTexts[i])
    assert.equal(harness.spillSaves[i].source.callId, `call-${i}`)
    assert.equal(replaced[i].data.message.id, `message-call-${i}`)
    assert.deepEqual(replaced[i].data.meta, { marker: i })
  }
  assert.equal(replaced[3].data.message.content[0].text, originalTexts[3], 'recent results stay verbatim')
  assert.equal(replaced[4].data.message.content[0].text, originalTexts[4], 'newest result stays verbatim')
  const pruneEvents = events.filter(event => event.type === 'compaction/prune')
  assert.equal(pruneEvents.length, 3)
  assert.deepEqual(pruneEvents[0].data.shadowedSeqs, [1])
  assert.ok(pruneEvents[0].data.shadowedTokenCount > 0)
  const status = harness.commands[0].handler({ agent: { session }, rawInput: '' })
  assert.match(status.text, /Archived older tool results: 3/)
  assert.match(status.text, /Total estimated replacement savings: ~\d+/)

  const eventsBefore = events.length
  await preStep.handler(
    { agent: { session }, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(events.length, eventsBefore, 'a below-budget pass is a no-op')
})

test('protected tools, errors, images, notices, and tiny results are never archived', async () => {
  const { session, nodes } = makeSession()
  addCall(session, 'skill-1', 'skill')
  addResult(session, 'skill-1', [{ type: 'text', text: 'skill instructions ' + 's'.repeat(800) }])
  addCall(session, 'err-1', 'read')
  addResult(session, 'err-1', [{ type: 'text', text: 'error ' + 'e'.repeat(800) }], { isError: true })
  addCall(session, 'img-1', 'read_image')
  addResult(session, 'img-1', [{ type: 'text', text: 'image preamble ' + 'i'.repeat(800) }, { type: 'image', attachment: { attachmentId: 'a' } }])
  addCall(session, 'notice-1', 'read')
  addResult(session, 'notice-1', [{ type: 'text', text: '[token-saver] Archived read result to save tokens; full original (temporary spill): C:/spill/x.txt. Read it.' }])
  addCall(session, 'tiny-1', 'read')
  addResult(session, 'tiny-1', [{ type: 'text', text: 'tiny ' + 't'.repeat(480) }])
  addCall(session, 'big-1', 'read')
  addResult(session, 'big-1', [{ type: 'text', text: 'big ' + 'b'.repeat(800) }])
  const recentCallId = 'big-2'
  addCall(session, recentCallId, 'read')
  addResult(session, recentCallId, [{ type: 'text', text: 'recent ' + 'r'.repeat(800) }])

  const harness = makeHarness({ maxToolTokens: 100, targetToolTokens: 50, keepRecentResults: 1, minResultTokens: 150, dedupeMinChars: 100 })
  await harness.handlers.get('agent/pre-step').handler(
    { agent: { session }, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.match(session.eventAt(nodes[0]).data.message.content[0].text, /^skill instructions/)
  assert.match(session.eventAt(nodes[1]).data.message.content[0].text, /^error /)
  assert.equal(session.eventAt(nodes[2]).data.message.content.length, 2)
  assert.match(session.eventAt(nodes[3]).data.message.content[0].text, /^\[token-saver\] Archived/)
  assert.match(session.eventAt(nodes[4]).data.message.content[0].text, /^tiny /)
  assert.match(session.eventAt(nodes[5]).data.message.content[0].text, /^\[token-saver\] Archived read result/)
  assert.match(session.eventAt(nodes[6]).data.message.content[0].text, /^recent /)
  assert.equal(harness.spillSaves.length, 1)
})

test('spill failure keeps originals and never throws into the step', async () => {
  const { session } = makeSession()
  for (let i = 0; i < 3; i++) {
    addCall(session, `c${i}`, 'read')
    addResult(session, `c${i}`, [{ type: 'text', text: `text-${i}:` + 'q'.repeat(800) }])
  }
  const harness = makeHarness({ maxToolTokens: 50, targetToolTokens: 20, keepRecentResults: 1, minResultTokens: 1 }, { failSpill: true })
  let nextCalled = false
  const result = await harness.handlers.get('agent/pre-step').handler(
    { agent: { session }, signal: new AbortController().signal },
    async () => { nextCalled = true; return { kind: 'enter', messages: [] } },
  )
  assert.equal(nextCalled, true)
  assert.deepEqual(result, { kind: 'enter', messages: [] })
  assert.equal(harness.warnings.length, 2)
  assert.match(session.eventAt(session.surface.nodes[0]).data.message.content[0].text, /^text-0:/)
})

test('agents without a retrieval tool are skipped', async () => {
  const { session } = makeSession()
  addCall(session, 'a', 'read')
  addResult(session, 'a', [{ type: 'text', text: 'a'.repeat(1000) }])
  addCall(session, 'b', 'read')
  addResult(session, 'b', [{ type: 'text', text: 'b'.repeat(1000) }])
  const harness = makeHarness({ maxToolTokens: 10, targetToolTokens: 5, keepRecentResults: 0, protectedTools: [] }, { toolNames: ['web_search'] })
  await harness.handlers.get('agent/pre-step').handler(
    { agent: { session }, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(harness.spillSaves.length, 0)
})

test('exact duplicate successful result is elided with a backup', async () => {
  const { session } = makeSession()
  const text = 'same-output:' + 'd'.repeat(3000)
  addCall(session, 'first', 'read')
  addResult(session, 'first', [{ type: 'text', text }])
  const harness = makeHarness({ dedupeMinChars: 100 })
  let nextCalled = false
  const decision = await harness.handlers.get('tools/post-execute').handler(
    { name: 'read', callId: 'second', agent: { session }, signal: new AbortController().signal },
    { isError: false, content: [{ type: 'text', text }] },
    async () => { nextCalled = true; return { kind: 'accept' } },
  )
  assert.equal(nextCalled, true)
  assert.equal(decision.kind, 'accept')
  assert.ok(decision.content[0].text.startsWith('[token-saver] Duplicate read result'))
  assert.equal(harness.spillSaves.length, 1)
  assert.equal(harness.spillSaves[0].content, text)
  assert.equal(harness.spillSaves[0].source.label, 'token-saver-duplicate-backup')
  const status = harness.commands[0].handler({ agent: { session }, rawInput: '' })
  assert.match(status.text, /Exact duplicate results elided: 1/)
  const reset = harness.commands[0].handler({ agent: { session }, rawInput: ' reset ' })
  assert.match(reset.text, /Token saver counters reset for this session; existing replacements remain/)
  assert.match(harness.commands[0].handler({ agent: { session }, rawInput: '' }).text, /elided: 0/)
})

test('non-duplicate, error, protected, nested and spill-failure cases keep original results', async () => {
  const { session } = makeSession()
  const text = 'same-output:' + 'z'.repeat(3000)
  addCall(session, 'first', 'read')
  addResult(session, 'first', [{ type: 'text', text }])
  const baseExec = { name: 'read', callId: 'second', agent: { session }, signal: new AbortController().signal }
  const original = { isError: false, content: [{ type: 'text', text }] }
  const accept = async () => ({ kind: 'accept' })

  const harness = makeHarness({ dedupeMinChars: 100 })
  const handler = harness.handlers.get('tools/post-execute').handler
  const otherText = 'different:' + 'z'.repeat(3000)
  const different = await handler(baseExec, { ...original, content: [{ type: 'text', text: otherText }] }, accept)
  assert.equal(different.content, undefined)
  const asError = await handler(baseExec, { ...original, isError: true }, accept)
  assert.equal(asError.content, undefined)
  const protectedResult = await handler({ ...baseExec, name: 'skill' }, original, accept)
  assert.equal(protectedResult.content, undefined)
  const nested = await handler({ ...baseExec, parent: {} }, original, accept)
  assert.equal(nested.content, undefined)
  const blocked = await handler(baseExec, original, async () => ({ kind: 'block', feedback: [] }))
  assert.equal(blocked.kind, 'block')
  const valueDecision = await handler(baseExec, original, async () => ({ kind: 'accept', value: 'v' }))
  assert.equal(valueDecision.value, 'v')

  const noTools = makeHarness({ dedupeMinChars: 100 }, { toolNames: ['web_search'] })
  const skipped = await noTools.handlers.get('tools/post-execute').handler(baseExec, original, accept)
  assert.equal(skipped.content, undefined)

  const failing = makeHarness({ dedupeMinChars: 100 }, { failSpill: true })
  const failed = await failing.handlers.get('tools/post-execute').handler(baseExec, original, accept)
  assert.equal(failed.content, undefined)
  assert.equal(failing.warnings.length, 1)
})

let failed = 0
for (const { title, fn } of tests) {
  try {
    await fn()
    console.log(`PASS ${title}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${title}`)
    console.error(error)
  }
}
console.log(`\n${tests.length - failed}/${tests.length} tests passed`)
if (failed > 0) process.exitCode = 1
