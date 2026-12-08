import net from 'node:net'
import path from 'node:path'
import { checkShellApprovalReason, isInsideWorkspace } from '../common/policy.js'
import { ASK_USER_QUESTION_SCHEMA } from '../common/context.js'
import { BROWSER_TOOL_DEFS } from '../common/oriel.js'

const sessionId = process.env.ALCOVE_PI_SESSION_ID
delete process.env.ALCOVE_PI_SESSION_ID
const ipcEndpoint = process.env.ALCOVE_PI_IPC
const ipcToken = process.env.ALCOVE_PI_IPC_TOKEN
const hasOriel = process.env.ALCOVE_PI_HAS_ORIEL === '1'
const initProvider = process.env.ALCOVE_PI_INIT_PROVIDER || ''
const initModel = process.env.ALCOVE_PI_INIT_MODEL || ''
delete process.env.ALCOVE_PI_IPC
delete process.env.ALCOVE_PI_IPC_TOKEN
delete process.env.ALCOVE_PI_HAS_ORIEL
delete process.env.ALCOVE_PI_INIT_PROVIDER
delete process.env.ALCOVE_PI_INIT_MODEL

function createIpcClient () {
  if (!ipcEndpoint || !ipcToken) return null
  return new Promise((resolve) => {
    const socket = net.connect(ipcEndpoint)
    let nextId = 0
    const pending = new Map()
    let buf = ''
    let closed = false

    const failAll = () => {
      closed = true
      for (const p of pending.values()) p.reject(new Error('alcove pi ipc closed'))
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
        if (m.id !== undefined) {
          const p = pending.get(m.id)
          if (!p) continue
          pending.delete(m.id)
          if (m.error) p.reject(new Error(m.error.message || 'ipc error'))
          else p.resolve(m.result)
        }
      }
    })
    socket.on('close', failAll)
    socket.once('error', () => { failAll(); resolve(null) })

    const call = (method, params, signal) => {
      if (signal?.aborted) return Promise.reject(new Error('Aborted'))
      if (closed) return Promise.reject(new Error('alcove pi ipc closed'))
      const id = ++nextId
      return new Promise((res, rej) => {
        const onAbort = () => {
          pending.delete(id)
          try { socket.write(JSON.stringify({ jsonrpc: '2.0', method: 'cancel', params: { targetId: id } }) + '\n') } catch {}
          rej(new Error('Aborted'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        pending.set(id, {
          resolve: (v) => { signal?.removeEventListener('abort', onAbort); res(v) },
          reject: (e) => { signal?.removeEventListener('abort', onAbort); rej(e) }
        })
        socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    }

    socket.once('connect', async () => {
      try {
        await call('hello', { token: ipcToken, sessionId })
        resolve({ call })
      } catch {
        socket.destroy()
        resolve(null)
      }
    })
  })
}

function modelDef (id, contextWindow = 262144, extra = {}) {
  return {
    id,
    name: id,
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 32768,
    ...extra
  }
}

function configureProviders (pi) {
  let routePatch = {}
  try { routePatch = JSON.parse(process.env.ALCOVE_ROUTE_PATCH || '{}') } catch {}

  const dsRaw = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/anthropic').replace(/\/+$/, '')
  const dsBase = dsRaw.endsWith('/v1') ? dsRaw.slice(0, -3) : dsRaw
  const dsModels = ['deepseek-v4-flash', 'deepseek-flash', 'deepseek-v4-pro']
  if (initProvider === 'deepseek-official' && initModel && !dsModels.includes(initModel)) {
    dsModels.push(initModel)
  }
  pi.registerProvider('deepseek-official', {
    name: 'DeepSeek',
    baseUrl: dsBase,
    apiKey: '$DEEPSEEK_API_KEY',
    api: 'anthropic-messages',
    models: dsModels.map((id) => modelDef(id, 1048576, {
      thinkingLevelMap: { off: null, minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' }
    }))
  })

  const qwenModels = ['qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus']
  if (initProvider === 'qwen-token-plan-cn' && initModel && !qwenModels.includes(initModel)) {
    qwenModels.push(initModel)
  }
  pi.registerProvider('qwen-token-plan-cn', {
    name: 'Qwen Token Plan (China)',
    baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    apiKey: '$QWEN_TOKEN_PLAN_CN_API_KEY',
    api: 'openai-completions',
    models: qwenModels.map((id) => modelDef(id, 262144))
  })

  if (process.env.ALCOVE_CUSTOM_BASE_URL && process.env.ALCOVE_CUSTOM_MODEL) {
    const customApi = process.env.ALCOVE_CUSTOM_API || 'openai-completions'
    let baseUrl = process.env.ALCOVE_CUSTOM_BASE_URL.replace(/\/+$/, '')
    if (customApi === 'anthropic-messages' && baseUrl.endsWith('/v1')) baseUrl = baseUrl.slice(0, -3)
    const compat = customApi.startsWith('openai-') ? { supportsDeveloperRole: false } : undefined
    pi.registerProvider('custom', {
      name: 'Custom',
      baseUrl,
      apiKey: '$ALCOVE_CUSTOM_API_KEY',
      api: customApi,
      ...(compat ? { compat } : {}),
      models: [modelDef(process.env.ALCOVE_CUSTOM_MODEL, 262144, compat ? { compat } : {})]
    })
  }

  // Apply baseUrl overrides or unlisted model declarations from ALCOVE_ROUTE_PATCH.
  const baseEnvByProvider = {
    openai: ['OPENAI_BASE_URL', '$OPENAI_API_KEY', 'openai-completions'],
    anthropic: ['ANTHROPIC_BASE_URL', '$ANTHROPIC_API_KEY', 'anthropic-messages']
  }
  for (const [prov, [baseEnv, keyRef, defaultApi]] of Object.entries(baseEnvByProvider)) {
    const envBase = process.env[baseEnv]
    const patch = routePatch[prov]
    if (!envBase && !patch) continue
    let baseUrl = envBase ? envBase.replace(/\/+$/, '') : undefined
    if (baseUrl && defaultApi === 'anthropic-messages' && baseUrl.endsWith('/v1')) {
      baseUrl = baseUrl.slice(0, -3)
    }
    const cfg = {
      ...(baseUrl ? { baseUrl } : {}),
      apiKey: keyRef,
      ...(patch?.compat ? { compat: patch.compat } : {}),
      ...(patch?.modelOverrides ? { modelOverrides: patch.modelOverrides } : {})
    }
    if (Array.isArray(patch?.models) && patch.models.length > 0) {
      cfg.api = defaultApi
      cfg.models = patch.models.map((m) => modelDef(m.id, m.contextWindow || 262144))
    }
    pi.registerProvider(prov, cfg)
  }

  for (const [prov, patch] of Object.entries(routePatch)) {
    if (prov === 'deepseek-official' || prov === 'qwen-token-plan-cn' || prov === 'custom' || baseEnvByProvider[prov]) continue
    if (!patch || typeof patch !== 'object') continue
    const cfg = {}
    if (patch.compat) cfg.compat = patch.compat
    if (patch.modelOverrides) cfg.modelOverrides = patch.modelOverrides
    if (Object.keys(cfg).length > 0) pi.registerProvider(prov, cfg)
  }
}

export default async function alcovePiExtension (pi) {
  configureProviders(pi)
  const ipc = await createIpcClient()

  // The IPC endpoint/token have already been removed from the environment, so
  // subprocesses cannot inherit this session's plugin channel.
  let pluginNames = new Set()
  async function refreshMcp (activate = false) {
    if (!ipc || !sessionId) return
    const defs = await ipc.call('mcp.list', {})
    const previous = pluginNames
    pluginNames = new Set(defs.map(d => d.name))
    for (const def of defs) {
      pi.registerTool({
        name: def.name, label: def.name, description: def.description,
        parameters: def.inputSchema,
        async execute (_id, args, signal) {
          const result = await ipc.call('mcp.call', { toolName: def.name, args }, signal)
          return { content: result.content, details: { alcoveMcpError: result.isError } }
        }
      })
    }
    if (activate) pi.setActiveTools([...pi.getActiveTools().filter(n => !previous.has(n)), ...pluginNames])
  }
  pi.on('tool_result', event => {
    if (pluginNames.has(event.toolName) && event.details?.alcoveMcpError) return { isError: true }
  })
  await refreshMcp()
  pi.on('before_agent_start', () => refreshMcp(true))
  pi.on('turn_start', () => refreshMcp(true))

  pi.on('before_agent_start', async (event) => {
    if (!ipc) return
    try {
      const res = await ipc.call('context.get', {})
      if (res?.instructions) {
        return {
          systemPrompt: `${res.instructions}\n\n${event.systemPrompt}`
        }
      }
    } catch {}
  })

  pi.on('tool_call', async (event, ctx) => {
    // ALCOVE_READ_ONLY (org read-only period): writing tools are refused.
    if (process.env.ALCOVE_READ_ONLY === '1' &&
        (event.toolName === 'write' || event.toolName === 'edit' || event.toolName === 'bash' || event.toolName === 'powershell')) {
      return { block: true, reason: '\u5de5\u4f5c\u533a\u5904\u4e8e\u53ea\u8bfb\u671f\u95f4\uff0c\u8fd9\u4e2a\u5de5\u5177\u88ab\u7981\u7528' }
    }
    // The task's tier (ADR 0018): full asks nothing; ask asks for every
    // write and command, inside the workspace too; workspace (the default)
    // only for what goes beyond it.
    const tier = process.env.ALCOVE_PERMISSION || 'workspace'
    if (tier === 'full') return
    const cwd = ctx.cwd || process.cwd()
    if (tier === 'ask' && ['write', 'edit', 'bash', 'powershell'].includes(event.toolName)) {
      if (!ipc) return { block: true, reason: 'This task confirms every step, and Alcove cannot be asked.' }
      const what = event.toolName === 'bash' || event.toolName === 'powershell'
        ? String(event.input?.command || '').slice(0, 200)
        : path.resolve(cwd, event.input?.path || event.input?.file_path || '')
      const res = await ipc.call('approval.ask', {
        toolName: event.toolName,
        callId: event.toolCallId,
        reason: `${event.toolName}: ${what}`,
        displayReason: { zh: `允许 ${event.toolName}？\n${what}`, en: `Allow ${event.toolName}?\n${what}` }
      }, ctx.signal)
      if (res?.outcome !== 'allowed-once') return { block: true, reason: `User ${res?.outcome || 'rejected'} ${event.toolName}.` }
      return
    }
    if (event.toolName === 'write' || event.toolName === 'edit') {
      const rawTarget = event.input?.path || event.input?.file_path || ''
      if (rawTarget && !isInsideWorkspace(cwd, rawTarget)) {
        const abs = path.resolve(cwd, rawTarget)
        if (!ipc) return { block: true, reason: 'Out-of-workspace file write requires Alcove approval.' }
        const res = await ipc.call('approval.ask', {
          toolName: event.toolName,
          callId: event.toolCallId,
          reason: `Modify file outside workspace: ${abs}`,
          displayReason: {
            zh: `允许在工作区外修改文件 ${abs}？`,
            en: `Allow modifying ${abs} outside the workspace?`
          }
        }, ctx.signal)
        if (res?.outcome !== 'allowed-once') {
          return { block: true, reason: `User ${res?.outcome || 'rejected'} out-of-workspace ${event.toolName} on ${abs}` }
        }
      }
    } else if (event.toolName === 'bash' || event.toolName === 'powershell') {
      const cmd = event.input?.command || ''
      const reason = checkShellApprovalReason(cmd, cwd)
      if (reason) {
        if (!ipc) return { block: true, reason: 'Escalated command requires Alcove approval.' }
        const res = await ipc.call('approval.ask', {
          toolName: event.toolName,
          callId: event.toolCallId,
          reason,
          displayReason: {
            zh: `允许执行需要额外权限或涉及工作区外路径的命令？\n${cmd.slice(0, 200)}`,
            en: `Allow running command outside workspace sandbox?\n${cmd.slice(0, 200)}`
          }
        }, ctx.signal)
        if (res?.outcome !== 'allowed-once') {
          return { block: true, reason: `User ${res?.outcome || 'rejected'} command execution.` }
        }
      }
    }
  })

  pi.registerTool({
    name: 'ask_user_question',
    label: 'Ask User Question',
    description: 'Ask the user 1-4 structured clarifying questions in Alcove and wait for their answers.',
    parameters: ASK_USER_QUESTION_SCHEMA,
    async execute (toolCallId, params, signal) {
      if (!ipc) throw new Error('Question channel unavailable')
      const questions = (params?.questions || []).map((q, idx) => ({
        id: String(q.id || `q${idx + 1}`),
        header: q.header ? String(q.header) : undefined,
        question: String(q.question || ''),
        multiSelect: Boolean(q.multiSelect),
        options: Array.isArray(q.options)
          ? q.options.map((o) => ({ label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) }))
          : []
      }))
      const res = await ipc.call('questions.ask', { callId: toolCallId, questions }, signal)
      return {
        content: [{ type: 'text', text: JSON.stringify({ answers: res?.answers || [] }, null, 2) }],
        details: {}
      }
    }
  })

  if (hasOriel) {
    for (const def of BROWSER_TOOL_DEFS) {
      pi.registerTool({
        name: def.name,
        label: def.name,
        description: def.description,
        parameters: def.parameters,
        async execute (_toolCallId, params, signal) {
          if (!ipc) throw new Error('Browser channel unavailable')
          const res = await ipc.call('oriel.call', { toolName: def.name, args: params || {} }, signal)
          return {
            content: [{ type: 'text', text: String(res?.text ?? '') }],
            details: {}
          }
        }
      })
    }
  }
}
