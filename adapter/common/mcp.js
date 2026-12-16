import { spawn } from 'node:child_process'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createPiAiRegistry } from './piai.js'
import { resolveLaunch } from './shim.js'

const log = (key, message) => process.stderr.write(`[mcp:${key}] ${message}\n`)
let config
export function readMcpConfig () {
  if (config) return config
  const file = process.env.ALCOVE_MCP_CONFIG
  delete process.env.ALCOVE_MCP_CONFIG
  config = {}
  if (!file) return config
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')).mcpServers
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid mcpServers')
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value.command !== 'string' || !value.command ||
          (value.args !== undefined && (!Array.isArray(value.args) || value.args.some(a => typeof a !== 'string'))) ||
          (value.cwd !== undefined && typeof value.cwd !== 'string') ||
          (value.env !== undefined && (!value.env || typeof value.env !== 'object' || Array.isArray(value.env) || Object.values(value.env).some(v => typeof v !== 'string')))) {
        log(key, 'invalid server configuration; skipped')
        continue
      }
      Object.defineProperty(config, key, { value, enumerable: true })
    }
  } catch { log('config', 'could not read MCP configuration; skipped') }
  return config
}

export function mcpServerEnv (extra = {}) {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.toUpperCase().endsWith('_API_KEY') && !key.toUpperCase().startsWith('ALCOVE_CUSTOM_') && key.toUpperCase() !== 'ALCOVE_MCP_CONFIG')), ...extra }
}

const aborted = () => Object.assign(new Error('MCP call aborted'), { name: 'AbortError' })
// How long a cancelled tools/call may keep running before its connection is retired.
const CANCEL_GRACE = 2000
async function killTree (proc) {
  if (!proc?.pid) return
  if (process.platform === 'win32') {
    await new Promise(resolve => {
      const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
      killer.on('error', resolve)
      killer.on('exit', resolve)
    })
  } else {
    // Servers get their own process group, including grandchildren that outlive them.
    try { process.kill(-proc.pid, 'SIGTERM') } catch {}
    await new Promise(resolve => setTimeout(resolve, 100))
    try { process.kill(-proc.pid, 'SIGKILL') } catch {}
  }
}

class Server {
  constructor (key, spec, sample) {
    this.key = key
    this.spec = spec
    this.sample = sample
    this.pending = new Map()
    this.nextId = 0
    this.dirty = true
    this.tools = []
    this.queue = Promise.resolve()
  }

  send (frame) {
    if (!this.dead && this.proc?.stdin.writable) this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }

  fail () {
    if (this.dead) return
    this.dead = true
    this.active?.abort()
    for (const p of this.pending.values()) p.reject(new Error(`MCP server ${this.key} disconnected`))
    this.pending.clear()
    this.tools = []
    this.dirty = true
    log(this.key, 'server disconnected; skipped')
  }

  // Drop this connection; the next listing or call starts a fresh server.
  retire () {
    const proc = this.proc
    this.fail()
    void killTree(proc)
    this.retired = true
  }

  async start () {
    if (this.dead && this.retired && !this.shutdown) {
      Object.assign(this, { dead: false, retired: false, starting: null, proc: null, dirty: true, tools: [] })
    }
    if (this.starting) return this.starting
    this.starting = (async () => {
      // npm .cmd/.bat shims cannot be spawned directly on Windows.
      const launch = resolveLaunch(this.spec.command)
      const proc = spawn(launch.command, [...launch.args, ...(this.spec.args || [])], {
        cwd: this.spec.cwd, env: mcpServerEnv(this.spec.env),
        stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32'
      })
      this.proc = proc
      // Events from a retired connection must not touch its replacement.
      const fail = () => { if (this.proc === proc) this.fail() }
      proc.on('error', fail)
      proc.on('exit', fail)
      proc.stdin.on('error', fail)
      // Server stderr can contain credentials. Report lifecycle failures ourselves.
      proc.stderr.resume()
      const lines = createInterface({ input: proc.stdout })
      lines.on('line', line => {
        if (this.proc !== proc) return
        let m
        try { m = JSON.parse(line) } catch { log(this.key, 'invalid JSON frame ignored'); return }
        if (!m || typeof m !== 'object' || Array.isArray(m)) { log(this.key, 'non-object frame ignored'); return }
        if (m.method) {
          if (m.id !== undefined) void this.respond(m)
          else if (m.method === 'notifications/tools/list_changed') this.dirty = true
        } else {
          const p = this.pending.get(m.id)
          if (!p) return
          this.pending.delete(m.id)
          if (m.error) p.reject(new Error(m.error.message || 'MCP request failed'))
          else p.resolve(m.result)
        }
      })
      const initialized = await this.request('initialize', {
        protocolVersion: '2025-06-18', capabilities: { sampling: {} },
        clientInfo: { name: 'alcove', version: '0.1.0' }
      })
      if (initialized?.protocolVersion !== '2025-06-18') throw new Error('Unsupported MCP protocol version')
      this.send({ method: 'notifications/initialized' })
    })()
    return this.starting
  }

  // Send a request whose pending entry lives until the server answers or the
  // connection ends, independent of caller-side cancellation.
  issue (method, params) {
    if (this.dead) return { done: Promise.reject(new Error('MCP server unavailable')) }
    const id = ++this.nextId
    const done = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
    this.send({ id, method, params })
    return { id, done }
  }

  // Cancellation is only a request: wait for the server to answer the call,
  // and retire the connection if it does not within the grace period.
  async drain (id, done) {
    this.send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'Session cancelled' } })
    let timer
    const ended = await Promise.race([
      done.then(() => true, () => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), CANCEL_GRACE) })
    ])
    clearTimeout(timer)
    if (!ended) {
      log(this.key, 'cancelled call did not finish; restarting server')
      this.retire()
    }
  }

  request (method, params, signal, timeout = 10000) {
    if (signal?.aborted) return Promise.reject(aborted())
    if (this.dead) return Promise.reject(new Error('MCP server unavailable'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      let timer
      const finish = fn => value => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        this.pending.delete(id)
        fn(value)
      }
      const cancel = () => {
        this.send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'Session cancelled' } })
        finish(reject)(aborted())
      }
      this.pending.set(id, { resolve: finish(resolve), reject: finish(reject) })
      signal?.addEventListener('abort', cancel, { once: true })
      if (timeout) timer = setTimeout(() => {
        if (method !== 'initialize') this.send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'Request timed out' } })
        finish(reject)(new Error(`MCP ${method} timed out`))
      }, timeout)
      this.send({ id, method, params })
    })
  }

  async respond (m) {
    const active = this.active
    try {
      let result
      if (m.method === 'ping') result = {}
      else if (m.method !== 'sampling/createMessage') throw Object.assign(new Error('Unsupported method'), { code: -32601 })
      else if (!active || active.signal.aborted) throw Object.assign(new Error('Sampling requires an in-flight tools/call'), { code: -32600 })
      else result = await this.sample(m.params, active.signal)
      if (active?.signal.aborted) throw aborted()
      this.send({ id: m.id, result })
    } catch (err) {
      this.send({ id: m.id, error: { code: err.code || -32603, message: String(err.message) } })
    }
  }

  async list () {
    if (this.dead && !this.retired) return []
    try {
      await this.start()
      if (!this.dirty) return this.tools
      this.dirty = false
      const tools = []
      const cursors = new Set()
      let cursor
      do {
        const page = await this.request('tools/list', cursor ? { cursor } : {})
        if (!Array.isArray(page?.tools)) throw new Error('Invalid tools/list')
        tools.push(...page.tools)
        cursor = page.nextCursor
        if (cursor && (typeof cursor !== 'string' || cursors.has(cursor))) throw new Error('Invalid pagination cursor')
        cursors.add(cursor)
      } while (cursor)
      this.tools = tools
    } catch {
      log(this.key, 'initialization/tools/list failed; skipped')
      await this.close()
    }
    return this.tools
  }

  call (name, args, signal) {
    // MCP 2025-06-18 has no portable parent request id for sampling. Serialize
    // calls per server so a sampling request has exactly one owning call.
    let drained = Promise.resolve()
    const run = this.queue.then(async () => {
      if (signal?.aborted) throw aborted()
      if (this.dead && this.retired) await this.start()
      const ac = new AbortController()
      const cancel = () => ac.abort()
      signal?.addEventListener('abort', cancel, { once: true })
      this.active = ac
      const { id, done } = this.issue('tools/call', { name, arguments: args })
      done.catch(() => {})
      try {
        if (ac.signal.aborted) throw aborted()
        return await new Promise((resolve, reject) => {
          ac.signal.addEventListener('abort', () => reject(aborted()), { once: true })
          done.then(resolve, reject)
        })
      } catch (err) {
        if (ac.signal.aborted && id !== undefined) drained = this.drain(id, done)
        throw err
      } finally {
        ac.abort()
        signal?.removeEventListener('abort', cancel)
        // Until a cancelled call has really ended, it keeps ownership: its
        // aborted signal makes late sampling fail instead of reaching the next caller.
        void drained.then(() => { if (this.active === ac) this.active = null })
      }
    })
    // Later calls wait for a cancelled call to drain, not just to reject.
    this.queue = run.catch(() => {}).then(() => drained)
    return run
  }

  async close () {
    this.shutdown = true
    this.fail()
    await killTree(this.proc)
  }
}

// Dynamic tool declarations survive Codex thread resume. Keep aliases stable
// across adapter restarts so a removed tool never rebinds to another server.
const nameStores = new Map()
function nameStore (file) {
  if (!file) return { names: new Map(), save () {} }
  if (nameStores.has(file)) return nameStores.get(file)
  let entries = []
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(stored)) entries = stored.filter(e => Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'string' && e[1].length <= 64)
  } catch (err) {
    if (err.code !== 'ENOENT') log('names', 'could not read saved tool aliases')
  }
  const store = {
    names: new Map(entries),
    save () {
      const temp = `${file}.${process.pid}.tmp`
      writeFileSync(temp, JSON.stringify([...this.names]), { mode: 0o600 })
      renameSync(temp, file)
    }
  }
  nameStores.set(file, store)
  return store
}

export class McpClient {
  constructor (servers, { reservedNames = [], namesFile, sample, readOnly = Boolean(process.env.ALCOVE_READ_ONLY) } = {}) {
    this.servers = Object.entries(servers).map(([key, spec]) => new Server(key, spec, sample))
    this.reserved = new Set(reservedNames)
    this.readOnly = readOnly
    this.nameStore = nameStore(namesFile)
    this.names = this.nameStore.names
    // A saved alias may predate a built-in tool that now owns the name (for
    // example Oriel's browser tools). Drop it so the plugin tool gets a new alias.
    let dropped = false
    for (const [identity, name] of this.names) {
      if (this.reserved.has(name)) { this.names.delete(identity); dropped = true }
    }
    if (dropped) this.nameStore.save()
    this.targets = new Map()
  }

  async list () {
    if (this.closed) return []
    if (this.listing) return this.listing
    this.listing = this.refresh()
    try { return await this.listing } finally { this.listing = null }
  }

  async refresh () {
    const lists = await Promise.all(this.servers.map(s => s.list()))
    const used = new Set([...this.reserved, ...this.names.values()])
    const targets = new Map()
    const defs = []
    let addedNames = false
    for (let i = 0; i < lists.length; i++) {
      const server = this.servers[i]
      for (const tool of lists[i]) {
        if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name || (this.readOnly && tool.annotations?.readOnlyHint !== true)) continue
        const identity = JSON.stringify([server.key, tool.name])
        let name = this.names.get(identity)
        if (!name) {
          name = tool.name.slice(0, 64)
          if (used.has(name)) name = `${server.key}__${tool.name}`.slice(0, 64)
          const base = name
          for (let n = 2; used.has(name); n++) {
            const suffix = `_${n}`
            name = base.slice(0, 64 - suffix.length) + suffix
          }
          this.names.set(identity, name)
          addedNames = true
          used.add(name)
        }
        if (targets.has(name)) continue
        targets.set(name, { server, original: tool.name })
        defs.push({ name, description: tool.description || '', inputSchema: tool.inputSchema || { type: 'object', properties: {} } })
      }
    }
    if (addedNames) this.nameStore.save()
    this.targets = targets
    return defs
  }

  has (name) { return this.targets.has(name) }

  async call (name, args, signal) {
    if (this.closed) throw new Error('MCP client closed')
    await this.list()
    if (signal?.aborted) throw aborted()
    const target = this.targets.get(name)
    if (!target) throw new Error(`Unavailable MCP tool: ${name}`)
    const result = await target.server.call(target.original, args, signal)
    const content = (result?.content || []).filter(b => b.type === 'text' || b.type === 'image')
    return { content, isError: Boolean(result?.isError) }
  }

  async close () {
    this.closed = true
    await Promise.all(this.servers.map(s => s.close()))
  }
}

export function createMcpSampler (getRoute, transport = createPiAiRegistry) {
  let registryPromise
  return async (params, signal) => {
    if (!Number.isInteger(params?.maxTokens) || params.maxTokens <= 0 || !Array.isArray(params.messages)) {
      throw Object.assign(new Error('Invalid sampling parameters'), { code: -32602 })
    }
    const messages = params.messages.map(m => {
      if (!['user', 'assistant'].includes(m.role) || m.content?.type !== 'text' || typeof m.content.text !== 'string') {
        throw Object.assign(new Error('Only text sampling messages are supported'), { code: -32602 })
      }
      return {
        role: m.role, content: [{ type: 'text', text: m.content.text }], timestamp: Date.now(),
        ...(m.role === 'assistant' ? {
          stopReason: 'stop',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
        } : {})
      }
    })
    const { providerId, modelId } = getRoute()
    registryPromise ??= transport(providerId)
    const { registry, resolveModel } = await registryPromise
    if (signal.aborted) throw aborted()
    const model = { ...resolveModel(providerId, modelId), reasoning: false }
    for (const message of messages) {
      if (message.role === 'assistant') Object.assign(message, { api: model.api, provider: model.provider, model: model.id })
    }
    let final
    for await (const event of registry.streamSimple(model, {
      systemPrompt: params.systemPrompt, messages
    }, {
      maxTokens: params.maxTokens, signal,
      onPayload (payload) {
        // pi-ai applies provider minimums (Responses: 16). MCP's explicit
        // budget must reach the provider unchanged, even if it is rejected.
        if (model.api === 'openai-responses') payload.max_output_tokens = params.maxTokens
        else if (model.api === 'anthropic-messages') payload.max_tokens = params.maxTokens
        else if (model.api === 'openai-completions') {
          payload[Object.hasOwn(payload, 'max_tokens') ? 'max_tokens' : 'max_completion_tokens'] = params.maxTokens
        }
      }
    })) {
      if (event.type === 'error') throw new Error(event.error?.errorMessage || 'Sampling failed')
      if (event.type === 'done') final = event.message
    }
    if (signal.aborted) throw aborted()
    if (!final) throw new Error('Sampling returned no message')
    return {
      role: 'assistant', model: model.id,
      content: { type: 'text', text: final.content.filter(b => b.type === 'text').map(b => b.text).join('\n') },
      stopReason: final.stopReason === 'length' ? 'maxTokens' : 'endTurn'
    }
  }
}
