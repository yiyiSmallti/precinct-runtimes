#!/usr/bin/env node
// The `alcove` MCP server Claude Code calls for permission decisions
// (--permission-prompt-tool mcp__alcove__approve). It is a stdio JSON-RPC
// server that forwards every decision to the adapter over a loopback/unix
// socket authenticated by a process-scoped token. It NEVER falls back to allow:
// any failure — socket down, adapter gone, timeout, bad shape — is a deny.
//
// argv: <socket endpoint>; the MCP config supplies the capability via env.
//   posix: unix socket path; windows: 127.0.0.1:port
import net from 'node:net'

const endpoint = process.argv[2] || ''
const token = process.env.ALCOVE_PERMISSION_TOKEN || ''
delete process.env.ALCOVE_PERMISSION_TOKEN
const TIMEOUT_MS = 120000

function send (obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function denyResult (message) {
  return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message }) }] }
}

// askAdapter forwards one permission request and resolves the decision
// object {behavior, ...}; every failure path is a deny.
function askAdapter (args) {
  return new Promise((resolve) => {
    const deny = (message) => resolve({ behavior: 'deny', message })
    if (!endpoint || !token) {
      deny('alcove permission channel is not configured')
      return
    }
    let socket
    let settled = false
    const finish = (decision) => {
      if (settled) return
      settled = true
      try { socket?.destroy() } catch {}
      resolve(decision)
    }
    const fail = (why) => finish({ behavior: 'deny', message: why })
    const timer = setTimeout(() => fail('alcove permission channel timed out'), TIMEOUT_MS)
    try {
      if (endpoint.includes(':') && !endpoint.startsWith('/')) {
        const [host, port] = endpoint.split(':')
        socket = net.connect(Number(port), host)
      } else {
        socket = net.connect(endpoint)
      }
    } catch {
      clearTimeout(timer)
      deny('alcove permission channel unavailable')
      return
    }
    let buf = ''
    const id = 1
    socket.once('error', () => {
      clearTimeout(timer)
      fail('alcove permission channel unreachable')
    })
    socket.once('connect', () => {
      socket.write(JSON.stringify({
        id,
        token,
        tool_name: args.tool_name,
        input: args.input,
        tool_use_id: args.tool_use_id
      }) + '\n')
    })
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      const idx = buf.indexOf('\n')
      if (idx < 0) return
      clearTimeout(timer)
      let msg
      try { msg = JSON.parse(buf.slice(0, idx)) } catch {
        fail('alcove permission channel answered garbage')
        return
      }
      const d = msg?.decision
      if (!d || (d.behavior !== 'allow' && d.behavior !== 'deny')) {
        fail('alcove permission channel refused')
        return
      }
      if (d.behavior === 'allow' && (typeof d.updatedInput !== 'object' || d.updatedInput === null)) {
        fail('alcove permission channel answered a malformed allow')
        return
      }
      finish(d)
    })
    socket.on('close', () => {
      if (!settled) {
        clearTimeout(timer)
        fail('alcove permission channel closed')
      }
    })
  })
}

import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, terminal: false })
rl.on('line', async (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: (msg.params && msg.params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'alcove', version: '0.1.0' }
      }
    })
    return
  }
  if (msg.method === 'notifications/initialized' || msg.method === 'initialized') return
  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'approve',
          description: 'Ask the Alcove user to approve a tool use',
          inputSchema: {
            type: 'object',
            properties: {
              tool_name: { type: 'string' },
              input: { type: 'object' },
              tool_use_id: { type: 'string' }
            },
            required: ['tool_name', 'input', 'tool_use_id']
          }
        }]
      }
    })
    return
  }
  if (msg.method === 'tools/call') {
    const args = (msg.params && msg.params.arguments) || {}
    const decision = await askAdapter(args)
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(decision) }] } })
    return
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
  }
})
// never used directly; documents the deny shape
void denyResult
