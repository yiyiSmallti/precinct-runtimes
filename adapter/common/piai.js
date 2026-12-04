import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const DSML = '｜DSML｜'
const DSML_TAG = /<\/?\s*｜DSML｜/
const DSML_TAGS = /<(\/?)\s*｜DSML｜\s*([A-Za-z_]*)/g
const DSML_PARAM = /<\s*(?:｜DSML｜\s*)?parameter\s+name="([^"]+)"([^>]*)>([\s\S]*?)(?=<\/?\s*(?:｜DSML｜\s*)?(?:parameter|invoke|function_calls)\b|$)/g

export function leakedDsml (value) {
  const open = []
  for (const [, close, raw] of value.matchAll(DSML_TAGS)) {
    const name = raw.startsWith('parameter') ? 'parameter' : raw
    if (close) {
      if (open.at(-1) !== name) return true
      open.pop()
    } else {
      if (name === 'parameter' && !open.includes('invoke')) return true
      open.push(name)
    }
  }
  return false
}

export function repairDsmlArguments (args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  let out
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string' || !value.includes(DSML) || !leakedDsml(value)) continue
    const cut = value.search(DSML_TAG)
    if (cut < 0) continue
    out ??= { ...args }
    out[key] = value.slice(0, cut)
    for (const m of value.slice(cut).matchAll(DSML_PARAM)) {
      const [, name, attrs, raw] = m
      if (name in out) continue
      const text = raw.replace(/\s+$/, '')
      if (/string\s*=\s*"false"/.test(attrs)) {
        try { out[name] = JSON.parse(text); continue } catch {}
      }
      out[name] = text
    }
  }
  return out
}

function locatePiAiDist () {
  const candidates = [
    process.env.ALCOVE_RUNTIME_MODULES && path.join(process.env.ALCOVE_RUNTIME_MODULES, '@earendil-works', 'pi-ai', 'dist'),
    path.join(path.dirname(process.execPath), 'node_modules', '@earendil-works', 'pi-ai', 'dist'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', '@earendil-works', 'pi-ai', 'dist'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent', 'node_modules', '@earendil-works', 'pi-ai', 'dist')
  ].filter(Boolean)
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'index.js'))) return dir
  }
  throw new Error('Cannot locate @earendil-works/pi-ai/dist (ALCOVE_RUNTIME_MODULES unset)')
}

function defaultModelSpec (provider, id, api, baseUrl, contextWindow = 262144, compat = undefined) {
  return {
    id,
    name: id,
    type: 'chat',
    api,
    provider,
    baseUrl,
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 65536,
    ...(compat ? { compat } : {})
  }
}

// The gateway rotates the referenced JSON string in its YAML credentials file.
export function readCustomFileKey () {
  const file = process.env.ALCOVE_CUSTOM_API_KEY_FILE
  const ref = process.env.ALCOVE_CUSTOM_API_KEY_REF || 'PRECINCT_GATEWAY_TOKEN'
  if (!file) return undefined
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z0-9_]+):\s*("(?:[^"\\]|\\.)*")\s*$/)
      if (m && m[1] === ref) {
        try { return JSON.parse(m[2]) } catch { return undefined }
      }
    }
  } catch {}
  return undefined
}

function keyFileAuth () {
  return {
    name: 'Custom API key',
    login: async () => { throw new Error('custom route keys come from the environment') },
    resolve: async ({ ctx }) => {
      const fromFile = readCustomFileKey()
      if (fromFile) return { auth: { apiKey: fromFile }, source: process.env.ALCOVE_CUSTOM_API_KEY_FILE }
      const value = await ctx.env('ALCOVE_CUSTOM_API_KEY')
      if (value) return { auth: { apiKey: value }, source: 'ALCOVE_CUSTOM_API_KEY' }
      return undefined
    }
  }
}

export function customHeaders () {
  try {
    const h = JSON.parse(process.env.ALCOVE_CUSTOM_HEADERS || '{}')
    if (h && typeof h === 'object' && !Array.isArray(h)) return h
  } catch {}
  return undefined
}

export async function createPiAiRegistry () {
  const dist = locatePiAiDist()
  const imp = (rel) => import(pathToFileURL(path.join(dist, rel)).href)
  const piai = await imp('index.js')
  const all = await imp('providers/all.js')
  const { anthropicMessagesApi } = await imp('api/anthropic-messages.lazy.js')
  const { openAICompletionsApi } = await imp('api/openai-completions.lazy.js')
  const { openAIResponsesApi } = await imp('api/openai-responses.lazy.js')

  const anthropicImpl = anthropicMessagesApi()
  const openAICompletionsImpl = openAICompletionsApi()
  const openAIResponsesImpl = openAIResponsesApi()

  const apiByProtocol = {
    'anthropic-messages': anthropicImpl,
    'openai-completions': openAICompletionsImpl,
    'openai-responses': openAIResponsesImpl
  }

  const registry = all.builtinModels({
    credentials: new piai.InMemoryCredentialStore(),
    modelsStore: new piai.InMemoryModelsStore()
  })

  const dsBaseRaw = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/anthropic').replace(/\/+$/, '')
  const dsBase = dsBaseRaw.endsWith('/v1') ? dsBaseRaw.slice(0, -3) : dsBaseRaw
  registry.setProvider(piai.createProvider({
    id: 'deepseek-official',
    name: 'DeepSeek',
    baseUrl: dsBase,
    auth: { apiKey: piai.envApiKeyAuth('DeepSeek API key', ['DEEPSEEK_API_KEY']) },
    models: ['deepseek-v4-flash', 'deepseek-flash', 'deepseek-v4-pro'].map((id) => ({
      ...defaultModelSpec('deepseek-official', id, 'anthropic-messages', dsBase, 1048576),
      thinkingLevelMap: { off: null, minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' }
    })),
    api: anthropicImpl
  }))

  if (!registry.getProvider('qwen-token-plan-cn')) {
    const qwenBase = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    registry.setProvider(piai.createProvider({
      id: 'qwen-token-plan-cn',
      name: 'Qwen Token Plan (China)',
      baseUrl: qwenBase,
      auth: { apiKey: piai.envApiKeyAuth('Qwen Token Plan API key', ['QWEN_TOKEN_PLAN_CN_API_KEY']) },
      models: ['qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus'].map((id) => defaultModelSpec('qwen-token-plan-cn', id, 'openai-completions', qwenBase, 262144)),
      api: openAICompletionsImpl
    }))
  }

  if (process.env.ALCOVE_CUSTOM_BASE_URL && process.env.ALCOVE_CUSTOM_MODEL) {
    const customApi = process.env.ALCOVE_CUSTOM_API || 'openai-completions'
    const impl = apiByProtocol[customApi] || openAICompletionsImpl
    let baseUrl = process.env.ALCOVE_CUSTOM_BASE_URL.replace(/\/+$/, '')
    if (customApi === 'anthropic-messages' && baseUrl.endsWith('/v1')) baseUrl = baseUrl.slice(0, -3)
    const compat = customApi.startsWith('openai-') ? { supportsDeveloperRole: false } : undefined
    registry.setProvider(piai.createProvider({
      id: 'custom',
      name: 'Custom',
      baseUrl,
      auth: { apiKey: keyFileAuth() },
      models: [{ ...defaultModelSpec('custom', process.env.ALCOVE_CUSTOM_MODEL, customApi, baseUrl, 262144, compat), headers: customHeaders() }],
      api: impl
    }))
  }

  let routePatch = {}
  try { routePatch = JSON.parse(process.env.ALCOVE_ROUTE_PATCH || '{}') } catch {}

  function resolveModel (providerId, modelId) {
    const patch = routePatch?.[providerId]
    let model = registry.getModel(providerId, modelId)
    if (!model) {
      const prov = registry.getProvider(providerId)
      if (!prov) throw new Error(`Unknown model provider: ${providerId}`)
      const existing = prov.getModels()[0]
      const api = existing?.api || (providerId === 'anthropic' || providerId === 'deepseek-official' ? 'anthropic-messages' : 'openai-completions')
      const baseUrl = prov.baseUrl || existing?.baseUrl || ''
      model = defaultModelSpec(providerId, modelId, api, baseUrl, 262144, patch?.compat)
      const impl = apiByProtocol[api] || openAICompletionsImpl
      registry.setProvider(piai.createProvider({
        id: providerId,
        name: prov.name || providerId,
        baseUrl,
        auth: prov.auth,
        models: [...prov.getModels(), model],
        api: impl
      }))
      model = registry.getModel(providerId, modelId) || model
    }
    if (patch) {
      const over = patch.modelOverrides?.[modelId]
      const listed = Array.isArray(patch.models) ? patch.models.find((m) => m.id === modelId) : undefined
      const windowOverride = over?.contextWindow || listed?.contextWindow
      if (windowOverride || patch.compat) {
        model = {
          ...model,
          ...(windowOverride ? { contextWindow: windowOverride } : {}),
          ...(patch.compat ? { compat: { ...model.compat, ...patch.compat } } : {})
        }
      }
    }
    // Match the managed runtimes' provider endpoint overrides for sampling too.
    const envBase = providerId === 'openai' ? process.env.OPENAI_BASE_URL
      : providerId === 'anthropic' ? process.env.ANTHROPIC_BASE_URL : undefined
    if (envBase) {
      let baseUrl = envBase.replace(/\/+$/, '')
      if (model.api === 'anthropic-messages') baseUrl = baseUrl.replace(/\/v1$/, '')
      model = { ...model, baseUrl }
    }
    return model
  }

  return { piai, registry, resolveModel }
}
