import net from 'node:net'
import { randomUUID } from 'node:crypto'

export const PROTOCOL = 'alcove-bridge/1'
const OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled'])

class Peer {
  constructor (socket, onRequest) {
    this.socket = socket
    this.onRequest = onRequest
    this.nextId = 0
    this.pending = new Map()
    this.closed = false
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '')
        buf = buf.slice(i + 1)
        if (!line) continue
        let m
        try { m = JSON.parse(line) } catch { continue }
        if (m.id !== undefined && m.method === undefined) {
          const p = this.pending.get(m.id)
          if (!p) continue
          this.pending.delete(m.id)
          if (m.error) p.reject(Object.assign(new Error(m.error.message), { code: m.error.code }))
          else p.resolve(m.result)
        } else if (m.id !== undefined) {
          const id = m.id
          Promise.resolve()
            .then(() => this.onRequest(m.method, m.params ?? {}))
            .then(
              (result) => this.send({ jsonrpc: '2.0', id, result }),
              (err) => this.send({ jsonrpc: '2.0', id, error: { code: err?.code ?? -32603, message: String(err?.message ?? err) } })
            )
        }
      }
    })
    const fail = () => {
      this.closed = true
      for (const p of this.pending.values()) p.reject(new Error('alcove bridge disconnected'))
      this.pending.clear()
    }
    socket.on('close', fail)
    socket.on('error', fail)
  }

  send (frame) {
    if (!this.closed) this.socket.write(JSON.stringify(frame) + '\n')
  }

  request (method, params) {
    if (this.closed) return Promise.reject(new Error('alcove bridge disconnected'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify (method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  close () {
    this.closed = true
    try { this.socket.destroy() } catch {}
  }
}

export async function connectBridge ({ onCancelSession } = {}) {
  const endpoint = process.env.ALCOVE_BRIDGE_HOST
  const token = process.env.ALCOVE_BRIDGE_HOST_TOKEN
  delete process.env.ALCOVE_BRIDGE_HOST
  delete process.env.ALCOVE_BRIDGE_HOST_TOKEN
  if (!endpoint || !token) {
    return createFallbackBridge()
  }

  const peer = await new Promise((resolve) => {
    const socket = net.connect(endpoint)
    socket.once('error', (err) => {
      process.stderr.write(`precinct-runtimes: bridge connect failed: ${err.message}\n`)
      resolve(undefined)
    })
    socket.once('connect', async () => {
      const p = new Peer(socket, async (method, params) => {
        if (method === 'session.cancel') {
          const cancelled = await onCancelSession?.(params.sessionId)
          return { cancelled: Boolean(cancelled) }
        }
        throw Object.assign(new Error(`unsupported: ${method}`), { code: -32021 })
      })
      try {
        await p.request('host.hello', { protocol: PROTOCOL, token, pid: process.pid })
        resolve(p)
      } catch (err) {
        process.stderr.write(`precinct-runtimes: bridge handshake refused: ${err.message}\n`)
        socket.destroy()
        resolve(undefined)
      }
    })
  })

  if (!peer) return createFallbackBridge()

  async function askWithAbort (method, params, signal) {
    if (peer.closed || signal?.aborted) return undefined
    const requestId = randomUUID()
    const onAbort = () => peer.notify('request.cancel', { requestId })
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await peer.request(method, { requestId, ...params })
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  return {
    connected: true,
    async askApproval ({ sessionId, toolName, callId, reason, displayReason }, signal) {
      try {
        const res = await askWithAbort('approval.ask', { sessionId, toolName, callId, reason, displayReason }, signal)
        return OUTCOMES.has(res?.outcome) ? res.outcome : 'rejected'
      } catch {
        return 'rejected'
      }
    },
    async askQuestions ({ sessionId, callId, questions }, signal) {
      const res = await askWithAbort('questions.ask', { sessionId, callId, questions }, signal)
      return Array.isArray(res?.answers) ? res.answers : []
    },
    sendLive (params) {
      if (!peer.closed) peer.notify('session.live', params)
    },
    close () {
      peer.close()
    }
  }
}

function createFallbackBridge () {
  return {
    connected: false,
    async askApproval () { return 'rejected' },
    async askQuestions () { throw new Error('question channel unavailable') },
    sendLive () {},
    close () {}
  }
}
