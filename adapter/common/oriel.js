import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const ORIEL_PROTOCOL = 'oriel/2'

export const BROWSER_TOOL_DEFS = [
  {
    name: 'browser_open',
    description: 'Open an HTTP/HTTPS URL in Alcove\'s workspace browser pane and wait for it to load.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL to navigate to' } },
      required: ['url'],
      additionalProperties: false
    },
    method: 'open',
    mapArgs: (a) => ({ url: String(a.url || '') })
  },
  {
    name: 'browser_snapshot',
    description: 'Read the current page title, URL, text, and [eN] interactive element refs in Alcove\'s browser pane.',
    parameters: {
      type: 'object',
      properties: { from: { type: 'number', description: 'Optional pagination cursor from previous next field' } },
      additionalProperties: false
    },
    method: 'snapshot',
    mapArgs: (a) => (a?.from !== undefined ? { from: Number(a.from) } : {})
  },
  {
    name: 'browser_click',
    description: 'Click an interactive element by its ref from the latest browser_snapshot.',
    parameters: {
      type: 'object',
      properties: { ref: { type: 'string', description: 'Element ref such as e1' } },
      required: ['ref'],
      additionalProperties: false
    },
    method: 'click',
    mapArgs: (a) => ({ ref: String(a.ref || '') })
  },
  {
    name: 'browser_type',
    description: 'Type text into an input element by its ref from the latest browser_snapshot.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref' },
        text: { type: 'string', description: 'Text to enter' },
        submit: { type: 'boolean', description: 'Press Enter after typing' },
        append: { type: 'boolean', description: 'Append instead of replacing' }
      },
      required: ['ref', 'text'],
      additionalProperties: false
    },
    method: 'type',
    mapArgs: (a) => ({
      ref: String(a.ref || ''),
      text: String(a.text ?? ''),
      submit: Boolean(a.submit),
      append: Boolean(a.append)
    })
  },
  {
    name: 'browser_press',
    description: 'Send a key press (e.g. Enter, Escape, ArrowDown) to the active browser page.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Key name' } },
      required: ['key'],
      additionalProperties: false
    },
    method: 'press',
    mapArgs: (a) => ({ key: String(a.key || '') })
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the active browser page.',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'] },
        ref: { type: 'string', description: 'Optional element ref' }
      },
      required: ['direction'],
      additionalProperties: false
    },
    method: 'scroll',
    mapArgs: (a) => ({ direction: String(a.direction || 'down'), ...(a.ref ? { ref: String(a.ref) } : {}) })
  },
  {
    name: 'browser_back',
    description: 'Navigate back in the workspace browser history.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    method: 'back',
    mapArgs: () => ({})
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a PNG screenshot of the workspace browser pane and save it to a temporary file.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    method: 'screenshot',
    mapArgs: () => ({})
  }
]

export async function connectOriel () {
  const endpoint = process.env.ORIEL_HOST
  const token = process.env.ORIEL_HOST_TOKEN
  delete process.env.ORIEL_HOST
  delete process.env.ORIEL_HOST_TOKEN
  if (!endpoint || !token) return null

  return new Promise((resolve) => {
    const socket = net.connect(endpoint)
    let nextId = 0
    const pending = new Map()
    let closed = false
    let buf = ''

    const failAll = () => {
      closed = true
      for (const p of pending.values()) p.reject(new Error('oriel disconnected'))
      pending.clear()
    }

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
          const p = pending.get(m.id)
          if (!p) continue
          pending.delete(m.id)
          if (m.error) p.reject(new Error(m.error.message || 'oriel error'))
          else p.resolve(m.result)
        }
      }
    })
    socket.on('close', failAll)
    socket.once('error', () => { failAll(); resolve(null) })

    const call = (method, params) => {
      if (closed) return Promise.reject(new Error('oriel disconnected'))
      const id = ++nextId
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej })
        socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    }

    socket.once('connect', async () => {
      try {
        await call('host.hello', { protocol: ORIEL_PROTOCOL, token, pid: process.pid })
        socket.unref()
        resolve({
          call,
          async invokeTool (toolName, args) {
            const def = BROWSER_TOOL_DEFS.find((d) => d.name === toolName)
            if (!def) throw new Error(`Unknown browser tool: ${toolName}`)
            const res = await call(def.method, def.mapArgs(args || {}))
            if (toolName === 'browser_screenshot') {
              const dir = path.join(os.tmpdir(), 'oriel')
              mkdirSync(dir, { recursive: true })
              const out = path.join(dir, `shot-${randomUUID()}.png`)
              writeFileSync(out, Buffer.from(res?.png || '', 'base64'))
              return `Saved browser screenshot to ${out}`
            }
            if (toolName === 'browser_snapshot' && res && typeof res === 'object') {
              return `URL: ${res.url || ''}\nTitle: ${res.title || ''}\n\n${res.text || ''}`
            }
            return typeof res === 'string' ? res : JSON.stringify(res, null, 2)
          },
          close () { closed = true; try { socket.destroy() } catch {} }
        })
      } catch {
        socket.destroy()
        resolve(null)
      }
    })
  })
}
