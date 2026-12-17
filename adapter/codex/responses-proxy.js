import { randomBytes, randomUUID } from 'node:crypto'
import http from 'node:http'
import { codexTransport } from './chat-completions.js'
import { repairDsmlArguments } from '../common/piai.js'

function extractContentText (content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => {
    if (!part) return ''
    if (typeof part === 'string') return part
    if (typeof part.text === 'string') return part.text
    return ''
  }).filter(Boolean).join('\n')
}

// Dynamic MCP results may carry images in Responses function_call_output.
function convertContent (content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  return content.flatMap(part => {
    if (typeof part?.text === 'string') return [{ type: 'text', text: part.text }]
    const url = part?.image_url?.url || part?.image_url
    const match = typeof url === 'string' && /^data:([^;,]+);base64,(.+)$/s.exec(url)
    return match ? [{ type: 'image', mimeType: match[1], data: match[2] }] : []
  })
}

function convertResponsesInput (payload, providerId, modelId) {
  const systemParts = []
  if (typeof payload.instructions === 'string' && payload.instructions.trim()) {
    systemParts.push(payload.instructions.trim())
  }
  const messages = []
  const callNames = new Map()
  const customToolNames = new Set()
  // A resumed thread can switch from top-level tools to declarations in
  // the input. Resolve each request independently, never from past calls.
  const definitions = Array.isArray(payload.tools) ? [...payload.tools] : []
  const toolName = item => item.namespace ? item.namespace + '__' + item.name : item.name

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
        api: 'openai-completions',
        provider: providerId,
        model: modelId,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: Date.now()
      }
    }
    return pendingAssistant
  }

  let seenUser = false
  const input = typeof payload.input === 'string' ? [{ role: 'user', content: payload.input }] : payload.input
  for (const item of input || []) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'additional_tools' && item.role === 'developer' && Array.isArray(item.tools)) {
      definitions.push(...item.tools)
      continue
    }
    if (item.type === 'message' || (!item.type && item.role)) {
      const role = item.role
      const text = extractContentText(item.content)
      if ((role === 'system' || role === 'developer') && !seenUser) {
        if (text.trim()) systemParts.push(text.trim())
        continue
      }
      if (role === 'system' || role === 'developer' || role === 'user') {
        flushAssistant()
        seenUser = true
        const content = convertContent(item.content)
        if (content.length) {
          messages.push({
            role: 'user',
            content,
            timestamp: Date.now()
          })
        }
        continue
      }
      if (role === 'assistant') {
        const a = ensureAssistant()
        if (text) a.content.push({ type: 'text', text })
        continue
      }
    }

    if (item.type === 'reasoning') {
      const a = ensureAssistant()
      const summaryText = Array.isArray(item.summary)
        ? item.summary.map((s) => s?.text || '').filter(Boolean).join('\n')
        : ''
      const contentText = Array.isArray(item.content)
        ? item.content.map((c) => c?.text || '').filter(Boolean).join('\n')
        : ''
      const thought = contentText || summaryText
      if (thought) a.content.push({ type: 'thinking', thinking: thought })
      continue
    }

    if (item.type === 'function_call') {
      const a = ensureAssistant()
      const callId = item.call_id || item.id || `call_${randomUUID()}`
      const name = toolName(item) || 'tool'
      callNames.set(callId, name)
      let args = {}
      if (typeof item.arguments === 'string') {
        try { args = JSON.parse(item.arguments || '{}') } catch { args = { raw: item.arguments } }
      } else if (item.arguments && typeof item.arguments === 'object') {
        args = item.arguments
      }
      a.content.push({ type: 'toolCall', id: callId, name, arguments: args })
      continue
    }

    if (item.type === 'custom_tool_call') {
      const a = ensureAssistant()
      const callId = item.call_id || item.id || `call_${randomUUID()}`
      const name = toolName(item) || 'custom_tool'
      callNames.set(callId, name)
      a.content.push({ type: 'toolCall', id: callId, name, arguments: { input: String(item.input ?? '') } })
      continue
    }

    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      flushAssistant()
      const callId = item.call_id || ''
      const content = convertContent(item.output)
      messages.push({
        role: 'toolResult',
        toolCallId: callId,
        toolName: callNames.get(callId) || 'tool',
        content,
        isError: false,
        timestamp: Date.now()
      })
    }
  }
  flushAssistant()

  const byName = new Map()
  const namespaceMap = new Map()
  function register (t, namespace) {
    if (!t?.name || !['function', 'custom'].includes(t.type)) return
    const name = toolName({ namespace, name: t.name })
    if (byName.has(name)) return
    if (namespace) namespaceMap.set(name, { namespace, name: t.name })
    if (t.type === 'custom') {
      customToolNames.add(name)
      byName.set(name, {
        name,
        description: `${t.description || t.name}\nPass the complete raw tool payload string in the \`input\` property.`,
        parameters: {
          type: 'object',
          properties: { input: { type: 'string', description: 'Raw input text for this tool' } },
          required: ['input'],
          additionalProperties: false
        }
      })
    } else {
      byName.set(name, {
        name,
        description: t.description || t.name,
        parameters: t.parameters || { type: 'object', properties: {} }
      })
    }
  }
  for (const t of definitions) {
    if (t?.type === 'namespace' && t.name && Array.isArray(t.tools)) {
      for (const sub of t.tools) register(sub, t.name)
    } else {
      register(t)
    }
  }

  return {
    systemPrompt: systemParts.join('\n\n'),
    messages,
    tools: [...byName.values()],
    customToolNames,
    namespaceMap
  }
}

export async function startResponsesProxy ({ getRoute }) {
  const token = randomBytes(24).toString('hex')
  let transport

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || ''
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Unauthorized' } }))
      return
    }
    const urlPath = (req.url || '').split('?')[0]
    if (req.method === 'GET' && urlPath.endsWith('/models')) {
      const { modelId } = getRoute()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model' }] }))
      return
    }
    if (req.method !== 'POST' || !urlPath.endsWith('/responses')) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `Unsupported endpoint ${req.method} ${urlPath}` } }))
      return
    }

    let rawBody = ''
    for await (const chunk of req) rawBody += chunk
    let payload
    try {
      payload = JSON.parse(rawBody)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Invalid JSON body' } }))
      return
    }

    const ac = new AbortController()
    res.on('close', () => { if (!res.writableEnded) ac.abort() })

    try {
      const { providerId, modelId, reasoningEffort } = getRoute()
      transport ??= codexTransport(providerId)
      const { registry, resolveModel } = await transport
      const targetModel = resolveModel(providerId, modelId)
      const { systemPrompt, messages, tools, customToolNames, namespaceMap } = convertResponsesInput(payload, providerId, targetModel.id)
      const effort = reasoningEffort || (providerId === 'custom' ? undefined : payload.reasoning?.effort)

      const respId = `resp_${randomUUID().replace(/-/g, '')}`
      const wantsStream = payload.stream !== false

      if (wantsStream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })
      }

      const sendSse = (event, data) => {
        if (wantsStream && !res.writableEnded) {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
      }

      sendSse('response.created', {
        type: 'response.created',
        response: { id: respId, object: 'response', status: 'in_progress', output: [] }
      })

      const stream = registry.streamSimple(targetModel, {
        systemPrompt,
        messages,
        tools
      }, {
        ...(effort ? { reasoning: effort } : {}),
        sessionId: payload.prompt_cache_key || undefined,
        signal: ac.signal
      })

      let finalMessage = null
      let streamError = null
      let msgItemOpened = false
      let msgOutputIndex = -1
      let nextOutputIndex = 0
      const msgItemId = `msg_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      let streamedText = ''

      const openMsgIfNeeded = () => {
        if (msgItemOpened) return
        msgItemOpened = true
        msgOutputIndex = nextOutputIndex++
        sendSse('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: msgOutputIndex,
          item: { id: msgItemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
        })
        sendSse('response.content_part.added', {
          type: 'response.content_part.added',
          item_id: msgItemId,
          output_index: msgOutputIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] }
        })
      }

      for await (const ev of stream) {
        if (ev.type === 'text_delta' && ev.delta) {
          openMsgIfNeeded()
          streamedText += ev.delta
          sendSse('response.output_text.delta', {
            type: 'response.output_text.delta',
            item_id: msgItemId,
            output_index: msgOutputIndex,
            content_index: 0,
            delta: ev.delta
          })
        } else if (ev.type === 'done') {
          finalMessage = ev.message
        } else if (ev.type === 'error') {
          streamError = ev.error
        }
      }

      if (streamError) {
        const errMsg = streamError.errorMessage || 'Upstream model error'
        if (wantsStream) {
          sendSse('error', { type: 'error', error: { message: errMsg, code: 'server_error' } })
          res.end()
        } else {
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: errMsg } }))
        }
        return
      }

      if (!finalMessage) {
        throw new Error('Empty upstream response')
      }

      const outputItems = []
      const textBlocks = finalMessage.content.filter((b) => b.type === 'text').map((b) => b.text || '').join('')
      const finalText = textBlocks || streamedText

      if (msgItemOpened || finalText) {
        if (!msgItemOpened) {
          openMsgIfNeeded()
          if (finalText) {
            sendSse('response.output_text.delta', {
              type: 'response.output_text.delta',
              item_id: msgItemId,
              output_index: msgOutputIndex,
              content_index: 0,
              delta: finalText
            })
          }
        }
        const msgItem = {
          id: msgItemId,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: finalText, annotations: [] }]
        }
        sendSse('response.output_text.done', {
          type: 'response.output_text.done',
          item_id: msgItemId,
          output_index: msgOutputIndex,
          content_index: 0,
          text: finalText
        })
        sendSse('response.content_part.done', {
          type: 'response.content_part.done',
          item_id: msgItemId,
          output_index: msgOutputIndex,
          content_index: 0,
          part: { type: 'output_text', text: finalText, annotations: [] }
        })
        sendSse('response.output_item.done', {
          type: 'response.output_item.done',
          output_index: msgOutputIndex,
          item: msgItem
        })
        outputItems.push(msgItem)
      }

      for (const b of finalMessage.content) {
        if (b.type === 'thinking' && b.thinking) {
          const rIndex = nextOutputIndex++
          const rItem = {
            id: `rs_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: b.thinking }]
          }
          sendSse('response.output_item.added', { type: 'response.output_item.added', output_index: rIndex, item: rItem })
          sendSse('response.output_item.done', { type: 'response.output_item.done', output_index: rIndex, item: rItem })
          outputItems.push(rItem)
        } else if (b.type === 'toolCall') {
          const repaired = repairDsmlArguments(b.arguments) ?? b.arguments ?? {}
          const outIdx = nextOutputIndex++
          const callId = b.id || `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`
          const itemId = `fc_${randomUUID().replace(/-/g, '').slice(0, 16)}`
          const identity = namespaceMap.get(b.name) || { name: b.name }
          if (customToolNames.has(b.name)) {
            const rawInput = typeof repaired.input === 'string' ? repaired.input : JSON.stringify(repaired)
            const cItem = {
              id: itemId,
              type: 'custom_tool_call',
              call_id: callId,
              ...identity,
              input: rawInput,
              status: 'completed'
            }
            sendSse('response.output_item.added', { type: 'response.output_item.added', output_index: outIdx, item: cItem })
            sendSse('response.output_item.done', { type: 'response.output_item.done', output_index: outIdx, item: cItem })
            outputItems.push(cItem)
          } else {
            const argStr = JSON.stringify(repaired)
            const fcItem = {
              id: itemId,
              type: 'function_call',
              call_id: callId,
              ...identity,
              arguments: argStr,
              status: 'completed'
            }
            sendSse('response.output_item.added', {
              type: 'response.output_item.added',
              output_index: outIdx,
              item: { ...fcItem, arguments: '', status: 'in_progress' }
            })
            sendSse('response.function_call_arguments.delta', {
              type: 'response.function_call_arguments.delta',
              item_id: itemId,
              output_index: outIdx,
              delta: argStr
            })
            sendSse('response.function_call_arguments.done', {
              type: 'response.function_call_arguments.done',
              item_id: itemId,
              output_index: outIdx,
              arguments: argStr
            })
            sendSse('response.output_item.done', {
              type: 'response.output_item.done',
              output_index: outIdx,
              item: fcItem
            })
            outputItems.push(fcItem)
          }
        }
      }

      const u = finalMessage.usage || {}
      const completedResponse = {
        id: respId,
        object: 'response',
        status: 'completed',
        model: targetModel.id,
        output: outputItems,
        usage: {
          input_tokens: (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0),
          input_tokens_details: { cached_tokens: u.cacheRead || 0 },
          output_tokens: u.output || 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) + (u.output || 0)
        }
      }

      if (wantsStream) {
        sendSse('response.completed', { type: 'response.completed', response: completedResponse })
        res.end()
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(completedResponse))
      }
    } catch (err) {
      const msg = String(err?.message ?? err)
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: msg } }))
      } else if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { message: msg, code: 'server_error' } })}\n\n`)
        res.end()
      }
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    token,
    close () {
      try { server.close() } catch {}
    }
  }
}
