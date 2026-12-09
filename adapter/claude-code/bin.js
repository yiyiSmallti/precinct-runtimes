#!/usr/bin/env node
// @precinct/claude-code adapter: drives `claude -p` with stream-json input
// and output, mapping its events onto the Alcove runtime protocol and its
// permission prompts onto alcove-bridge approval.ask through the shipped
// `alcove` MCP stdio server (alcove-mcp.js).
//
// --native (claude-code-native): the user's own login, home and config —
// no CLAUDE_CONFIG_DIR, no ANTHROPIC_*, no SOUL/personal context, no model
// flag. Only the permission plumbing applies, and ALCOVE_READ_ONLY still
// denies.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { connectBridge } from '../common/bridge.js'
import {
  buildAlcoveInstructions,
  collectManagedCliSkills,
  createPersonalProfileReader,
  discoverPersonalSkills,
  discoverPluginSkills,
  loadSoulOnce,
  withSkillInvocations
} from '../common/context.js'
import { mcpServerEnv, readMcpConfig } from '../common/mcp.js'
import { connectOriel } from '../common/oriel.js'
import { createSdkServer } from '../common/sdk-server.js'
import { resolveLaunch } from '../common/shim.js'
import { startMessagesProxy } from './messages-proxy.js'

const NATIVE = process.argv.includes('--native')
const READ_ONLY = Boolean(process.env.ALCOVE_READ_ONLY)
// The task's tier (ADR 0018). Claude Code's default mode already asks for
// every edit and command through the permission tool, which is both ask and
// the workspace tier here; full bypasses it.
const PERMISSION = READ_ONLY ? 'read-only' : (process.env.ALCOVE_PERMISSION || 'workspace')
const hostMcpServers = readMcpConfig()
const pluginMcpServers = NATIVE || READ_ONLY
  ? []
  : Object.entries(hostMcpServers).filter(([name]) => name.toLowerCase() !== 'alcove')
const claudeBin = process.env.PRECINCT_RUNTIME_BIN
const stateRoot = process.env.PRECINCT_RUNTIME_STATE || path.join(os.tmpdir(), 'alcove-claude-state')
const dataDir = process.env.PRECINCT_RUNTIME_DATA_DIR || stateRoot

if (!claudeBin || !existsSync(claudeBin)) {
  process.stderr.write(`@precinct/claude-code: PRECINCT_RUNTIME_BIN missing or not found (${claudeBin})\n`)
  process.exit(1)
}

mkdirSync(stateRoot, { recursive: true, mode: 0o700 })
const sessionMapPath = path.join(stateRoot, 'session-map.json')

function loadSessionMap () {
  try {
    return JSON.parse(readFileSync(sessionMapPath, 'utf8'))
  } catch {
    return {}
  }
}

function saveSessionMap (map) {
  const tmp = `${sessionMapPath}.tmp`
  writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, sessionMapPath)
}

const soul = loadSoulOnce()
const readPersonalProfile = createPersonalProfileReader()
const sessionMap = loadSessionMap() // alcoveSessionId -> claudeSessionId
const sessions = new Map()

let defaultCwd = process.cwd()
let defaultProvider = 'anthropic'
let defaultModel = ''
let defaultEffort = ''
let proxyPromise

// ---------------------------------------------------------------------------
// Permission backchannel: the adapter hosts a unix/loopback socket; the
// alcove MCP script (spawned by claude via --mcp-config) connects with the
// process-scoped token. Deny is the default everywhere.
// ---------------------------------------------------------------------------
// Each opaque capability identifies one Claude process, including across cwd changes.
const permissionOwners = new Map()
const pendingPermSockets = new Set()

function alcoveToolName (toolName) {
  switch (toolName) {
    case 'Bash': return 'bash'
    case 'Edit': return 'edit'
    case 'Write': return 'write'
    case 'NotebookEdit': return 'edit'
    default: return String(toolName || 'tool').toLowerCase()
  }
}

function describePermission (toolName, input) {
  const t = alcoveToolName(toolName)
  if (t === 'bash') {
    const cmd = String(input?.command || '').slice(0, 220)
    return {
      reason: `Run command: ${cmd}`,
      displayReason: { zh: `允许执行命令？\n${cmd}`, en: `Allow command execution?\n${cmd}` }
    }
  }
  const file = String(input?.file_path || input?.notebook_path || '')
  return {
    reason: `${toolName} ${file}`.trim(),
    displayReason: { zh: `允许 ${toolName}？\n${file}`, en: `Allow ${toolName}?\n${file}` }
  }
}

async function startPermissionServer () {
  const server = net.createServer((socket) => {
    pendingPermSockets.add(socket)
    let buf = ''
    let done = false
    socket.setEncoding('utf8')
    const finish = (obj) => {
      if (done) return
      done = true
      try { socket.write(JSON.stringify(obj) + '\n') } catch {}
      try { socket.end() } catch {}
    }
    let received = false
    socket.on('data', async (chunk) => {
      if (received) return
      buf += chunk
      const idx = buf.indexOf('\n')
      if (idx < 0) return
      received = true
      const line = buf.slice(0, idx)
      let msg
      try { msg = JSON.parse(line) } catch {
        finish({ id: 0, decision: { behavior: 'deny', message: 'bad permission request' } })
        return
      }
      const owner = permissionOwners.get(msg?.token)
      const s = owner?.session
      if (!s?.running || s.proc !== owner.proc || !s.approvalAbort || s.approvalAbort.signal.aborted || s.sawResult) {
        finish({ id: msg?.id ?? 0, decision: { behavior: 'deny', message: 'inactive permission channel' } })
        return
      }
      const input = msg.input && typeof msg.input === 'object' ? msg.input : {}
      if (READ_ONLY) {
        finish({ id: msg.id ?? 0, decision: { behavior: 'deny', message: '工作区处于只读期间，这项操作被禁用' } })
        return
      }
      const signal = s.approvalAbort.signal
      const { reason, displayReason } = describePermission(msg.tool_name, input)
      let outcome
      try {
        outcome = await bridge.askApproval({
          sessionId: s.id,
          toolName: alcoveToolName(msg.tool_name),
          callId: String(msg.tool_use_id || ''),
          reason,
          displayReason
        }, signal)
      } catch {
        outcome = 'rejected'
      }
      if (outcome === 'allowed-once' && !signal.aborted && s.proc === owner.proc && s.approvalAbort?.signal === signal && !s.sawResult) {
        finish({ id: msg.id ?? 0, decision: { behavior: 'allow', updatedInput: input } })
      } else {
        finish({ id: msg.id ?? 0, decision: { behavior: 'deny', message: outcome === 'cancelled' ? 'cancelled in Alcove' : 'rejected in Alcove' } })
      }
    })
    const drop = () => pendingPermSockets.delete(socket)
    socket.on('close', drop)
    socket.on('error', drop)
  })

  // unix socket paths cap at ~104 bytes on macOS: a deep state dir (long
  // data-dir or user name) overflows, so fall back to loopback TCP there —
  // the process-scoped token authenticates either way.
  const sockPath = path.join(stateRoot, `perm-${process.pid}.sock`)
  if (os.platform() === 'win32' || sockPath.length >= 100) {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    return { endpoint: `127.0.0.1:${server.address().port}`, server }
  }
  try { await import('node:fs').then((fs) => fs.rmSync(sockPath, { force: true })) } catch {}
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(sockPath, resolve)
  })
  return { endpoint: sockPath, server }
}

const bridge = await connectBridge({
  onCancelSession: async (sessionId) => {
    const s = sessions.get(sessionId)
    if (!s || !s.running) return false
    s.queue.length = 0
    s.aborted = true
    s.approvalAbort?.abort()
    // claude has no documented stream-json cancel input; killing the
    // process ends the turn, and the session resumes by id later.
    try { s.proc?.kill('SIGTERM') } catch {}
    return true
  }
})
const oriel = await connectOriel()
void oriel

const permServer = await startPermissionServer()

function removeMcpConfig (configPath) {
  rmSync(`${configPath}.plugins.json`, { force: true })
  rmSync(configPath, { force: true })
}

function writeMcpConfig (token) {
  const configPath = path.join(stateRoot, `alcove-mcp-${randomUUID()}.json`)
  const pluginsPath = `${configPath}.plugins.json`
  const mcpServers = {
    alcove: {
      command: process.execPath,
      args: [fileURLToPath(new URL('./alcove-mcp.js', import.meta.url)), permServer.endpoint],
      env: { ALCOVE_PERMISSION_TOKEN: token }
    }
  }
  const privateFile = { flag: 'wx', mode: 0o600 }
  try {
    if (pluginMcpServers.length) {
      const launcher = fileURLToPath(new URL('./plugin-mcp-launch.js', import.meta.url))
      // Claude builds its own child environment and expands variables in MCP
      // entries. Keep the plugin's exact argv, cwd and filtered env in a private file.
      const launches = Object.fromEntries(pluginMcpServers.map(([name, { command, args, cwd, env }]) => [
        name, { command, args, cwd, env: mcpServerEnv(env) }
      ]))
      writeFileSync(pluginsPath, JSON.stringify(launches), privateFile)
      for (const [name] of pluginMcpServers) {
        Object.defineProperty(mcpServers, name, {
          enumerable: true,
          value: { command: process.execPath, args: [launcher, pluginsPath, name] }
        })
      }
    }
    writeFileSync(configPath, JSON.stringify({ mcpServers }), privateFile)
  } catch (err) {
    removeMcpConfig(configPath)
    throw err
  }
  return configPath
}

// cwd lets a project's .agents/skills override a plugin skill of the same name, as `/name` does.
function buildDeveloperInstructions (cwd) {
  return buildAlcoveInstructions({
    soul,
    personalProfile: readPersonalProfile(),
    cliSkills: collectManagedCliSkills(),
    personalSkills: discoverPersonalSkills(),
    pluginSkills: discoverPluginSkills(cwd),
    hasOriel: Boolean(oriel)
  })
}

async function prepareManagedEnv () {
  const env = { ...process.env }
  for (const k of Object.keys(env)) {
    if (k !== 'ANTHROPIC_API_KEY' && (k.endsWith('_API_KEY') || k.startsWith('ALCOVE_CUSTOM_'))) {
      delete env[k]
    }
  }
  env.CLAUDE_CONFIG_DIR = path.join(dataDir, 'runtimes', 'claude-code')
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 })

  if (defaultProvider === 'anthropic') {
    // The host injects the Anthropic credential as ANTHROPIC_API_KEY.
    if (!env.ANTHROPIC_API_KEY) {
      process.stderr.write('@precinct/claude-code: anthropic route without ANTHROPIC_API_KEY\n')
    }
    return env
  }
  // The loopback proxy owns custom credentials and resolves them per request.
  proxyPromise ??= startMessagesProxy({
    getRoute: () => ({
      providerId: defaultProvider,
      modelId: defaultModel,
      reasoningEffort: defaultEffort
    })
  }).catch((err) => {
    proxyPromise = undefined
    throw err
  })
  const proxy = await proxyPromise
  env.ANTHROPIC_BASE_URL = proxy.baseUrl
  env.ANTHROPIC_API_KEY = proxy.token
  delete env.ANTHROPIC_AUTH_TOKEN
  return env
}

// ALCOVE_PLUGIN_READ_DIRS: absolute package directories Alcove lets this
// session read (os path-list separated).
function pluginReadDirs () {
  return (process.env.ALCOVE_PLUGIN_READ_DIRS || '').split(path.delimiter).filter((d) => d && path.isAbsolute(d))
}

function sessionArgs (s, mcpConfigPath) {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-prompt-tool', 'mcp__alcove__approve',
    '--mcp-config', mcpConfigPath
  ]
  if (!NATIVE) {
    args.push('--strict-mcp-config', '--setting-sources', '')
    if (defaultModel) args.push('--model', defaultModel)
    const instructions = buildDeveloperInstructions(s.cwd)
    if (instructions && instructions.trim()) {
      args.push('--append-system-prompt', instructions)
    }
  }
  // Plugin packages whose skills a `/name` loads (pstack for a coding task, ADR 0011 决定 7): readable without a prompt
  // each time a skill points at a file of its own, never writable.
  const readDirs = pluginReadDirs()
  for (const dir of readDirs) args.push('--add-dir', dir)
  const denied = READ_ONLY ? ['Edit', 'Write', 'NotebookEdit', 'Bash'] : []
  for (const dir of readDirs) denied.push(`Edit(/${dir}/**)`, `Write(/${dir}/**)`, `NotebookEdit(/${dir}/**)`)
  if (denied.length) args.push('--disallowedTools', ...denied)
  // The tool rules do not reach shell commands: with Claude's Bash sandbox on, `--add-dir` makes the package writable to
  // them. Deny it at the sandbox's filesystem level too (merged into the user's own sandbox settings, which it does not
  // turn on or off).
  if (readDirs.length) args.push('--settings', JSON.stringify({ sandbox: { filesystem: { denyWrite: readDirs } } }))
  if (PERMISSION === 'full') args.push('--permission-mode', 'bypassPermissions')
  // Confirm every step whatever mode the user saved (acceptEdits, bypass): every edit and command asks through the
  // permission tool. Allow rules a native user saved still apply; managed sessions load no user settings.
  else if (PERMISSION === 'ask') args.push('--permission-mode', 'default')
  // Claude's subagents inherit the CLI's MCP servers and cannot be filtered
  // per server; they keep plugin tools rather than losing subagents and
  // skills altogether (Charter protocols, 插件 MCP 与宿主调用).
  if (s.claudeSessionId) {
    args.push('--resume', s.claudeSessionId)
  }
  return args
}

async function spawnClaude (s) {
  let env
  if (NATIVE) {
    // Native: the user's own login and home — nothing managed, nothing
    // stripped, no ANTHROPIC/CLAUDE_CONFIG_DIR from us.
    env = { ...process.env }
    delete env.CLAUDE_CONFIG_DIR
  } else {
    env = await prepareManagedEnv()
  }
  // A turn ends at its result: a subagent or shell command left running in the background would finish in a turn of
  // its own that no prompt waits for, and the host would never hear its outcome. Both modes keep them in the foreground.
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1'
  const token = randomBytes(24).toString('hex')
  const configPath = writeMcpConfig(token)
  let proc
  try {
    const launch = resolveLaunch(claudeBin)
    proc = spawn(launch.command, [...launch.args, ...sessionArgs(s, configPath)], {
      cwd: s.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env
    })
    await once(proc, 'spawn')
  } catch (err) {
    removeMcpConfig(configPath)
    throw err
  }
  permissionOwners.set(token, { session: s, proc, configPath })
  s.proc = proc
  proc.stderr.setEncoding('utf8')
  proc.stderr.on('data', (d) => {
    process.stderr.write(`[claude:${s.id.slice(0, 12)}] ${d}`)
  })
  let buf = ''
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    if (s.proc !== proc) return
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '')
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      handleStreamEvent(s, msg)
    }
  })
  proc.on('close', (code) => {
    permissionOwners.delete(token)
    removeMcpConfig(configPath)
    if (s.proc !== proc) return
    // Only a turn written to this process ends with it. A prompt held
    // behind a hand-over (s.running, no turnFinish yet) ends in drainQueue,
    // once, when cancelled.
    const wasRunning = s.running && s.turnFinish !== null
    s.proc = null
    if (wasRunning) {
      const reason = s.aborted
        ? { kind: 'aborted', by: 'user' }
        : code === 0 || s.sawResult
          ? { kind: 'completed' }
          : { kind: 'error', message: `claude exited (${code})` }
      if (!s.sawResult) {
        emitDurable(s, 'turn/end', { reason })
      }
      finishTurn(s)
    }
  })
  return proc
}

function finishTurn (s) {
  const finish = s.turnFinish
  s.turnFinish = null
  finish?.()
}

// releaseProc ends a session's idle claude process and waits until it is
// gone, so no two processes hold the claude session at once.
async function releaseProc (s) {
  while (s.releasing) await s.releasing
  const proc = s.proc
  if (!proc) return
  s.proc = null
  if (proc.exitCode !== null || proc.signalCode !== null) return
  s.releasing = (async () => {
    const gone = once(proc, 'close').catch(() => {})
    try { proc.kill('SIGTERM') } catch {}
    const timer = setTimeout(() => { try { proc.kill('SIGKILL') } catch {} }, 3000)
    await gone
    clearTimeout(timer)
  })()
  try {
    await s.releasing
  } finally {
    s.releasing = null
  }
}

// adoptClaudeSession hands Alcove session sid the claude session agent (ADR
// 0011/0014). A claude session runs in at most one process: another Alcove
// session holding it is refused while at work, and when idle loses it — its
// process ends and its mapping goes — before sid may resume it.
//
// The sessions involved are held from the moment the request arrives: a
// prompt sent right behind it waits for the hand-over instead of overtaking
// it, and is not counted as work (see busy). Hand-overs then run one at a
// time, each judging ownership only after the previous one's processes are
// gone, so an owner still waiting on a release never looks idle.
let adoptions = Promise.resolve()
function adoptClaudeSession (sid, agent) {
  const s = getOrCreateSession(sid)
  if (s.claudeSessionId !== agent && busy(s)) {
    throw Object.assign(new Error(`session busy: ${sid}`), { code: -32002 })
  }
  const held = [s]
  for (const osid of claudeOwners(sid, agent)) {
    const o = sessions.get(osid)
    if (!o) continue
    if (busy(o)) throw Object.assign(new Error(`claude session busy in session ${osid}`), { code: -32002 })
    held.push(o)
  }
  let done
  const barrier = new Promise((resolve) => { done = resolve })
  for (const x of held) x.adopting.add(barrier)
  const hold = (o) => {
    if (held.includes(o)) return
    o.adopting.add(barrier)
    held.push(o)
  }
  const turn = adoptions.then(() => moveClaudeSession(s, agent, hold))
  adoptions = turn.catch(() => {})
  const lift = () => {
    for (const x of held) x.adopting.delete(barrier)
    done()
  }
  turn.then(lift, lift)
  return turn
}

// busy: at work, or with prompts that came before any hand-over now holding
// the session (those held by one wait for it and do not count).
function busy (x) {
  return (x.running || x.queue.length > 0) && !x.held
}

function claudeOwners (sid, agent) {
  const owners = new Set()
  for (const [osid, cid] of Object.entries(sessionMap)) {
    if (osid !== sid && cid === agent) owners.add(osid)
  }
  for (const o of sessions.values()) {
    if (o.id !== sid && o.claudeSessionId === agent) owners.add(o.id)
  }
  return owners
}

async function moveClaudeSession (s, agent, hold) {
  const sid = s.id
  const owners = claudeOwners(sid, agent)
  for (const osid of owners) {
    const o = sessions.get(osid)
    if (o && busy(o)) {
      throw Object.assign(new Error(`claude session busy in session ${osid}`), { code: -32002 })
    }
  }
  const switching = s.claudeSessionId !== agent
  if (switching && busy(s)) {
    throw Object.assign(new Error(`session busy: ${sid}`), { code: -32002 })
  }
  if (!switching && owners.size === 0) return
  // An earlier hand-over may have moved the claude session meanwhile: its
  // owner now is held too until this one is done.
  for (const osid of owners) {
    const o = sessions.get(osid)
    if (o) hold(o)
  }
  // Ids change before any wait: a held prompt spawns with the new one, and
  // the former owner's next prompt starts a claude session of its own.
  const ending = []
  for (const osid of owners) {
    delete sessionMap[osid]
    const o = sessions.get(osid)
    if (o) {
      o.claudeSessionId = null
      ending.push(o)
    }
  }
  if (switching) {
    s.claudeSessionId = agent
    s.titled = true
    ending.push(s)
  }
  sessionMap[sid] = agent
  saveSessionMap(sessionMap)
  await Promise.all(ending.map(releaseProc))
}

function getOrCreateSession (sid) {
  let s = sessions.get(sid)
  if (!s) {
    s = {
      id: sid,
      cwd: defaultCwd,
      claudeSessionId: sessionMap[sid] || null,
      seq: 0,
      turn: 0,
      step: 0,
      chunkSeq: 0,
      titled: Boolean(sessionMap[sid]),
      running: false,
      aborted: false,
      sawResult: false,
      turnError: null,
      approvalAbort: null,
      turnFinish: null,
      proc: null,
      releasing: null,
      adopting: new Set(),
      held: false,
      queue: [],
      waiters: []
    }
    sessions.set(sid, s)
  }
  return s
}

function emitDurable (s, type, data) {
  const seq = ++s.seq
  sdk.notify('session.event', {
    sessionId: s.id,
    event: { type, seq, time: new Date().toISOString(), data }
  })
}

function setStatus (s, status) {
  s.running = status === 'running'
  sdk.emitStatus(s.id, status)
  if (!s.running && s.queue.length === 0) {
    const ws = s.waiters.splice(0)
    for (const w of ws) w()
  }
}

function usageFrom (usage) {
  if (!usage) return undefined
  return {
    inputTokens: Math.max(0, (usage.input_tokens || 0)),
    outputTokens: usage.output_tokens || 0,
    cacheReadTokens: usage.cache_read_input_tokens || 0,
    cacheWriteTokens: usage.cache_creation_input_tokens || 0
  }
}

function handleStreamEvent (s, msg) {
  switch (msg.type) {
    case 'system': {
      if (msg.subtype === 'init' && msg.session_id) {
        if (s.claudeSessionId !== msg.session_id) {
          s.claudeSessionId = msg.session_id
          sessionMap[s.id] = msg.session_id
          saveSessionMap(sessionMap)
        }
      }
      break
    }
    case 'assistant': {
      const content = msg.message?.content
      if (!Array.isArray(content)) break
      let usage = usageFrom(msg.message.usage)
      for (const block of content) {
        if (!block) continue
        if (block.type === 'text' && typeof block.text === 'string') {
          s.step++
          s.chunkSeq = 0
          emitDurable(s, 'assistant/message', {
            turn: s.turn,
            step: s.step,
            message: { role: 'assistant', content: [{ type: 'text', text: block.text }] },
            usage
          })
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          s.step++
          s.chunkSeq = 0
          emitDurable(s, 'assistant/message', {
            turn: s.turn,
            step: s.step,
            message: { role: 'assistant', content: [{ type: 'reasoning', text: block.thinking }] },
            usage
          })
        } else if (block.type === 'tool_use') {
          s.step++
          s.chunkSeq = 0
          const name = alcoveToolName(block.name)
          const callId = String(block.id || randomUUID())
          const args = JSON.stringify(block.input && typeof block.input === 'object' ? block.input : {})
          emitDurable(s, 'assistant/message', {
            turn: s.turn,
            step: s.step,
            message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name, arguments: args }] },
            usage
          })
          emitDurable(s, 'tool/call', { callId, name, arguments: args })
        } else {
          continue
        }
        // All content blocks belong to the same metered message.
        usage = undefined
      }
      break
    }
    case 'user': {
      const content = msg.message?.content
      if (!Array.isArray(content)) break
      for (const block of content) {
        if (!block || block.type !== 'tool_result') continue
        const callId = String(block.tool_use_id || '')
        const meta = Array.isArray(msg.tool_result_meta)
          ? msg.tool_result_meta.find((m) => m?.id === block.tool_use_id)
          : undefined
        void meta
        let text = ''
        if (typeof block.content === 'string') text = block.content
        else if (Array.isArray(block.content)) {
          text = block.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).filter(Boolean).join('\n')
        }
        if (!text && msg.tool_use_result) {
          const r = msg.tool_use_result
          text = r.stdout ?? r.content ?? ''
        }
        emitDurable(s, 'tool/result', {
          message: {
            role: 'tool',
            toolCallId: callId,
            toolName: '',
            isError: Boolean(block.is_error),
            content: [{ type: 'text', text: String(text) }]
          }
        })
      }
      break
    }
    case 'result': {
      s.sawResult = true
      if (msg.subtype === 'success' || msg.stop_reason || !msg.is_error) {
        emitDurable(s, 'turn/end', { reason: { kind: 'completed' } })
      } else {
        emitDurable(s, 'turn/end', { reason: { kind: 'error', message: String(msg.result || msg.subtype || 'claude turn failed') } })
      }
      finishTurn(s)
      break
    }
    default:
      break
  }
}

async function drainQueue (s) {
  if (s.running) return
  while (s.queue.length > 0) {
    const item = s.queue.shift()
    setStatus(s, 'running')
    s.turn++
    s.step = 0
    s.chunkSeq = 0
    s.aborted = false
    s.sawResult = false
    s.turnError = null
    s.approvalAbort = new AbortController()
    try {
      emitDurable(s, 'user/message', {
        id: item.messageId,
        role: 'user',
        content: [{ type: 'text', text: item.text }],
        source: { kind: 'user' }
      })
      if (!s.titled && item.text.trim()) {
        s.titled = true
        emitDurable(s, 'session/title', { title: item.text.trim().split('\n')[0].slice(0, 60) })
      }
      // A release or hand-over under way ends its processes first: never
      // two at once on one claude session.
      while (s.releasing || s.adopting.size > 0) {
        if (s.adopting.size === 0) {
          await s.releasing
          continue
        }
        s.held = true
        try {
          await Promise.all(s.adopting)
        } finally {
          s.held = false
        }
      }
      if (s.aborted) throw Object.assign(new Error('cancelled'), { aborted: true })
      if (!s.proc) {
        await spawnClaude(s)
      }
      const donePromise = new Promise((resolve) => { s.turnFinish = resolve })
      s.proc.stdin.write(JSON.stringify({
        type: 'user',
        message: { role: 'user', content: withSkillInvocations(item.text, s.cwd) }
      }) + '\n')
      await donePromise
    } catch (err) {
      emitDurable(s, 'turn/end', {
        reason: err?.aborted ? { kind: 'aborted', by: 'user' } : { kind: 'error', message: String(err?.message ?? err) }
      })
    } finally {
      s.approvalAbort.abort()
      s.approvalAbort = null
      s.turnFinish = null
      if (s.queue.length === 0) {
        setStatus(s, 'idle')
      } else {
        s.running = false
      }
    }
  }
}

async function cleanupAll () {
  for (const s of sessions.values()) {
    try { s.proc?.kill('SIGTERM') } catch {}
  }
  for (const { configPath } of permissionOwners.values()) removeMcpConfig(configPath)
  permissionOwners.clear()
  for (const sock of pendingPermSockets) {
    try { sock.destroy() } catch {}
  }
  try { permServer.server.close() } catch {}
  try { (await proxyPromise)?.close() } catch {}
}

const sdk = createSdkServer({
  async onRequest (method, params) {
    switch (method) {
      case 'initialize': {
        if (typeof params.cwd === 'string' && params.cwd) defaultCwd = params.cwd
        if (!NATIVE) {
          if (typeof params.provider === 'string' && params.provider) defaultProvider = params.provider
          if (typeof params.model === 'string' && params.model) defaultModel = params.model
          defaultEffort = typeof params.reasoningEffort === 'string' ? params.reasoningEffort : ''
        }
        return {
          serverInfo: { name: '@precinct/claude-code', version: '0.1.0' },
          capabilities: {}
        }
      }
      case 'session/resume': {
        // agentSessionId (optional) hands this session a claude session
        // the user ran elsewhere — a terminal session turned into a task
        // (ADR 0014 决定 6) — and the answer tells which claude session it
        // runs, so the host can open it in a terminal (ADR 0011).
        const sid = String(params.sessionId || '')
        const agent = typeof params.agentSessionId === 'string' ? params.agentSessionId : ''
        if (sid && agent) {
          await adoptClaudeSession(sid, agent)
          return { sessionId: sid, agentSessionId: agent }
        }
        if (!sid || !sessionMap[sid]) {
          throw Object.assign(new Error(`session not found: ${sid}`), { code: -32004 })
        }
        const s = getOrCreateSession(sid)
        return { sessionId: sid, agentSessionId: s.claudeSessionId || sessionMap[sid] }
      }
      case 'session/release': {
        // Lets go of the claude session (its process ends) so the user can
        // resume it in a terminal; the next prompt resumes it again.
        const sid = String(params.sessionId || '')
        const s = sessions.get(sid)
        if (s) {
          // A hand-over under way may still be ending the former owner's
          // process: released means no process holds the claude session.
          while (s.adopting.size > 0) await Promise.all(s.adopting)
          if (s.running || s.queue.length > 0) {
            throw Object.assign(new Error(`session busy: ${sid}`), { code: -32002 })
          }
          await releaseProc(s)
        }
        return {}
      }
      case 'session/working-directory/set': {
        const sid = String(params.sessionId || '')
        const s = getOrCreateSession(sid)
        s.cwd = String(params.path || defaultCwd)
        // claude's cwd is fixed at spawn; drop the process so the next
        // prompt respawns in the new directory (resume keeps the context).
        if (s.proc && !s.running) {
          try { s.proc.kill('SIGTERM') } catch {}
          s.proc = null
        }
        return { cwd: s.cwd }
      }
      case 'session/prompt': {
        const sid = String(params.sessionId || '')
        if (!sid) throw new Error('sessionId required')
        const s = getOrCreateSession(sid)
        const text = (params.contentBlocks || [])
          .filter((b) => b?.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('\n')
        const messageId = randomUUID()
        s.queue.push({ messageId, text })
        drainQueue(s)
        return { messageId }
      }
      case 'session/wait': {
        const sid = String(params.sessionId || '')
        const s = sessions.get(sid)
        if (s && (s.running || s.queue.length > 0)) {
          await new Promise((resolve) => s.waiters.push(resolve))
        }
        return {}
      }
      case 'shutdown': {
        await cleanupAll()
        return {}
      }
      default:
        throw Object.assign(new Error(`unsupported method: ${method}`), { code: -32601 })
    }
  },
  async onShutdown () {
    await cleanupAll()
  }
})
void sdk

process.on('SIGTERM', () => { cleanupAll().finally(() => process.exit(0)) })
process.on('SIGINT', () => { cleanupAll().finally(() => process.exit(0)) })
