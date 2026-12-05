import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

export async function listen (t, handler) {
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(() => {
      if (response.headersSent) response.destroy()
      else response.writeHead(400).end()
    })
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  t.after(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  return `http://127.0.0.1:${server.address().port}`
}

export async function waitFor (check, description, ms = 60_000) {
  const deadline = Date.now() + ms
  do {
    const result = check()
    if (result) return result
    await delay(25)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${description}`)
}

export function rpcProcess (command, args, { hostAnswers = {}, ...options }) {
  const child = spawn(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
  const notifications = []
  const pending = new Map()
  let stderr = ''
  let nextId = 0
  let failure
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-8192) })

  function fail (error) {
    failure ??= error
    for (const finish of pending.values()) finish(error)
  }

  child.on('error', fail)
  child.stdin.on('error', fail)
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    fail(new Error(`Child closed (${code ?? signal})\n${stderr}`))
    resolve({ code, signal, stderr })
  }))
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      fail(new Error('Child wrote a non-JSON line to the RPC stream'))
      return
    }
    if (message.method) {
      notifications.push(message)
      if (message.id !== undefined) {
        const { id, method } = message
        const answer = Object.hasOwn(hostAnswers, method)
          ? { result: hostAnswers[method] }
          : { error: { code: -32601, message: `Unsupported host method ${method}` } }
        send({ id, ...answer })
      }
    } else if (message.error) pending.get(message.id)?.(new Error(message.error.message))
    else pending.get(message.id)?.(null, message.result)
  })

  function send (message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }

  async function stop () {
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
    try {
      return await closed
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    notifications,
    stop,
    notify (method, params) { send({ method, params }) },
    request (method, params, timeout = 60_000) {
      if (failure) return Promise.reject(failure)
      const id = ++nextId
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.get(id)?.(new Error(`${method} timed out\n${stderr}`))
        }, timeout)
        pending.set(id, (error, result) => {
          clearTimeout(timer)
          pending.delete(id)
          if (error) reject(error)
          else resolve(result)
        })
        send({ id, method, params })
      })
    }
  }
}

export async function fakeDeepSeek (t, reply) {
  const requests = []
  const url = await listen(t, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/messages') {
      response.writeHead(404).end()
      return
    }
    let raw = ''
    for await (const chunk of request) raw += chunk
    const { model, messages, stream, system } = JSON.parse(raw)
    const hasTelemetryHeader = Object.hasOwn(request.headers, 'x-deepseek-harness-user-id')
    requests.push({ model, messages, stream, system, hasTelemetryHeader })

    const events = [
      { type: 'message_start', message: { id: 'msg_e2e', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' }
    ]
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  })
  return { url, requests }
}
