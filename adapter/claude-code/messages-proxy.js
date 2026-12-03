// Loopback Anthropic Messages → pi-ai converter: Claude Code managed mode
// points ANTHROPIC_BASE_URL here when the Alcove route is not a direct
// Anthropic credential (org custom routes included). Binds 127.0.0.1 only
// and rejects every request without the random bearer.
import { randomBytes, randomUUID } from 'node:crypto'
import http from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createPiAiRegistry, customHeaders, readCustomFileKey } from '../common/piai.js'

// partsOf keeps text and base64 image blocks in pi-ai's content shape.
function partsOf (content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  if (!Array.isArray(content)) return []
  const parts = []
  for (const p of content) {
    if (typeof p === 'string') {
      if (p) parts.push({ type: 'text', text: p })
    } else if (p?.type === 'text' && typeof p.text === 'string') {
      if (p.text) parts.push({ type: 'text', text: p.text })
    } else if (p?.type === 'image' && p.source?.type === 'base64' && typeof p.source.data === 'string') {
      parts.push({ type: 'image', data: p.source.data, mimeType: p.source.media_type || 'image/png' })
    }
  }
  return parts
}

// convertInput maps an Anthropic Messages request into pi-ai's shape.
function convertInput (payload, providerId, modelId) {
  const systemParts = []
  if (typeof payload.system === 'string' && payload.system.trim()) {
    systemParts.push(payload.system.trim())
  } else if (Array.isArray(payload.system)) {
    for (const p of payload.system) {
      if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) systemParts.push(p.text.trim())
    }
  }
  const messages = []
  const callNames = new Map()
  let pendingAssistant = null
  const flushAssistant = () => {
    if (!pendingAssistant || pendingAssistant.content.length === 0) {
      pendingAssistant = null
      return
    }
    pendingAssistant.stopReason = pendingAssistant.content.some((b) => b.type === 'toolCall') ? 'toolUse' : 'stop'
    messages.push(pendingAssistant)
    pendingAssistant = null
  }
  const ensureAssistant = () => {
    if (!pendingAssistant) {
      pendingAssistant = {
        role: 'assistant',
        content: [],
        api: 'anthropic-messages',
        provider: providerId,
        model: modelId,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: Date.now()
      }
    }
    return pendingAssistant
  }

  for (const msg of payload.messages || []) {
    if (!msg || typeof msg !== 'object') continue
    if (msg.role === 'user') {
      const blocks = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: String(msg.content ?? '') }]
      const toolResults = blocks.filter((b) => b?.type === 'tool_result')
      const textBlocks = blocks.filter((b) => b?.type !== 'tool_result')
      if (textBlocks.length > 0) {
        flushAssistant()
        const content = partsOf(textBlocks)
        if (content.length > 0) {
          messages.push({ role: 'user', content, timestamp: Date.now() })
        }
      }
      for (const tr of toolResults) {
        flushAssistant()
        const callId = tr.tool_use_id || ''
        const content = partsOf(tr.content)
        messages.push({
          role: 'toolResult',
          toolCallId: callId,
          toolName: callNames.get(callId) || 'tool',
          content: content.length > 0 ? content : [{ type: 'text', text: '' }],
          isError: Boolean(tr.is_error),
          timestamp: Date.now()
        })
      }
      continue
    }
    if (msg.role === 'assistant') {
      const blocks = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: String(msg.content ?? '') }]
      const a = ensureAssistant()
      for (const b of blocks) {
        if (!b) continue
        if (b.type === 'text' && typeof b.text === 'string') {
          a.content.push({ type: 'text', text: b.text })
        } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
          a.content.push({ type: 'thinking', thinking: b.thinking })
        } else if (b.type === 'tool_use') {
          const callId = b.id || `toolu_${randomUUID()}`
          callNames.set(callId, b.name || 'tool')
          a.content.push({ type: 'toolCall', id: callId, name: b.name || 'tool', arguments: b.input && typeof b.input === 'object' ? b.input : {} })
        }
      }
    }
  }
  flushAssistant()

  const tools = []
  for (const t of payload.tools || []) {
    if (!t || typeof t !== 'object' || !t.name) continue
    tools.push({
      name: t.name,
      description: t.description || t.name,
      parameters: t.input_schema || { type: 'object', properties: {} }
    })
  }
  return { systemPrompt: systemParts.join('\n\n'), messages, tools }
}

// Keep Claude's native message blocks, streaming mode and beta parameters intact.
async function forwardCustomMessages (req, res, body, signal) {
  const base = process.env.ALCOVE_CUSTOM_BASE_URL.replace(/\/+$/, '').replace(/\/v1$/, '')
  const headers = new Headers(customHeaders())
  for (const name of ['content-type', 'accept', 'anthropic-version', 'anthropic-beta']) {
    if (!headers.has(name) && req.headers[name]) headers.set(name, req.headers[name])
  }
  const apiKey = readCustomFileKey() || process.env.ALCOVE_CUSTOM_API_KEY
  if (apiKey) headers.set('x-api-key', apiKey)
  // Never replay custom credentials to a redirect target.
  const upstream = await fetch(base + req.url, { method: 'POST', headers, body, signal, redirect: 'manual' })
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel()
    throw new Error('Custom Anthropic endpoint returned a redirect')
  }
  res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' })
  if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res)
  else res.end()
}

export async function startMessagesProxy ({ getRoute }) {
  const token = randomBytes(24).toString('hex')
  let piaiPromise
  const ensureRegistry = () => {
    piaiPromise ??= createPiAiRegistry()
    return piaiPromise
  }

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || ''
    const xKey = req.headers['x-api-key'] || ''
    if (auth !== `Bearer ${token}` && xKey !== token) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Unauthorized' } }))
      return
    }
    const urlPath = (req.url || '').split('?')[0]
    const { providerId, modelId, reasoningEffort } = getRoute()
    const direct = providerId === 'custom' && process.env.ALCOVE_CUSTOM_API === 'anthropic-messages'
    const validPath = direct
      ? urlPath === '/v1/messages' || urlPath === '/v1/messages/count_tokens'
      : urlPath.endsWith('/messages')
    if (req.method !== 'POST' || !validPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: `Unsupported endpoint ${req.method} ${urlPath}` } }))
      return
    }

    const ac = new AbortController()
    res.on('close', () => { if (!res.writableEnded) ac.abort() })

    try {
      let rawBody = ''
      req.setEncoding('utf8')
      for await (const chunk of req) rawBody += chunk
      if (direct) {
        await forwardCustomMessages(req, res, rawBody, ac.signal)
        return
      }
      let payload
      try {
        payload = JSON.parse(rawBody)
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON body' } }))
        return
      }
      const { registry, resolveModel } = await ensureRegistry()
      const targetModel = resolveModel(providerId, modelId)
      const { systemPrompt, messages, tools } = convertInput(payload, providerId, targetModel.id)

      const msgId = `msg_${randomUUID().replace(/-/g, '')}`
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })
      const sendSse = (event, data) => {
        if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      }

      sendSse('message_start', {
        type: 'message_start',
        message: {
          id: msgId, type: 'message', role: 'assistant', model: targetModel.id,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 }
        }
      })

      const stream = registry.streamSimple(targetModel, { systemPrompt, messages, tools }, {
        ...(reasoningEffort ? { reasoning: reasoningEffort } : {}),
        signal: ac.signal
      })

      let blockIndex = -1
      let openKind = null
      const closeBlock = () => {
        if (openKind !== null) {
          sendSse('content_block_stop', { type: 'content_block_stop', index: blockIndex })
          openKind = null
        }
      }
      let finalMessage = null
      let streamError = null
      let textOpen = false

      for await (const ev of stream) {
        if (ev.type === 'text_delta' && ev.delta) {
          if (!textOpen) {
            closeBlock()
            blockIndex++
            openKind = 'text'
            textOpen = true
            sendSse('content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } })
          }
          sendSse('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: ev.delta } })
        } else if (ev.type === 'done') {
          finalMessage = ev.message
        } else if (ev.type === 'error') {
          streamError = ev.error
        }
      }

      if (streamError) {
        throw new Error(streamError.errorMessage || 'Upstream model error')
      }
      if (!finalMessage) {
        throw new Error('Empty upstream response')
      }

      // Thinking and tool_use blocks ride the final message: pi-ai does
      // not stream them incrementally.
      closeBlock()
      for (const b of finalMessage.content || []) {
        if (b.type === 'thinking' && b.thinking) {
          blockIndex++
          sendSse('content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'thinking', thinking: '' } })
          sendSse('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'thinking_delta', thinking: b.thinking } })
          sendSse('content_block_stop', { type: 'content_block_stop', index: blockIndex })
        } else if (b.type === 'toolCall') {
          blockIndex++
          const args = b.arguments && typeof b.arguments === 'object' ? b.arguments : {}
          sendSse('content_block_start', {
            type: 'content_block_start', index: blockIndex,
            content_block: { type: 'tool_use', id: b.id || `toolu_${randomUUID().replace(/-/g, '')}`, name: b.name || 'tool', input: {} }
          })
          sendSse('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } })
          sendSse('content_block_stop', { type: 'content_block_stop', index: blockIndex })
        }
      }
      finalMessage.stopReason = finalMessage.stopReason || 'stop'
      finalMessage.usage = finalMessage.usage || null
      closeBlock()
      const stopReason = finalMessage.stopReason === 'toolUse' ? 'tool_use' : 'end_turn'
      const usage = finalMessage.usage || {}
      sendSse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: {
          input_tokens: usage.inputTokens || usage.input || 0,
          output_tokens: usage.outputTokens || usage.output || 0,
          cache_read_input_tokens: usage.cacheReadTokens || 0,
          cache_creation_input_tokens: usage.cacheWriteTokens || 0
        }
      })
      sendSse('message_stop', { type: 'message_stop' })
      res.end()
    } catch (err) {
      if (!res.writableEnded) {
        if (!res.headersSent) {
          res.writeHead(direct ? 502 : 500, { 'Content-Type': 'application/json' })
        }
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: direct ? 'Custom Anthropic request failed' : String(err?.message ?? err) } }))
      } else {
        res.end()
      }
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    // 127.0.0.1 only: the bearer never leaves the loopback interface.
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  return {
    token,
    baseUrl: `http://127.0.0.1:${port}`,
    close () { try { server.close() } catch {} }
  }
}
