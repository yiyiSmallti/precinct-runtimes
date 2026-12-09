#!/usr/bin/env node
// Fake `claude` CLI for the claude-code adapter e2e: speaks stream-json on
// stdin/stdout, invokes the real permission MCP server from --mcp-config,
// and logs argv/env for assertions.
// env controls:
//   FAKE_CLAUDE_LOG       file to append JSON lines (argv, env snapshot, decisions)
//   FAKE_CLAUDE_BEHAVIOR  'perm' (default) asks permission for a Bash tool
//                         use before finishing; 'plain' just answers text.
//   FAKE_RELEASE_TURN     a turn whose text is 'hold' answers once this file exists
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import readline from 'node:readline'

const logPath = process.env.FAKE_CLAUDE_LOG || ''
const behavior = process.env.FAKE_CLAUDE_BEHAVIOR || 'perm'
const resumeAt = process.argv.indexOf('--resume')
// A resumed session keeps its id, as claude's does.
const sessionId = resumeAt > 0 ? process.argv[resumeAt + 1] : 'claude-fake-' + Math.random().toString(16).slice(2, 10)

function log (obj) {
  if (!logPath) return
  fs.appendFileSync(logPath, JSON.stringify(obj) + '\n')
}

const argv = process.argv.slice(2)
function argAfter (flag) {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : undefined
}
log({
  kind: 'spawn',
  pid: process.pid,
  at: Date.now(),
  argv,
  env: {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
    hasAnthropicApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
    ALCOVE_READ_ONLY: process.env.ALCOVE_READ_ONLY ?? null,
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS ?? null,
    hasSoul: Boolean(process.env.ALCOVE_SOUL_FILE),
    hasPersonalHome: Boolean(process.env.ALCOVE_PERSONAL_HOME)
  },
  cwd: process.cwd()
})

function emit (obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

// invokePermission spawns the MCP server from the --mcp-config file and
// calls its approve tool exactly like claude would.
function invokePermission (toolName, input, toolUseId) {
  return new Promise((resolve) => {
    const configPath = argAfter('--mcp-config')
    if (!configPath) { resolve({ behavior: 'deny', message: 'no mcp config' }); return }
    let config
    try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')) } catch (e) {
      resolve({ behavior: 'deny', message: 'mcp config unreadable' }); return
    }
    const srv = config.mcpServers?.alcove
    if (!srv) { resolve({ behavior: 'deny', message: 'no alcove server in config' }); return }
    const child = spawn(srv.command, srv.args, { env: { ...process.env, ...srv.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.setEncoding('utf8')
    const pending = new Map()
    let nextId = 0
    let buf = ''
    const sendMcp = (obj) => child.stdin.write(JSON.stringify(obj) + '\n')
    const finish = (decision) => {
      try { child.kill() } catch {}
      resolve(decision)
    }
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (!line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const what = pending.get(msg.id)
          pending.delete(msg.id)
          if (what === 'init') {
            sendMcp({ jsonrpc: '2.0', method: 'notifications/initialized' })
            const id = ++nextId
            pending.set(id, 'call')
            sendMcp({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: toolName, input, tool_use_id: toolUseId } } })
          } else {
            try {
              const text = msg.result?.content?.[0]?.text
              finish(JSON.parse(text))
            } catch {
              finish({ behavior: 'deny', message: 'fake could not parse decision' })
            }
          }
        }
      }
    })
    child.on('error', () => finish({ behavior: 'deny', message: 'mcp spawn failed' }))
    setTimeout(() => finish({ behavior: 'deny', message: 'fake mcp timeout' }), 30000)
    const id = ++nextId
    pending.set(id, 'init')
    sendMcp({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-claude', version: '2.1.0' } } })
  })
}

if (argv.includes('--version')) {
  console.log('2.1.0 (Claude Code)')
  process.exit(0)
}

process.on('exit', () => log({ kind: 'exit', pid: process.pid, at: Date.now() }))
// Ended by a signal, as the adapter ends it: still noted.
// FAKE_SIGTERM_DELAY_MS stretches that exit, as a busy claude's can be.
if (behavior !== 'replace') {
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), Number(process.env.FAKE_SIGTERM_DELAY_MS || 0)))
}
emit({ type: 'system', subtype: 'init', session_id: sessionId })

let turn = 0
if (behavior === 'replace') {
  process.on('SIGTERM', async () => {
    // The old process exits only after the new process has its own pending turn.
    while (!fs.existsSync(process.env.FAKE_REPLACEMENT_READY)) await delay(10)
    emit({ type: 'result', subtype: 'success' })
    process.exit(0)
  })
}

const rl = readline.createInterface({ input: process.stdin, terminal: false })
rl.on('line', async (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.type !== 'user') return
  const text = typeof msg.message?.content === 'string' ? msg.message.content : ''
  turn++
  log({ kind: 'input', text })
  if (behavior === 'replace' && text === 'hold') {
    fs.writeFileSync(process.env.FAKE_REPLACEMENT_READY, '')
    while (!fs.existsSync(process.env.FAKE_RELEASE_TURN)) await delay(10)
  } else if (text === 'hold' && process.env.FAKE_RELEASE_TURN) {
    // A turn kept at work until the test lets it finish.
    while (!fs.existsSync(process.env.FAKE_RELEASE_TURN)) await delay(10)
  }
  if (behavior === 'http') {
    const url = process.env.ANTHROPIC_BASE_URL
    const res = await fetch(url + '/v1/messages?beta=true', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01',
        'content-type': 'application/json', 'anthropic-beta': 'test-version'
      },
      body: JSON.stringify({ model: 'test', max_tokens: 12, messages: [{ role: 'user', content: text }] })
    })
    const payload = await res.json()
    log({ kind: 'http', status: res.status, ok: payload.content?.[0]?.text === 'ack',
      isolated: !process.env.ALCOVE_CUSTOM_HEADERS && !process.env.ALCOVE_CUSTOM_API_KEY_FILE && !process.env.ALCOVE_CUSTOM_API_KEY })
  }
  if (behavior !== 'perm') {
    emit({ type: 'assistant', message: { usage: { input_tokens: turn * 100, output_tokens: turn * 10 }, content: [
      { type: 'thinking', thinking: 'thinking' }, { type: 'text', text: 'fake answer: ' + text.slice(0, 40) }
    ] } })
    emit({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } })
    return
  }
  // perm behavior: one Bash tool use gated on the permission MCP.
  const toolUseId = 'toolu_fake_1'
  const input = { command: 'echo hello-from-fake' }
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input }] } })
  const decision = await invokePermission('Bash', input, toolUseId)
  log({ kind: 'decision', decision })
  if (decision.behavior === 'allow') {
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'hello-from-fake' }] } })
    emit({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 12, output_tokens: 6 } })
  } else {
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'denied: ' + (decision.message || ''), is_error: true }] } })
    emit({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 12, output_tokens: 6 } })
  }
})
