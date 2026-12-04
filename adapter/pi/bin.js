#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectBridge } from '../common/bridge.js'
import {
  buildAlcoveInstructions,
  collectManagedCliSkills,
  createPersonalProfileReader,
  discoverPersonalSkills,
  loadSoulOnce,
  pluginSkillDirs,
  withSkillInvocations
} from '../common/context.js'
import { McpClient, readMcpConfig, createMcpSampler } from '../common/mcp.js'
import { BROWSER_TOOL_DEFS, connectOriel } from '../common/oriel.js'
import { createSdkServer } from '../common/sdk-server.js'
import { resolveLaunch } from '../common/shim.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const extensionPath = path.join(__dirname, 'extension.mjs')
const piBin = process.env.PRECINCT_RUNTIME_BIN
const stateRoot = process.env.PRECINCT_RUNTIME_STATE || path.join(os.tmpdir(), 'alcove-pi-state')

if (!piBin || !existsSync(piBin)) {
  process.stderr.write(`@precinct/pi: PRECINCT_RUNTIME_BIN missing or not found (${piBin})\n`)
  process.exit(1)
}

const agentDir = path.join(stateRoot, 'agent')
const sessionsDir = path.join(stateRoot, 'sessions')
const xdgDir = path.join(stateRoot, 'xdg')
mkdirSync(agentDir, { recursive: true, mode: 0o700 })
mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
mkdirSync(xdgDir, { recursive: true, mode: 0o700 })

let compactionCfg = { auto: true, thresholdRatio: 0.8 }
try { compactionCfg = { ...compactionCfg, ...JSON.parse(process.env.ALCOVE_COMPACTION || '{}') } } catch {}
writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({
  quietStartup: true,
  enableSkillCommands: true,
  compaction: { enabled: Boolean(compactionCfg.auto) }
}, null, 2) + '\n', { mode: 0o600 })

const mcpConfig = readMcpConfig()
const soul = loadSoulOnce()
const readPersonalProfile = createPersonalProfileReader()
const sessions = new Map() // sessionId -> PiSession

let defaultCwd = process.cwd()
let defaultProvider = 'deepseek-official'
let defaultModel = 'deepseek-v4-flash'
let defaultEffort = ''

const bridge = await connectBridge({
  onCancelSession: async (sessionId) => {
    const s = sessions.get(sessionId)
    if (!s) return false
    return s.cancel()
  }
})
const oriel = await connectOriel()

// Local IPC server for extension.mjs inside each pi child process.
const ipcToken = randomBytes(16).toString('hex')
const ipcPath = process.platform === 'win32'
  ? `\\\\.\\pipe\\alcove-pi-${randomBytes(8).toString('hex')}`
  : path.join(os.tmpdir(), `alcove-pi-${randomBytes(6).toString('hex')}.sock`)

let activeSessionForIpc = null

const ipcServer = net.createServer((socket) => {
  let authed = false
  let socketSession = null
  let buf = ''
  const controllers = new Map()
  socket.setEncoding('utf8')
  socket.on('close', () => { for (const ac of controllers.values()) ac.abort() })
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      if (!line) continue
      let m
      try { m = JSON.parse(line) } catch { continue }
      if (m.method === 'cancel' && m.params?.targetId !== undefined) {
        controllers.get(m.params.targetId)?.abort()
        continue
      }
      if (m.id === undefined) continue
      const id = m.id
      const reply = (result) => { try { socket.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n') } catch {} }
      const fail = (err) => { try { socket.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: String(err?.message ?? err) } }) + '\n') } catch {} }
      if (m.method === 'hello') {
        if (m.params?.token === ipcToken) {
          authed = true
          socketSession = sessions.get(m.params.sessionId) || null
          reply({ ok: true })
        } else {
          fail(new Error('invalid ipc token'))
          socket.destroy()
        }
        continue
      }
      if (!authed) {
        fail(new Error('unauthenticated'))
        socket.destroy()
        continue
      }
      const ac = new AbortController()
      controllers.set(id, ac)
      Promise.resolve().then(async () => {
        const sid = socketSession?.id || activeSessionForIpc || ''
        if (m.method === 'context.get') {
          const instructions = buildAlcoveInstructions({
            soul,
            personalProfile: readPersonalProfile(),
            cliSkills: collectManagedCliSkills(),
            personalSkills: discoverPersonalSkills(),
            hasOriel: Boolean(oriel)
          })
          return { instructions }
        }
        if (m.method === 'approval.ask') {
          const outcome = await bridge.askApproval({
            sessionId: sid,
            toolName: m.params.toolName,
            callId: m.params.callId,
            reason: m.params.reason,
            displayReason: m.params.displayReason
          }, ac.signal)
          return { outcome }
        }
        if (m.method === 'questions.ask') {
          const answers = await bridge.askQuestions({
            sessionId: sid,
            callId: m.params.callId,
            questions: m.params.questions
          }, ac.signal)
          return { answers }
        }
        if (m.method === 'mcp.list') {
          if (!socketSession) throw new Error('MCP session unavailable')
          return socketSession.mcp.list()
        }
        if (m.method === 'mcp.call') {
          if (!socketSession?.running) throw new Error('MCP requires an active session')
          return socketSession.mcp.call(m.params.toolName, m.params.args || {},
            AbortSignal.any([ac.signal, socketSession.mcpAbort.signal]))
        }
        if (m.method === 'oriel.call') {
          if (!oriel) throw new Error('Browser unavailable')
          const text = await oriel.invokeTool(m.params.toolName, m.params.args)
          return { text }
        }
        throw new Error(`Unknown ipc method: ${m.method}`)
      }).then(reply, fail).finally(() => controllers.delete(id))
    }
  })
})

await new Promise((resolve, reject) => {
  ipcServer.once('error', reject)
  ipcServer.listen(ipcPath, () => resolve())
})

function safeFileId (id) {
  return id.replace(/[^A-Za-z0-9._-]/g, (c) => `_${c.charCodeAt(0).toString(16)}_`).slice(0, 120)
}

function extractResultText (result) {
  if (!result) return ''
  if (typeof result === 'string') return result
  if (Array.isArray(result.content)) {
    return result.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n')
  }
  return JSON.stringify(result)
}

class PiSession {
  constructor (sessionId, cwd, sdk) {
    this.id = sessionId
    this.cwd = cwd
    this.sdk = sdk
    this.sessionFile = path.join(sessionsDir, `${safeFileId(sessionId)}.jsonl`)
    this.seq = 0
    this.turn = 0
    this.step = 0
    this.chunkSeq = 0
    this.titled = false
    this.running = false
    this.waiters = []
    this.proc = null
    this.reqId = 0
    this.pendingRpc = new Map()
    this.lastUsage = null
    this.turnError = null
    this.aborted = false
    this.compactionId = null
    this.provider = defaultProvider
    this.model = defaultModel
    this.mcpAbort = new AbortController()
    this.mcp = new McpClient(mcpConfig, {
      namesFile: path.join(stateRoot, 'mcp-tool-names.json'),
      reservedNames: ['read', 'write', 'edit', 'bash', 'powershell', 'grep', 'find', 'ls', 'ask_user_question', 'tool_search', 'codemode', ...(oriel ? BROWSER_TOOL_DEFS.map(d => d.name) : [])],
      sample: createMcpSampler(() => ({ providerId: this.provider, modelId: this.model }))
    })
  }

  emitDurable (type, data) {
    const seq = ++this.seq
    this.sdk.notify('session.event', {
      sessionId: this.id,
      event: { type, seq, time: new Date().toISOString(), data }
    })
  }

  emitLive (chunk) {
    const seq = this.seq + Math.min(0.9999, (++this.chunkSeq) * 0.0001)
    this.sdk.notify('session.event', {
      sessionId: this.id,
      event: {
        type: 'assistant/live-chunk',
        seq,
        time: new Date().toISOString(),
        data: { turn: this.turn, step: this.step, chunk }
      }
    })
  }

  setStatus (status) {
    this.running = status === 'running'
    this.sdk.emitStatus(this.id, status)
    if (!this.running) {
      const ws = this.waiters.splice(0)
      for (const w of ws) w()
    }
  }

  ensureProcess () {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      return Promise.resolve()
    }
    const args = [
      '--mode', 'rpc',
      '--offline',
      '--no-approve',
      '--no-extensions',
      '--no-mcp',
      '-e', extensionPath,
      '--provider', this.provider,
      '--model', this.model,
      '--session', this.sessionFile
    ]
    if (defaultEffort) {
      args.push('--thinking', defaultEffort)
    }
    if (process.env.ALCOVE_PERSONAL_HOME) {
      const personalSkillsDir = path.join(process.env.ALCOVE_PERSONAL_HOME, 'skills')
      if (existsSync(personalSkillsDir)) {
        args.push('--skill', personalSkillsDir)
      }
    }
    // Pi lists these itself and leaves out disable-model-invocation skills.
    for (const dir of pluginSkillDirs()) {
      if (existsSync(dir)) args.push('--skill', dir)
    }

    const childEnv = {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionsDir,
      XDG_CONFIG_HOME: xdgDir,
      PI_OFFLINE: '1',
      PI_TELEMETRY: '0',
      PI_SKIP_VERSION_CHECK: '1',
      ALCOVE_PI_IPC: ipcPath,
      ALCOVE_PI_IPC_TOKEN: ipcToken,
      ALCOVE_PI_HAS_ORIEL: oriel ? '1' : '0',
      ALCOVE_PI_INIT_PROVIDER: this.provider,
      ALCOVE_PI_INIT_MODEL: this.model,
      ALCOVE_PI_SESSION_ID: this.id
    }

    const launch = resolveLaunch(piBin)
    const proc = spawn(launch.command, [...launch.args, ...args], {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv
    })
    this.proc = proc

    let stdoutBuf = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk
      let idx
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).replace(/\r$/, '')
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (!line) continue
        let rec
        try { rec = JSON.parse(line) } catch { continue }
        this.handlePiRecord(rec)
      }
    })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (d) => {
      process.stderr.write(`[pi:${this.id}] ${d}`)
    })
    proc.on('close', (code) => {
      this.mcpAbort.abort()
      for (const p of this.pendingRpc.values()) {
        p.reject(new Error(`pi exited (${code})`))
      }
      this.pendingRpc.clear()
      if (this.running) {
        this.emitDurable('turn/end', { reason: { kind: 'error', message: `Pi process exited (${code})` } })
        this.setStatus('idle')
      }
    })
    return this.rpc('get_state', {})
  }

  rpc (type, extra = {}) {
    if (!this.proc || !this.proc.stdin.writable) {
      return Promise.reject(new Error('pi process is not running'))
    }
    const id = `r-${++this.reqId}`
    return new Promise((resolve, reject) => {
      this.pendingRpc.set(id, { resolve, reject })
      this.proc.stdin.write(JSON.stringify({ id, type, ...extra }) + '\n')
    })
  }

  handlePiRecord (rec) {
    if (rec.type === 'response' && rec.id) {
      const p = this.pendingRpc.get(rec.id)
      if (!p) return
      this.pendingRpc.delete(rec.id)
      if (rec.success) p.resolve(rec.data)
      else p.reject(new Error(rec.error || `${rec.command} failed`))
      return
    }
    if (rec.type === 'extension_ui_request' && rec.id) {
      // Auto-cancel any unexpected TUI dialog in RPC mode.
      try {
        this.proc?.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: rec.id, cancelled: true }) + '\n')
      } catch {}
      return
    }

    switch (rec.type) {
      case 'turn_start':
        this.step++
        this.chunkSeq = 0
        break
      case 'message_update': {
        if (rec.usage) this.lastUsage = rec.usage
        const ev = rec.assistantMessageEvent
        if (!ev) break
        if (ev.type === 'text_delta' && ev.delta) {
          this.emitLive({ type: 'text-delta', index: ev.contentIndex || 0, text: ev.delta })
        } else if (ev.type === 'thinking_delta' && ev.delta) {
          this.emitLive({ type: 'reasoning-delta', index: ev.contentIndex || 0, text: ev.delta })
        } else if (ev.type === 'toolcall_delta' && ev.delta) {
          this.emitLive({
            type: 'tool-call-delta',
            index: ev.contentIndex || 0,
            id: '',
            name: '',
            argumentsDelta: ev.delta
          })
        }
        break
      }
      case 'message_end': {
        const msg = rec.message
        if (!msg || msg.role !== 'assistant') break
        if (msg.stopReason === 'error' || msg.errorMessage) {
          this.turnError = msg.errorMessage || 'Pi model request failed'
        }
        const u = msg.usage || this.lastUsage || {}
        const usage = {
          inputTokens: u.input || 0,
          outputTokens: u.output || 0,
          cacheReadTokens: u.cacheRead || 0,
          cacheWriteTokens: u.cacheWrite || 0
        }
        const wireBlocks = []
        for (const b of msg.content || []) {
          if (b.type === 'text') {
            wireBlocks.push({ type: 'text', text: b.text || '' })
          } else if (b.type === 'thinking') {
            wireBlocks.push({ type: 'reasoning', text: b.thinking || '' })
          } else if (b.type === 'toolCall') {
            wireBlocks.push({
              type: 'tool-call',
              id: b.id,
              name: b.name,
              arguments: JSON.stringify(b.arguments ?? {})
            })
          }
        }
        if (wireBlocks.length > 0 || !this.turnError) {
          this.emitDurable('assistant/message', {
            turn: this.turn,
            step: this.step || 1,
            message: { role: 'assistant', content: wireBlocks },
            usage
          })
        }
        break
      }
      case 'tool_execution_start': {
        this.emitDurable('tool/call', {
          callId: rec.toolCallId,
          name: rec.toolName,
          arguments: JSON.stringify(rec.args ?? {})
        })
        break
      }
      case 'tool_execution_update': {
        const text = extractResultText(rec.partialResult)
        if (text) {
          bridge.sendLive({ sessionId: this.id, kind: 'tool-output', callId: rec.toolCallId, text: text.slice(-16384) })
        }
        break
      }
      case 'tool_execution_end': {
        const text = extractResultText(rec.result)
        this.emitDurable('tool/result', {
          message: {
            role: 'tool',
            toolCallId: rec.toolCallId,
            toolName: rec.toolName,
            isError: Boolean(rec.isError),
            content: Array.isArray(rec.result?.content) ? rec.result.content.filter(b => b.type === 'text' || b.type === 'image') : [{ type: 'text', text }]
          }
        })
        break
      }
      case 'compaction_start': {
        this.compactionId = randomUUID()
        this.emitDurable('compaction/start', { compactionId: this.compactionId })
        break
      }
      case 'compaction_end': {
        const cid = this.compactionId || randomUUID()
        this.compactionId = null
        if (rec.result?.summary) {
          this.emitDurable('compaction/summary', { compactionId: cid, summary: [{ type: 'text', text: rec.result.summary }] })
        }
        this.emitDurable('compaction/end', { compactionId: cid, error: rec.errorMessage || null })
        break
      }
      case 'agent_settled': {
        if (rec.aborted || this.aborted) {
          this.emitDurable('turn/end', { reason: { kind: 'aborted', by: 'user' } })
        } else if (this.turnError) {
          this.emitDurable('turn/end', { reason: { kind: 'error', message: this.turnError } })
        } else {
          this.emitDurable('turn/end', { reason: { kind: 'completed' } })
        }
        this.setStatus('idle')
        break
      }
    }
  }

  async prompt (blocks) {
    const messageId = randomUUID()
    const text = (blocks || []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
    await this.ensureProcess()
    activeSessionForIpc = this.id

    this.emitDurable('user/message', {
      id: messageId,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' }
    })
    if (!this.titled && text.trim()) {
      this.titled = true
      this.emitDurable('session/title', { title: text.trim().split('\n')[0].slice(0, 60) })
    }

    if (this.running) {
      await this.rpc('follow_up', { message: withSkillInvocations(text, this.cwd) })
      return messageId
    }

    this.turn++
    this.step = 0
    this.turnError = null
    this.aborted = false
    this.mcpAbort = new AbortController()
    this.setStatus('running')
    try {
      const res = await this.rpc('prompt', { message: withSkillInvocations(text, this.cwd) })
      if (res?.disposition === 'handled') {
        this.emitDurable('turn/end', { reason: { kind: 'completed' } })
        this.setStatus('idle')
      }
    } catch (err) {
      this.emitDurable('turn/end', { reason: { kind: 'error', message: String(err?.message ?? err) } })
      this.setStatus('idle')
      throw err
    }
    return messageId
  }

  async cancel () {
    if (!this.running || !this.proc) return false
    this.aborted = true
    this.mcpAbort.abort()
    try { await this.rpc('clear_queue', {}) } catch {}
    try { await this.rpc('abort', {}) } catch {}
    return true
  }

  wait () {
    if (!this.running) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  async close () {
    this.mcpAbort.abort()
    await this.mcp.close()
    this.stopProcess()
  }

  stopProcess () {
    this.mcpAbort.abort()
    if (!this.proc) return
    try { this.proc.stdin.end() } catch {}
    try { this.proc.kill('SIGTERM') } catch {}
    this.proc = null
  }
}

const sdk = createSdkServer({
  async onRequest (method, params) {
    switch (method) {
      case 'initialize': {
        if (typeof params.cwd === 'string' && params.cwd) defaultCwd = params.cwd
        if (typeof params.provider === 'string' && params.provider) defaultProvider = params.provider
        if (typeof params.model === 'string' && params.model) defaultModel = params.model
        defaultEffort = typeof params.reasoningEffort === 'string' ? params.reasoningEffort : ''
        return {
          serverInfo: { name: '@precinct/pi', version: '0.1.0' },
          capabilities: {}
        }
      }
      case 'session/resume': {
        const sid = String(params.sessionId || '')
        if (!sid) throw new Error('sessionId required')
        let s = sessions.get(sid)
        if (!s) {
          const f = path.join(sessionsDir, `${safeFileId(sid)}.jsonl`)
          if (!existsSync(f)) {
            throw Object.assign(new Error(`session not found: ${sid}`), { code: -32004 })
          }
          s = new PiSession(sid, defaultCwd, sdk)
          s.titled = true
          sessions.set(sid, s)
        }
        return { sessionId: sid }
      }
      case 'session/working-directory/set': {
        const sid = String(params.sessionId || '')
        const dir = String(params.path || defaultCwd)
        let s = sessions.get(sid)
        if (!s) {
          s = new PiSession(sid, dir, sdk)
          sessions.set(sid, s)
        } else if (s.cwd !== dir) {
          s.stopProcess()
          s.cwd = dir
        }
        return { cwd: s.cwd }
      }
      case 'session/prompt': {
        const sid = String(params.sessionId || '')
        if (!sid) throw new Error('sessionId required')
        let s = sessions.get(sid)
        if (!s) {
          s = new PiSession(sid, defaultCwd, sdk)
          sessions.set(sid, s)
        }
        const messageId = await s.prompt(params.contentBlocks || [])
        return { messageId }
      }
      case 'session/wait': {
        const sid = String(params.sessionId || '')
        const s = sessions.get(sid)
        if (s) await s.wait()
        return {}
      }
      case 'shutdown': {
        await cleanupAll()
        setImmediate(() => process.exit(0))
        return {}
      }
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 })
    }
  },
  onShutdown: cleanupAll
})

async function cleanupAll () {
  await Promise.all([...sessions.values()].map(s => s.close()))
  sessions.clear()
  try { ipcServer.close() } catch {}
  if (process.platform !== 'win32') {
    try { rmSync(ipcPath, { force: true }) } catch {}
  }
  bridge.close()
  oriel?.close()
}

process.on('SIGTERM', () => { cleanupAll().finally(() => process.exit(0)) })
process.on('SIGINT', () => { cleanupAll().finally(() => process.exit(0)) })
