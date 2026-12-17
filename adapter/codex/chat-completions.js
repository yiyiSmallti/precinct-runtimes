// Codex speaks Responses. Alcove's custom Chat Completions route has a
// different wire format, but its endpoint, model and credentials are already
// fully specified by the host. Do not run model selection a second time.
import { createPiAiRegistry, customHeaders, readCustomFileKey } from '../common/piai.js'

export function codexTransport (providerId) {
  if (providerId !== 'custom' || (process.env.ALCOVE_CUSTOM_API || 'openai-completions') !== 'openai-completions') {
    return createPiAiRegistry()
  }
  return {
    resolveModel: (provider, id) => ({ provider, id, api: 'openai-completions' }),
    registry: { streamSimple: streamChat }
  }
}

function chatMessages ({ systemPrompt, messages }) {
  const out = []
  const pending = []
  function flushImages () {
    if (pending.length) out.push({ role: 'user', content: pending.splice(0) })
  }
  if (systemPrompt) out.push({ role: 'system', content: systemPrompt })
  for (const { role, content, toolCallId } of messages) {
    if (role !== 'toolResult') flushImages()
    const text = content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    const images = content.filter(b => b.type === 'image').map(b => ({
      type: 'image_url', image_url: { url: 'data:' + b.mimeType + ';base64,' + b.data }
    }))
    if (role === 'assistant') {
      const calls = content.filter(b => b.type === 'toolCall').map(b => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.arguments) }
      }))
      const reasoning = content.filter(b => b.type === 'thinking').map(b => b.thinking).join('\n')
      out.push({
        role, content: text || null,
        ...(calls.length && { tool_calls: calls }),
        ...(reasoning && { reasoning_content: reasoning })
      })
    } else if (role === 'toolResult') {
      out.push({ role: 'tool', tool_call_id: toolCallId, content: text || (images.length ? '[image]' : '') })
      // A tool message must be text. Put its pictures after all results of
      // the same parallel tool batch, as an image-bearing user message.
      if (images.length) pending.push(...images)
    } else {
      out.push({ role: 'user', content: images.length ? content.map(b => b.type === 'image' ? images.shift() : b) : text })
    }
  }
  flushImages()
  return out
}

// Accept SSE records split across arbitrary byte boundaries, including a
// final usage-only chunk. A dropped connection must not complete a tool.
async function * chunks (response) {
  if (response.headers.get('content-type')?.includes('application/json')) {
    yield await response.json()
    return
  }
  const decoder = new TextDecoder()
  let buf = ''
  for await (const bytes of response.body) {
    buf += decoder.decode(bytes, { stream: true })
    let end
    while ((end = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, end).trim()
      buf = buf.slice(end + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') return
      if (data) yield JSON.parse(data)
    }
  }
  const last = (buf + decoder.decode()).trim()
  if (last.startsWith('data:') && last.slice(5).trim() !== '[DONE]') yield JSON.parse(last.slice(5))
}

async function * streamChat (model, context, { signal, reasoning, maxTokens }) {
  const base = process.env.ALCOVE_CUSTOM_BASE_URL?.replace(/\/+$/, '')
  const key = readCustomFileKey() || process.env.ALCOVE_CUSTOM_API_KEY
  if (!base || !model.id || !key) throw new Error('Alcove 自定义模型缺少地址、模型或凭据')
  const headers = new Headers(customHeaders())
  headers.set('content-type', 'application/json')
  headers.set('authorization', 'Bearer ' + key)
  headers.set('user-agent', 'Alcove-Codex/0.2.4')
  const body = { model: model.id, messages: chatMessages(context), stream: true, stream_options: { include_usage: true } }
  if (context.tools?.length) body.tools = context.tools.map(tool => ({ type: 'function', function: tool }))
  if (maxTokens) body.max_tokens = maxTokens
  if (reasoning && reasoning !== 'off' && reasoning !== 'none') body.reasoning_effort = reasoning
  const res = await fetch(base + '/chat/completions', {
    method: 'POST', headers, signal, body: JSON.stringify(body), redirect: 'error'
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error('Alcove 自定义模型请求失败 (HTTP ' + res.status + ')')
  }
  const calls = new Map()
  let text = '', thought = '', finish, usage
  for await (const data of chunks(res)) {
    if (data.error) throw new Error('Alcove 自定义模型返回错误')
    if (data.usage) usage = data.usage
    const choice = data.choices?.[0]
    if (!choice) continue
    const part = choice.delta || choice.message || {}
    if (part.content) {
      text += part.content
      yield { type: 'text_delta', delta: part.content }
    }
    thought += part.reasoning_content || part.reasoning || ''
    for (const [index, item] of (part.tool_calls || []).entries()) {
      const i = item.index ?? index
      const call = calls.get(i) || { id: '', name: '', args: '' }
      call.id ||= item.id
      call.name += item.function?.name || ''
      call.args += item.function?.arguments || ''
      calls.set(i, call)
    }
    finish = choice.finish_reason || finish
  }
  if (!['stop', 'tool_calls', 'length'].includes(finish) || (finish === 'length' && calls.size) ||
      (finish === 'tool_calls' && !calls.size)) {
    throw new Error('Alcove 自定义模型响应未完整结束')
  }
  const content = []
  if (thought) content.push({ type: 'thinking', thinking: thought })
  if (text) content.push({ type: 'text', text })
  for (const call of calls.values()) {
    if (!call.name || !call.id) throw new Error('模型返回的工具调用缺少名称或编号')
    let args
    try { args = JSON.parse(call.args || '{}') } catch { throw new Error('模型返回的工具参数不完整') }
    if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('模型返回的工具参数格式错误')
    content.push({ type: 'toolCall', name: call.name, id: call.id, arguments: args })
  }
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0
  yield { type: 'done', message: {
    content, stopReason: finish, usage: {
      input: Math.max(0, (usage?.prompt_tokens || 0) - cached), cacheRead: cached, output: usage?.completion_tokens || 0
    }
  } }
}
