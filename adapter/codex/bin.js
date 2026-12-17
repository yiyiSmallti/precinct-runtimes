#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { connectBridge } from '../common/bridge.js'
import {
  ASK_USER_QUESTION_SCHEMA,
  buildAlcoveInstructions,
  collectManagedCliSkills,
  createPersonalProfileReader,
  discoverPersonalSkills,
  discoverPluginSkills,
  loadSoulOnce,
  withSkillInvocations
} from '../common/context.js'
import { BROWSER_TOOL_DEFS, connectOriel } from '../common/oriel.js'
import { createSdkServer } from '../common/sdk-server.js'
import { resolveLaunch } from '../common/shim.js'
import { McpClient, readMcpConfig, createMcpSampler } from '../common/mcp.js'
import { codexTransport } from './chat-completions.js'
import { startResponsesProxy } from './responses-proxy.js'

// --native (codex-native): the user's own codex, login and config; Alcove
// writes nothing into ~/.codex and injects no SOUL, context or model.
const NATIVE = process.argv.includes('--native')
const READ_ONLY = process.env.ALCOVE_READ_ONLY === '1'
// The task's tier (ADR 0018): read-only, ask (every write and command is
// asked about: the read-only sandbox escalates each one), workspace (the
// default) or full (no sandbox, nothing asked).
const PERMISSION = READ_ONLY ? 'read-only' : (process.env.ALCOVE_PERMISSION || 'workspace')
const HOST_WORKSPACE_SANDBOX = process.env.ALCOVE_BOT_MEMORY_SANDBOX === '1' && PERMISSION === 'workspace'
const codexBin = process.env.PRECINCT_RUNTIME_BIN
const stateRoot = process.env.PRECINCT_RUNTIME_STATE || path.join(os.tmpdir(), 'alcove-codex-state')

if (!codexBin || !existsSync(codexBin)) {
  process.stderr.write(`@precinct/codex: PRECINCT_RUNTIME_BIN missing or not found (${codexBin})\n`)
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

const mcpConfig = readMcpConfig()
const soul = loadSoulOnce()
const readPersonalProfile = createPersonalProfileReader()
const sessionMap = loadSessionMap() // alcoveSessionId -> codexThreadId
const sessions = new Map() // alcoveSessionId -> sessionState
const threadToSession = new Map() // codexThreadId -> alcoveSessionId

let defaultCwd = process.cwd()
let defaultProvider = 'deepseek-official'
let defaultModel = 'deepseek-v4-flash'
let defaultEffort = ''
let proxy = null
let appProc = null
let appInitPromise = null
let rpcId = 0
const pendingAppRpc = new Map()

const bridge = await connectBridge({
  onCancelSession: async (sessionId) => {
    const s = sessions.get(sessionId)
    if (!s || !s.running) return false
    s.queue.length = 0
    s.aborted = true
    s.approvalAbort?.abort()
    if (s.threadId && s.activeTurnId) {
      try {
        await callCodex('turn/interrupt', { threadId: s.threadId, turnId: s.activeTurnId })
      } catch {}
    }
    return true
  }
})
const oriel = await connectOriel()

function usesDirectResponses () {
  if (defaultProvider === 'openai') return true
  if (defaultProvider === 'custom' && process.env.ALCOVE_CUSTOM_API === 'openai-responses') return true
  return false
}

function tomlStr (s) {
  return JSON.stringify(String(s))
}

// The standalone CLI archive lacks the helper used by GPT-6's functions.exec.
// Select the CLI's ordinary shell tools in that case. Only the local proxy
// understands this alias. The upstream route and MCP sampler keep defaultModel.
function cliModel () {
  if (NATIVE || usesDirectResponses() || !/(?:^|\/)gpt-6(?:[.-]|$)/i.test(defaultModel)) return defaultModel
  const host = process.platform === 'win32' ? 'codex-code-mode-host.exe' : 'codex-code-mode-host'
  if (existsSync(path.join(path.dirname(codexBin), host))) return defaultModel
  return 'alcove-bridge-' + defaultModel.replaceAll('/', '-')
}

async function prepareCodexConfig () {
  const direct = usesDirectResponses()
  let providerName = 'alcove_bridge'
  let baseUrl = ''
  let envKey = 'ALCOVE_CODEX_PROXY_KEY'
  const extraEnv = {}

  if (direct) {
    providerName = 'alcove_direct'
    if (defaultProvider === 'openai') {
      baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')
      envKey = 'OPENAI_API_KEY'
    } else {
      baseUrl = String(process.env.ALCOVE_CUSTOM_BASE_URL || '').replace(/\/+$/, '')
      envKey = 'ALCOVE_CUSTOM_API_KEY'
    }
  } else {
    if (!proxy) {
      proxy = await startResponsesProxy({
        getRoute: () => ({
          providerId: defaultProvider,
          modelId: defaultModel,
          reasoningEffort: defaultEffort
        })
      })
    }
    baseUrl = proxy.baseUrl
    extraEnv.ALCOVE_CODEX_PROXY_KEY = proxy.token
  }

  const lines = [
    `model = ${tomlStr(cliModel())}`,
    `model_provider = ${tomlStr(providerName)}`,
    'check_for_update_on_startup = false',
    '',
    '[analytics]',
    'enabled = false',
    '',
    '[features]',
    'shell_snapshot = false',
    '',
    '[shell_environment_policy]',
    'exclude = ["*API_KEY*", "*SECRET*", "*TOKEN*"]',
    '',
    `[model_providers.${providerName}]`,
    'name = "Alcove"',
    `base_url = ${tomlStr(baseUrl)}`,
    `env_key = ${tomlStr(envKey)}`,
    'wire_api = "responses"',
    ''
  ]
  // Alcove runs a worktree task in a linked git worktree whose object, ref
  // and per-worktree metadata live in the shared .git directory; committing
  // there is inside the task's scope, so those paths join the writable
  // roots (ALCOVE_WORKTREE_GIT_WRITABLE, os-path-list separated).
  const wtGit = String(process.env.ALCOVE_WORKTREE_GIT_WRITABLE || '')
    .split(path.delimiter)
    .filter(Boolean)
  if (wtGit.length > 0) {
    lines.push('[sandbox_workspace_write]', `writable_roots = [${wtGit.map(tomlStr).join(', ')}]`, '')
  }
  const config = path.join(stateRoot, 'config.toml')
  const tmp = config + '.' + randomUUID()
  writeFileSync(tmp, lines.join('\n'), { mode: 0o600 })
  renameSync(tmp, config)
  // Shared history can have several active worktrees. Pin this server's
  // own route even if another launcher refreshes config.toml concurrently.
  const prefix = 'model_providers.' + providerName
  const overrides = [
    'model=' + tomlStr(cliModel()), 'model_provider=' + tomlStr(providerName),
    prefix + '.base_url=' + tomlStr(baseUrl), prefix + '.env_key=' + tomlStr(envKey),
    prefix + '.name="Alcove"', prefix + '.wire_api="responses"'
  ]
  return { providerName, extraEnv, envKey, overrides }
}

function threadSandbox () {
  if (HOST_WORKSPACE_SANDBOX) return 'danger-full-access'
  switch (PERMISSION) {
    case 'read-only': case 'ask': return 'read-only'
    case 'full': return 'danger-full-access'
    default: return 'workspace-write'
  }
}

function threadApprovals () {
  // ask: every command but known-safe reads is asked about (untrusted); on-request leaves it to the model.
  return PERMISSION === 'full' || HOST_WORKSPACE_SANDBOX ? 'never' : PERMISSION === 'ask' ? 'untrusted' : 'on-request'
}

async function buildDynamicTools (s) {
  const specs = [
    {
      type: 'function',
      name: 'ask_user_question',
      description: 'Ask the user 1-4 structured clarifying questions in Alcove and wait for their answers.',
      inputSchema: ASK_USER_QUESTION_SCHEMA
    }
  ]
  if (oriel) {
    for (const def of BROWSER_TOOL_DEFS) {
      specs.push({
        type: 'function',
        name: def.name,
        description: def.description,
        inputSchema: def.parameters
      })
    }
  }
  specs.push(...(await s.mcp.list()).map(def => ({ type: 'function', ...def })))
  return specs
}

// cwd lets a project's .agents/skills override a plugin skill of the same name, as `/name` does.
function buildDeveloperInstructions (cwd) {
  return buildAlcoveInstructions({
    soul,
    personalProfile: readPersonalProfile(),
    cliSkills: collectManagedCliSkills(),
    personalSkills: discoverPersonalSkills(),
    // Not extraUserRoots: Codex would list disable-model-invocation skills too.
    pluginSkills: discoverPluginSkills(cwd),
    hasOriel: Boolean(oriel)
  })
}

async function prepareCodexConfigNativeAware () {
  if (NATIVE) return { providerName: undefined, extraEnv: {}, envKey: '' }
  return prepareCodexConfig()
}

async function ensureAppServer () {
  if (appInitPromise) return appInitPromise
  appInitPromise = (async () => {
    const { providerName, extraEnv, envKey, overrides } = await prepareCodexConfigNativeAware()
    const childEnv = { ...process.env }
    if (!NATIVE) {
      for (const k of Object.keys(childEnv)) {
        if (k !== envKey && (k.endsWith('_API_KEY') || k.startsWith('ALCOVE_CUSTOM_'))) {
          delete childEnv[k]
        }
      }
    }
    Object.assign(childEnv, extraEnv)
    const serverArgs = ['app-server', '--listen', 'stdio://']
    if (NATIVE) {
      // Native never writes config.toml or CODEX_HOME: the worktree's
      // shared git metadata joins the writable roots as command-line
      // overrides instead (ALCOVE_WORKTREE_GIT_WRITABLE).
      const wtGit = String(process.env.ALCOVE_WORKTREE_GIT_WRITABLE || '')
        .split(path.delimiter)
        .filter(Boolean)
      for (const root of wtGit) {
        serverArgs.push('-c', `sandbox_workspace_write.writable_roots+=[${JSON.stringify(root)}]`)
      }
    } else {
      childEnv.CODEX_HOME = stateRoot
      for (const override of overrides) serverArgs.push('-c', override)
    }
    const launch = resolveLaunch(codexBin)
    const proc = spawn(launch.command, [...launch.args, ...serverArgs], {
      cwd: defaultCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv
    })
    appProc = proc

    let buf = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '')
        buf = buf.slice(idx + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        handleCodexFrame(msg)
      }
    })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (d) => {
      process.stderr.write(`[codex-app-server] ${d}`)
    })
    proc.on('close', (code) => {
      appProc = null
      appInitPromise = null
      for (const p of pendingAppRpc.values()) {
        p.reject(new Error(`codex app-server exited (${code})`))
      }
      pendingAppRpc.clear()
      for (const s of sessions.values()) {
        if (s.running) {
          emitDurable(s, 'turn/end', { reason: { kind: 'error', message: `Codex app-server exited (${code})` } })
          setStatus(s, 'idle')
        }
      }
    })

    await callCodexRaw(proc, 'initialize', {
      clientInfo: { name: 'alcove-codex', title: 'Alcove Codex Adapter', version: '0.1.0' },
      capabilities: { experimentalApi: true }
    })
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n')

    if (process.env.ALCOVE_PERSONAL_HOME) {
      const personalSkills = path.join(process.env.ALCOVE_PERSONAL_HOME, 'skills')
      if (existsSync(personalSkills)) {
        try {
          await callCodexRaw(proc, 'skills/extraRoots/set', { extraUserRoots: [personalSkills] })
        } catch {}
      }
    }

    return { proc, providerName }
  })()
  return appInitPromise
}

function callCodexRaw (proc, method, params) {
  const id = ++rpcId
  return new Promise((resolve, reject) => {
    pendingAppRpc.set(id, { resolve, reject })
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}

async function callCodex (method, params) {
  const { proc } = await ensureAppServer()
  return callCodexRaw(proc, method, params)
}

function sendCodexResponse (id, result) {
  if (appProc?.stdin?.writable) {
    appProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }
}

function sendCodexError (id, code, message) {
  if (appProc?.stdin?.writable) {
    appProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
  }
}

function handleCodexFrame (msg) {
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingAppRpc.get(msg.id)
    if (!p) return
    pendingAppRpc.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
    else p.resolve(msg.result)
    return
  }
  if (msg.id !== undefined && typeof msg.method === 'string') {
    Promise.resolve()
      .then(() => handleServerRequest(msg.method, msg.params || {}))
      .then(
        (result) => sendCodexResponse(msg.id, result),
        (err) => sendCodexError(msg.id, -32000, String(err?.message ?? err))
      )
    return
  }
  if (typeof msg.method === 'string') {
    handleServerNotification(msg.method, msg.params || {})
  }
}

async function handleServerRequest (method, params) {
  const threadId = params.threadId || params.conversationId || ''
  const sid = threadToSession.get(threadId) || ''
  const s = sessions.get(sid)
  const signal = s?.approvalAbort?.signal

  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    const cmdText = Array.isArray(params.command) ? params.command.join(' ') : String(params.command || '')
    const reason = params.reason || `Run command: ${cmdText}`
    const outcome = await bridge.askApproval({
      sessionId: sid,
      toolName: 'bash',
      callId: params.itemId || params.callId || '',
      reason,
      displayReason: {
        zh: `允许执行命令？\n${cmdText.slice(0, 220)}${params.reason ? `\n原因：${params.reason}` : ''}`,
        en: `Allow command execution?\n${cmdText.slice(0, 220)}`
      }
    }, signal)
    const decision = outcome === 'allowed-once' ? 'accept' : outcome === 'cancelled' ? 'cancel' : 'decline'
    return { decision }
  }

  if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
    const reason = params.reason || (params.grantRoot ? `Write outside workspace under ${params.grantRoot}` : 'Apply file changes outside workspace')
    const outcome = await bridge.askApproval({
      sessionId: sid,
      toolName: 'edit',
      callId: params.itemId || params.callId || '',
      reason,
      displayReason: {
        zh: `允许修改工作区外文件？\n${reason}`,
        en: `Allow file changes?\n${reason}`
      }
    }, signal)
    const decision = outcome === 'allowed-once' ? 'accept' : outcome === 'cancelled' ? 'cancel' : 'decline'
    return { decision }
  }

  if (method === 'item/permissions/requestApproval') {
    const reason = params.reason || 'Grant additional sandbox permissions'
    const outcome = await bridge.askApproval({
      sessionId: sid,
      toolName: 'permissions',
      callId: params.itemId || '',
      reason,
      displayReason: { zh: `允许授予额外权限？\n${reason}`, en: reason }
    }, signal)
    return {
      permissions: outcome === 'allowed-once' ? (params.permissions || {}) : {},
      scope: 'turn'
    }
  }

  if (method === 'item/tool/requestUserInput') {
    const questions = (params.questions || []).map((q, i) => ({
      id: String(q.id || `q${i + 1}`),
      header: q.header ? String(q.header) : undefined,
      question: String(q.question || ''),
      multiSelect: false,
      options: Array.isArray(q.options)
        ? q.options.map((o) => ({ label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) }))
        : []
    }))
    const ansList = await bridge.askQuestions({
      sessionId: sid,
      callId: params.itemId || '',
      questions
    }, signal)
    const answers = {}
    for (const q of questions) {
      const match = ansList.find((a) => a.id === q.id)
      const vals = []
      if (Array.isArray(match?.selected)) vals.push(...match.selected)
      if (match?.custom) vals.push(match.custom)
      answers[q.id] = { answers: vals }
    }
    return { answers }
  }

  if (method === 'item/tool/call') {
    const toolName = String(params.tool || '')
    const callId = String(params.callId || randomUUID())
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    if (s) {
      emitDurable(s, 'tool/call', { callId, name: toolName, arguments: JSON.stringify(args) })
    }
    try {
      let text = ''
      if (toolName === 'ask_user_question') {
        const questions = (args.questions || []).map((q, idx) => ({
          id: String(q.id || `q${idx + 1}`),
          header: q.header ? String(q.header) : undefined,
          question: String(q.question || ''),
          multiSelect: Boolean(q.multiSelect),
          options: Array.isArray(q.options)
            ? q.options.map((o) => ({ label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) }))
            : []
        }))
        const answers = await bridge.askQuestions({ sessionId: sid, callId, questions }, signal)
        text = JSON.stringify({ answers }, null, 2)
      } else if (oriel && BROWSER_TOOL_DEFS.some((d) => d.name === toolName)) {
        text = await oriel.invokeTool(toolName, args)
      } else if (s?.running && s.mcp.has(toolName)) {
        const result = await s.mcp.call(toolName, args, signal)
        emitDurable(s, 'tool/result', {
          message: { role: 'tool', toolCallId: callId, toolName, isError: result.isError, content: result.content }
        })
        return { success: !result.isError, contentItems: result.content.map(b => b.type === 'image'
          ? { type: 'inputImage', imageUrl: `data:${b.mimeType};base64,${b.data}` }
          : { type: 'inputText', text: b.text }) }
      } else {
        throw new Error(`Unsupported dynamic tool: ${toolName}`)
      }
      if (s) {
        emitDurable(s, 'tool/result', {
          message: { role: 'tool', toolCallId: callId, toolName, isError: false, content: [{ type: 'text', text }] }
        })
      }
      return { contentItems: [{ type: 'inputText', text }], success: true }
    } catch (err) {
      const msg = String(err?.message ?? err)
      if (s) {
        emitDurable(s, 'tool/result', {
          message: { role: 'tool', toolCallId: callId, toolName, isError: true, content: [{ type: 'text', text: msg }] }
        })
      }
      return { contentItems: [{ type: 'inputText', text: `Error: ${msg}` }], success: false }
    }
  }

  throw new Error(`Unsupported server request: ${method}`)
}

function handleServerNotification (method, params) {
  const threadId = params.threadId || ''
  const sid = threadToSession.get(threadId)
  if (!sid) return
  const s = sessions.get(sid)
  if (!s) return

  switch (method) {
    case 'turn/started': {
      s.activeTurnId = params.turn?.id || null
      s.step = 1
      s.chunkSeq = 0
      break
    }
    case 'item/agentMessage/delta': {
      if (params.delta) {
        emitLive(s, { type: 'text-delta', index: 0, text: params.delta })
      }
      break
    }
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta': {
      if (params.delta) {
        emitLive(s, { type: 'reasoning-delta', index: 0, text: params.delta })
      }
      break
    }
    case 'item/commandExecution/outputDelta': {
      if (params.delta && params.itemId) {
        bridge.sendLive({ sessionId: s.id, kind: 'tool-output', callId: params.itemId, text: String(params.delta).slice(-16384) })
      }
      break
    }
    case 'thread/tokenUsage/updated': {
      const last = params.tokenUsage?.last
      if (last) {
        s.lastUsage = {
          inputTokens: Math.max(0, (last.inputTokens || 0) - (last.cachedInputTokens || 0)),
          outputTokens: last.outputTokens || 0,
          cacheReadTokens: last.cachedInputTokens || 0,
          cacheWriteTokens: 0
        }
      }
      break
    }
    case 'item/started': {
      const item = params.item
      if (!item) break
      if (item.type === 'commandExecution') {
        s.step++
        s.chunkSeq = 0
        const args = JSON.stringify({ command: item.command, cwd: item.cwd })
        emitDurable(s, 'assistant/message', {
          turn: s.turn,
          step: s.step,
          message: { role: 'assistant', content: [{ type: 'tool-call', id: item.id, name: 'bash', arguments: args }] },
          usage: s.lastUsage
        })
        emitDurable(s, 'tool/call', { callId: item.id, name: 'bash', arguments: args })
      } else if (item.type === 'fileChange') {
        s.step++
        s.chunkSeq = 0
        const firstPath = Array.isArray(item.changes) && item.changes[0]?.path ? item.changes[0].path : ''
        const args = JSON.stringify({ path: firstPath, changes: item.changes })
        emitDurable(s, 'assistant/message', {
          turn: s.turn,
          step: s.step,
          message: { role: 'assistant', content: [{ type: 'tool-call', id: item.id, name: 'edit', arguments: args }] },
          usage: s.lastUsage
        })
        emitDurable(s, 'tool/call', { callId: item.id, name: 'edit', arguments: args })
      }
      break
    }
    case 'item/completed': {
      const item = params.item
      if (!item) break
      if (item.type === 'agentMessage') {
        s.step++
        s.chunkSeq = 0
        emitDurable(s, 'assistant/message', {
          turn: s.turn,
          step: s.step,
          message: { role: 'assistant', content: [{ type: 'text', text: item.text || '' }] },
          usage: s.lastUsage
        })
      } else if (item.type === 'reasoning') {
        const summary = (item.summary || []).map((x) => x?.text || '').filter(Boolean).join('\n')
        const content = (item.content || []).map((x) => x?.text || '').filter(Boolean).join('\n')
        const text = content || summary
        if (text) {
          emitDurable(s, 'assistant/message', {
            turn: s.turn,
            step: s.step,
            message: { role: 'assistant', content: [{ type: 'reasoning', text }] },
            usage: s.lastUsage
          })
        }
      } else if (item.type === 'commandExecution') {
        const isErr = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0)
        const out = item.aggregatedOutput || (item.status === 'declined' ? 'Command declined by user.' : '(no output)')
        emitDurable(s, 'tool/result', {
          message: { role: 'tool', toolCallId: item.id, toolName: 'bash', isError: isErr, exitCode: item.exitCode, content: [{ type: 'text', text: out }] }
        })
      } else if (item.type === 'fileChange') {
        const isErr = item.status === 'failed' || item.status === 'declined'
        const summary = (item.changes || []).map((c) => `${c.kind?.type || 'update'} ${c.path}`).join('\n') || 'File changes applied'
        emitDurable(s, 'tool/result', {
          message: { role: 'tool', toolCallId: item.id, toolName: 'edit', isError: isErr, content: [{ type: 'text', text: summary }] }
        })
      } else if (item.type === 'contextCompaction') {
        const cid = item.id || randomUUID()
        emitDurable(s, 'compaction/start', { compactionId: cid })
        emitDurable(s, 'compaction/end', { compactionId: cid, error: null })
      }
      break
    }
    case 'error': {
      if (params.error?.message && !params.willRetry) {
        s.turnError = params.error.message
      }
      break
    }
    case 'turn/completed': {
      const turn = params.turn || {}
      s.activeTurnId = null
      if (turn.status === 'interrupted' || s.aborted) {
        emitDurable(s, 'turn/end', { reason: { kind: 'aborted', by: 'user' } })
      } else if (turn.status === 'failed' || turn.error || s.turnError) {
        const msg = turn.error?.message || s.turnError || 'Codex turn failed'
        emitDurable(s, 'turn/end', { reason: { kind: 'error', message: msg } })
      } else {
        emitDurable(s, 'turn/end', { reason: { kind: 'completed' } })
      }
      const finish = s.turnFinish
      s.turnFinish = null
      finish?.()
      break
    }
  }
}

function getOrCreateSession (sid) {
  let s = sessions.get(sid)
  if (!s) {
    s = {
      id: sid,
      cwd: defaultCwd,
      threadId: sessionMap[sid] || null,
      threadLoaded: false,
      seq: 0,
      turn: 0,
      step: 0,
      chunkSeq: 0,
      titled: Boolean(sessionMap[sid]),
      running: false,
      aborted: false,
      turnError: null,
      lastUsage: undefined,
      activeTurnId: null,
      approvalAbort: null,
      turnFinish: null,
      adopting: new Set(),
      held: false,
      queue: [],
      waiters: []
    }
    s.provider = defaultProvider
    s.model = defaultModel
    s.mcp = new McpClient(NATIVE ? {} : mcpConfig, {
      namesFile: path.join(stateRoot, 'mcp-tool-names.json'),
      reservedNames: ['ask_user_question', 'shell', 'shell_command', 'exec_command', 'write_stdin', 'apply_patch', 'read_file', 'list_dir', 'grep_files', 'view_image', 'web', 'update_plan', 'spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'request_user_input', ...(oriel ? BROWSER_TOOL_DEFS.map(d => d.name) : [])],
      sample: createMcpSampler(() => ({ providerId: s.provider, modelId: s.model }), codexTransport)
    })
    if (s.threadId) threadToSession.set(s.threadId, sid)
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

function emitLive (s, chunk) {
  const seq = s.seq + Math.min(0.9999, (++s.chunkSeq) * 0.0001)
  sdk.notify('session.event', {
    sessionId: s.id,
    event: {
      type: 'assistant/live-chunk',
      seq,
      time: new Date().toISOString(),
      data: { turn: s.turn, step: s.step || 1, chunk }
    }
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

// unloadThread lets the app server drop a session's loaded thread.
async function unloadThread (s) {
  if (!s.threadId || !s.threadLoaded) return
  s.threadLoaded = false
  try {
    await callCodex('thread/unsubscribe', { threadId: s.threadId })
  } catch {
    // An app server without it keeps the thread; it is resumed anew.
  }
}

async function ensureSessionThread (s, { strict = false } = {}) {
  const { providerName } = await ensureAppServer()
  const devInstructions = NATIVE ? undefined : buildDeveloperInstructions(s.cwd)
  await s.mcp.list()
  if (s.threadId && s.threadLoaded) return s.threadId
  if (s.threadId) {
    try {
      const res = await callCodex('thread/resume', {
        threadId: s.threadId,
        cwd: s.cwd,
        ...(NATIVE ? {} : { model: cliModel(), modelProvider: providerName }),
        sandbox: threadSandbox(),
        approvalPolicy: threadApprovals(),
        approvalsReviewer: 'user',
        developerInstructions: devInstructions
      })
      const tid = res?.thread?.id || s.threadId
      s.threadId = tid
      s.threadLoaded = true
      threadToSession.set(tid, s.id)
      return tid
    } catch (err) {
      // An explicit thread (a hand-over) is that thread or an error.
      if (strict) throw err
      // If thread file was cleared, start a fresh thread below.
      s.threadId = null
    }
  }
  const res = await callCodex('thread/start', {
    cwd: s.cwd,
    ...(NATIVE ? {} : { model: cliModel(), modelProvider: providerName }),
    sandbox: threadSandbox(),
    approvalPolicy: threadApprovals(),
    approvalsReviewer: 'user',
    developerInstructions: devInstructions,
    dynamicTools: await buildDynamicTools(s)
  })
  const tid = res?.thread?.id
  if (!tid) throw new Error('Codex thread/start returned no thread id')
  s.threadId = tid
  s.threadLoaded = true
  sessionMap[s.id] = tid
  saveSessionMap(sessionMap)
  threadToSession.set(tid, s.id)
  return tid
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
      // A hand-over under way decides which thread this turn runs on.
      while (s.adopting.size > 0) {
        s.held = true
        try {
          await Promise.all(s.adopting)
        } finally {
          s.held = false
        }
      }
      if (s.aborted) {
        emitDurable(s, 'turn/end', { reason: { kind: 'aborted', by: 'user' } })
        continue
      }
      const threadId = await ensureSessionThread(s)
      const donePromise = new Promise((resolve) => { s.turnFinish = resolve })
      const startRes = await callCodex('turn/start', {
        threadId,
        cwd: s.cwd,
        ...(NATIVE ? {} : { model: cliModel() }),
        ...(defaultEffort ? { effort: defaultEffort } : {}),
        input: [{ type: 'text', text: withSkillInvocations(item.text, s.cwd), text_elements: [] }]
      })
      s.activeTurnId = startRes?.turn?.id || s.activeTurnId
      await donePromise
    } catch (err) {
      emitDurable(s, 'turn/end', { reason: { kind: 'error', message: String(err?.message ?? err) } })
    } finally {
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

// adoptThread hands session sid the Codex thread agent (ADR 0011/0014):
// that thread or an error, never a fresh one; a thread another session is
// at work on is refused, an idle one taken from it.
//
// The sessions involved are held from the moment the request arrives: a
// prompt sent right behind it waits for the hand-over instead of starting a
// turn on a thread about to be unloaded or moved, and is not counted as
// work (see busy). Hand-overs then run one at a time, so two never both
// take the thread.
let adoptions = Promise.resolve()
function adoptThread (sid, agent) {
  const s = getOrCreateSession(sid)
  const o = threadOwner(sid, agent)
  checkAdoptable(s, agent, o)
  let done
  const barrier = new Promise((resolve) => { done = resolve })
  const held = o ? [s, o] : [s]
  for (const x of held) x.adopting.add(barrier)
  const turn = adoptions.then(() => {
    // An earlier hand-over may have moved the thread meanwhile: its owner
    // now is the one held while this one runs.
    const owner = threadOwner(sid, agent)
    checkAdoptable(s, agent, owner)
    if (owner && !held.includes(owner)) {
      owner.adopting.add(barrier)
      held.push(owner)
    }
    return moveThread(s, agent, owner)
  })
  adoptions = turn.catch(() => {})
  const lift = () => {
    for (const x of held) x.adopting.delete(barrier)
    done()
  }
  turn.then(lift, lift)
  return turn
}

// threadOwner: the other session running thread agent, if any (not a stale
// reverse mapping).
function threadOwner (sid, agent) {
  const owner = threadToSession.get(agent)
  const o = owner && owner !== sid ? sessions.get(owner) : null
  return o && o.threadId === agent ? o : null
}

function checkAdoptable (s, agent, o) {
  if (o && busy(o)) {
    // Its events would go astray.
    throw Object.assign(new Error(`thread busy in session ${o.id}`), { code: -32002 })
  }
  if (s.threadId !== agent && busy(s)) {
    throw Object.assign(new Error(`session busy: ${s.id}`), { code: -32002 })
  }
}

// busy: at work, or with prompts that came before any hand-over now holding
// the session (those held by one wait for it and do not count).
function busy (x) {
  return (x.running || x.queue.length > 0) && !x.held
}

async function moveThread (s, agent, o) {
  const sid = s.id
  if (s.threadId === agent) {
    await ensureSessionThread(s, { strict: true })
    return { sessionId: sid, agentSessionId: agent }
  }
  if (o) await unloadThread(o)
  await unloadThread(s)
  const prev = s.threadId
  s.threadId = agent
  try {
    if (await ensureSessionThread(s, { strict: true }) !== agent) throw new Error('resumed another thread')
  } catch (err) {
    s.threadId = prev
    s.threadLoaded = false
    throw Object.assign(new Error(`thread not resumable: ${agent}: ${err?.message ?? err}`), { code: -32004 })
  }
  if (prev && threadToSession.get(prev) === sid) threadToSession.delete(prev)
  if (o) {
    // The other session no longer runs it.
    o.threadId = null
    delete sessionMap[o.id]
  }
  s.titled = true
  sessionMap[sid] = agent
  saveSessionMap(sessionMap)
  return { sessionId: sid, agentSessionId: agent }
}

const sdk = createSdkServer({
  async onRequest (method, params) {
    switch (method) {
      case 'initialize': {
        if (typeof params.cwd === 'string' && params.cwd) defaultCwd = params.cwd
        if (typeof params.provider === 'string' && params.provider) defaultProvider = params.provider
        if (typeof params.model === 'string' && params.model) defaultModel = params.model
        defaultEffort = typeof params.reasoningEffort === 'string' ? params.reasoningEffort : ''
        // Start the proxy only when a thread actually needs the server.
        // An idle adapter must not overwrite another process's route.
        return {
          serverInfo: { name: '@precinct/codex', version: '0.1.0' },
          capabilities: {}
        }
      }
      case 'session/resume': {
        // agentSessionId (optional) hands this session a Codex thread the
        // user ran elsewhere — a terminal session turned into a task (ADR
        // 0014 决定 6) — and the answer tells which thread it runs, so the
        // host can open it in a terminal (ADR 0011).
        const sid = String(params.sessionId || '')
        const agent = typeof params.agentSessionId === 'string' ? params.agentSessionId : ''
        if (sid && agent) {
          return await adoptThread(sid, agent)
        }
        if (!sid || !sessionMap[sid]) {
          throw Object.assign(new Error(`session not found: ${sid}`), { code: -32004 })
        }
        const s = getOrCreateSession(sid)
        await ensureSessionThread(s)
        return { sessionId: sid, agentSessionId: s.threadId }
      }
      case 'session/release': {
        // Lets go of the thread (unloaded from the app server) so the user
        // can resume it in a terminal; the next prompt resumes it again,
        // reading what the terminal added.
        const sid = String(params.sessionId || '')
        const s = sessions.get(sid)
        if (s) {
          while (s.adopting.size > 0) await Promise.all(s.adopting)
          if (s.running || s.queue.length > 0) {
            throw Object.assign(new Error(`session busy: ${sid}`), { code: -32002 })
          }
          await unloadThread(s)
        }
        return {}
      }
      case 'session/working-directory/set': {
        const sid = String(params.sessionId || '')
        const s = getOrCreateSession(sid)
        s.cwd = String(params.path || defaultCwd)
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
  await Promise.all([...sessions.values()].map(s => { s.approvalAbort?.abort(); return s.mcp.close() }))
  if (appProc) {
    try { appProc.stdin.end() } catch {}
    try { appProc.kill('SIGTERM') } catch {}
    appProc = null
  }
  proxy?.close()
  bridge.close()
  oriel?.close()
}

process.on('SIGTERM', () => { cleanupAll().finally(() => process.exit(0)) })
process.on('SIGINT', () => { cleanupAll().finally(() => process.exit(0)) })
