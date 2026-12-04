// e2e: plugin MCP through the adapter protocol, child runtime and stdio servers.
// Failure modes (written before implementation):
// 1. Config rereads or inherited credentials leak to children; cwd/env are lost.
// 2. A missing/crashed/hung server blocks other servers or session startup.
// 3. Pagination, clashes/truncation, list_changed or resume remap tool identities.
// 4. Read-only exposes unannotated/writing tools; child agents inherit MCP access.
// 5. Text/image/isError results are dropped or converted into successful calls.
// 6. Sampling runs outside a call, uses the wrong session/route, tools or thinking,
//    ignores maxTokens/systemPrompt/messages, or continues after cancellation.
// 7. Cancel does not notify the server; shutdown leaves server descendants alive.
// 8. Concurrent sessions or calls misattribute sampling, replies or cancellation.
// Run: node e2e/mcp.test.mjs (report: e2e/report/mcp.md).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Report, repoRoot, tmpdir } from './harness.mjs'

const report = new Report('Plugin MCP adapter end-to-end', 'mcp.md')
const work = tmpdir('alcove-mcp-e2e-')
const fixture = path.join(repoRoot, 'e2e/fixtures/plugin-mcp.mjs')
const modules = process.env.MCP_TEST_MODULES || '/tmp/piai-fixture/node_modules'
function executable (name) {
  const override = process.env[`MCP_TEST_${name.toUpperCase()}`]
  if (override) return override
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']) {
      const candidate = path.join(dir, name + ext)
      if (fs.existsSync(candidate)) return candidate
    }
  }
  throw new Error(`Set MCP_TEST_${name.toUpperCase()} to the real ${name} binary`)
}
const binaries = { pi: executable('pi'), codex: executable('codex') }
const seen = []
const samplingSockets = new Set()
const modelServer = http.createServer(async (req, res) => {
  if (req.method === 'GET') { res.end(JSON.stringify({ data: [] })); return }
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  seen.push({ ...body, testPath: req.url })
  const messages = (body.messages || body.input || []).map(m => m.type === 'function_call_output' ? { role: 'tool', content: m.output } : m)
  const lastUser = messages.findLast(m => m.role === 'user')
  const value = typeof lastUser?.content === 'string' ? lastUser.content : (lastUser?.content || []).filter(b => b.type === 'text' || b.type === 'input_text').map(b => b.text).join('\n')
  if (value === 'SAMPLE_SLOW') {
    samplingSockets.add(res)
    res.on('close', () => samplingSockets.delete(res))
    return
  }
  const desired = /RUN_TOOL:([\w-]+)/.exec(value)?.[1]
  const last = messages.at(-1)
  const call = desired && last?.role !== 'tool' && !messages.slice(messages.lastIndexOf(lastUser) + 1).some(m => m.role === 'tool')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const answer = value === 'SAMPLE_TEXT' ? 'sample answer' : 'finished'
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  if (req.url.includes('/responses')) {
    const id = `response_${seen.length}`
    const response = { id, object: 'response', model: body.model, status: 'in_progress', output: [] }
    event('response.created', { response })
    const item = call
      ? { id: `fc_${seen.length}`, type: 'function_call', name: desired, call_id: `call_${seen.length}`, arguments: '{}', status: 'completed' }
      : { id: `msg_${seen.length}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer, annotations: [] }] }
    event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', ...(call ? { arguments: '' } : { content: [] }) } })
    if (call) {
      event('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: '{}' })
      event('response.function_call_arguments.done', { item_id: item.id, output_index: 0, arguments: '{}' })
    } else {
      event('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
      event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: answer })
      event('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: answer })
    }
    event('response.output_item.done', { output_index: 0, item })
    event('response.completed', { response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } })
    res.end()
    return
  }
  if (req.url.includes('/messages')) {
    event('message_start', { message: { id: `msg_${seen.length}`, type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 5, output_tokens: 0 } } })
    event('content_block_start', { index: 0, content_block: call ? { type: 'tool_use', id: `call_${seen.length}`, name: desired, input: {} } : { type: 'text', text: '' } })
    event('content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: '{}' } : { type: 'text_delta', text: answer } })
    event('content_block_stop', { index: 0 })
    event('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })
    event('message_stop', {})
    res.end()
    return
  }
  const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'fixture-response', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } } : {}) })}\n\n`
  if (call) {
    res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${seen.length}`, type: 'function', function: { name: desired, arguments: '{}' } }] }, null))
    res.write(chunk({}, 'tool_calls'))
  } else {
    res.write(chunk({ role: 'assistant', content: value === 'SAMPLE_TEXT' ? 'sample answer' : 'finished' }, null))
    res.write(chunk({}, 'stop'))
  }
  res.end('data: [DONE]\n\n')
})
await new Promise(resolve => modelServer.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${modelServer.address().port}/v1`

function waitFor (fn, ms = 20000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      try { if (fn()) { resolve(); return } } catch {}
      if (Date.now() - start > ms) { reject(new Error('waitFor timeout')); return }
      setTimeout(tick, 30)
    }
    tick()
  })
}
function records (file) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] }
}
function live (pid) { try { process.kill(pid, 0); return true } catch { return false } }
async function driver (runtime, readOnly = false, overrides = {}, options = {}) {
  const dir = options.dir || fs.mkdtempSync(path.join(work, runtime + '-'))
  const log = path.join(dir, 'mcp.jsonl')
  const config = path.join(dir, 'mcp.json')
  const server = key => ({ command: process.execPath, args: [fixture], cwd: dir,
    env: { MCP_TEST_LOG: log, MCP_TEST_KEY: key, MCP_TEST_CATALOG: path.join(dir, `${key}.catalog`), EXPLICIT_API_KEY: 'explicit-test', ALCOVE_WORKSPACE_ID: 'test-workspace' } })
  const servers = { first: server('first'), second: server('second'), broken: { command: path.join(dir, 'missing') } }
  if (options.skipFirstRead) servers.first.env.MCP_TEST_SKIP_READ = '1'
  if (options.hung) servers.hung = { ...server('hung'), env: { ...server('hung').env, MCP_TEST_HANG: '1' } }
  fs.writeFileSync(config, options.malformed ? '{bad json' : JSON.stringify({ mcpServers: servers }))
  const sock = path.join(dir, 'bridge.sock')
  let bridgeSocket
  let bridgeBuf = ''
  const bridgeReplies = new Map()
  const bridge = net.createServer(s => {
    bridgeSocket = s
    s.setEncoding('utf8')
    s.on('data', chunk => {
      bridgeBuf += chunk
      let index
      while ((index = bridgeBuf.indexOf('\n')) >= 0) {
        const m = JSON.parse(bridgeBuf.slice(0, index)); bridgeBuf = bridgeBuf.slice(index + 1)
        if (m.method && m.id !== undefined) s.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\n')
        else if (bridgeReplies.has(m.id)) { bridgeReplies.get(m.id)(m.result); bridgeReplies.delete(m.id) }
      }
    })
  })
  await new Promise(resolve => bridge.listen(sock, resolve))
  const env = { ...process.env, PRECINCT_RUNTIME_BIN: binaries[runtime], PRECINCT_RUNTIME_STATE: path.join(dir, 'state'),
    ALCOVE_RUNTIME_MODULES: modules, ALCOVE_MCP_CONFIG: config, ALCOVE_CUSTOM_API: 'openai-completions',
    ALCOVE_CUSTOM_BASE_URL: baseUrl, ALCOVE_CUSTOM_MODEL: 'mcp-test-model', ALCOVE_CUSTOM_API_KEY: 'test-key',
    Mixed_Api_Key: 'synthetic-mixed', alcove_custom_private: 'synthetic-custom',
    OPENAI_API_KEY: 'must-not-leak', ALCOVE_BRIDGE_HOST: sock, ALCOVE_BRIDGE_HOST_TOKEN: 'fixture-bridge',
    ALCOVE_READ_ONLY: readOnly ? '1' : '', ...overrides }
  delete env.ALCOVE_CUSTOM_API_KEY_FILE
  delete env.ALCOVE_CUSTOM_HEADERS
  delete env.ALCOVE_ORIEL_HOST
  delete env.ALCOVE_ORIEL_HOST_TOKEN
  const child = spawn(process.execPath, [path.join(repoRoot, `adapter/${runtime}/bin.js`)], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const events = []
  let stderr = ''
  child.stderr.on('data', b => { stderr += b })
  let buf = '', seq = 0
  const pending = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buf += chunk
    let index
    while ((index = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, index)); buf = buf.slice(index + 1)
      if (m.method === 'session.event') events.push(m.params)
      else if (pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id)
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)
      }
    }
  })
  function call (method, params = {}, ms = 30000) {
    const id = ++seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout; ${stderr.slice(-1500)}`)) }, ms)
      pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v) }, reject: e => { clearTimeout(timer); reject(e) } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  return { child, dir, log, config, events, call, stderr: () => stderr,
    async prompt (tool, sid = 's1') {
      await call('session/prompt', { sessionId: sid, contentBlocks: [{ type: 'text', text: tool ? `RUN_TOOL:${tool}` : 'list tools' }] })
      await call('session/wait', { sessionId: sid })
      const end = events.findLast(x => x.sessionId === sid && x.event.type === 'turn/end')
      assert.equal(end?.event.data.reason.kind, 'completed', JSON.stringify(end) + stderr.slice(-1000))
    },
    cancel (sid = 's1') {
      return new Promise(resolve => { bridgeReplies.set('cancel', resolve); bridgeSocket.write(JSON.stringify({ jsonrpc: '2.0', id: 'cancel', method: 'session.cancel', params: { sessionId: sid } }) + '\n') })
    },
    async close () {
      await call('shutdown').catch(() => {})
      if (child.exitCode === null) await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 2000))])
      if (child.exitCode === null) child.kill('SIGKILL')
      bridgeSocket?.destroy()
      bridge.close()
      fs.writeFileSync(path.join(dir, 'stderr.log'), stderr)
      fs.writeFileSync(path.join(dir, 'events.json'), JSON.stringify(events, null, 2))
    }
  }
}
const toolNames = request => (request.tools || []).map(t => t.function?.name || t.name)
async function step (name, fn) {
  try { await fn(); report.step(name, null) } catch (e) { report.step(name, e) }
}
for (const runtime of ['pi', 'codex']) {
  let d
  await step(`${runtime}: lazy startup, configuration snapshot, pagination, naming, isolated env/cwd`, async () => {
    d = await driver(runtime)
    await d.call('initialize', { cwd: d.dir, provider: 'custom', model: 'mcp-test-model' })
    assert.equal(records(d.log).length, 0)
    fs.writeFileSync(d.config, '{invalid replacement: must not reread')
    await d.prompt('read_only')
    const logs = records(d.log)
    const starts = logs.filter(x => x.event === 'start')
    assert.equal(starts.length, 2)
    assert(starts.every(x => x.clean && x.cwd === fs.realpathSync(d.dir) && x.explicit === 'explicit-test' && x.workspace === 'test-workspace'))
    const init = logs.find(x => x.method === 'initialize')
    assert.equal(init.params.protocolVersion, '2025-06-18')
    assert.deepEqual(init.params.capabilities, { sampling: {} })
    assert(logs.some(x => x.method === 'tools/list' && x.params.cursor === 'page-2'))
    assert(logs.some(x => x.id === 'idle-sampling' && x.error?.code === -32600))
    const names = toolNames(seen.findLast(x => x.tools?.length))
    for (const n of ['read_only', 'second__read_only', 'sampling_tool', 'write_tool', 'unannotated']) assert(names.includes(n), `${n} missing from ${names}`)
    assert.equal(new Set(names).size, names.length)
    assert(names.every(n => n.length <= 64))
    if (runtime === 'pi') assert(names.includes('first__read'))
    assert(d.stderr().includes('[mcp:broken]'))
    assert(d.stderr().includes('non-object frame ignored'))
    if (runtime === 'codex') {
      const config = fs.readFileSync(path.join(d.dir, 'state/config.toml'), 'utf8')
      assert(!config.includes('mcp_servers'))
    }
  })
  if (!d) continue
  await step(`${runtime}: text blocks and sampling use session model/route without tools or reasoning`, async () => {
    const result = d.events.findLast(x => x.event.type === 'tool/result')?.event.data.message
    assert(result?.content.some(b => b.text.includes('second text block')))
    await d.prompt('sampling_tool')
    const req = seen.findLast(x => JSON.stringify(x.messages).includes('SAMPLE_TEXT'))
    assert(req, 'no sampling request')
    assert.equal(req.model, 'mcp-test-model')
    assert.equal(req.max_tokens ?? req.max_completion_tokens, 17)
    assert(!req.tools?.length)
    assert(!req.reasoning_effort && !req.thinking)
    assert(req.messages.some(m => m.role === 'system' && m.content === 'sampling system preserved'))
    const logs = records(d.log)
    assert(logs.some(x => x.result?.content?.text === 'sample answer' && x.result?.model === 'mcp-test-model'))
  })
  await step(`${runtime}: images reach model and isError remains failure`, async () => {
    const start = seen.length
    await d.prompt('image_tool')
    assert(seen.slice(start).some(x => JSON.stringify(x.messages).includes('data:image/png;base64,')), 'image absent from model request')
    await d.prompt('error_tool')
    assert.equal(d.events.findLast(x => x.event.type === 'tool/result')?.event.data.message.isError, true)
  })
  await step(`${runtime}: list_changed refreshes catalogue${runtime === 'codex' ? ' (new declarations at next session)' : ''}`, async () => {
    await d.prompt('change_tools')
    const before = records(d.log).filter(x => x.method === 'tools/list').length
    await d.prompt()
    assert(records(d.log).filter(x => x.method === 'tools/list').length >= before)
    if (runtime === 'pi') {
      const names = toolNames(seen.findLast(x => x.tools?.length))
      assert(names.includes('added_tool'))
      assert(!names.includes('removed_tool'))
      assert(names.includes('second__read_only'))
    } else {
      // Codex 0.173.0 only accepts dynamicTools at thread/start. The live
      // catalogue is refreshed/revoked now; new declarations need a new session.
      await d.prompt('removed_tool')
      assert.equal(d.events.findLast(x => x.event.type === 'tool/result')?.event.data.message.isError, true)
      await d.prompt(null, 's2')
      assert(toolNames(seen.findLast(x => x.tools?.length)).includes('added_tool'))
    }
  })
  await step(`${runtime}: cancellation reaches MCP and aborts sampling HTTP`, async () => {
    const firstStarts = () => records(d.log).filter(x => x.event === 'start' && x.key === 'first').length
    const startsBefore = firstStarts()
    await d.call('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: 'RUN_TOOL:slow_tool' }] })
    await waitFor(() => records(d.log).some(x => x.method === 'tools/call' && x.params.name === 'slow_tool'))
    assert.equal((await d.cancel()).cancelled, true)
    await d.call('session/wait', { sessionId: 's1' })
    await waitFor(() => records(d.log).some(x => x.method === 'notifications/cancelled'))
    await d.call('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: 'RUN_TOOL:sample_slow' }] })
    await waitFor(() => samplingSockets.size > 0)
    assert.equal((await d.cancel()).cancelled, true)
    await d.call('session/wait', { sessionId: 's1' })
    await waitFor(() => samplingSockets.size === 0)
    // slow_tool never answers after cancellation, so its server was restarted.
    assert.equal(firstStarts(), startsBefore + 1)
  })
  await step(`${runtime}: a cancelled call that keeps running cannot sample for the next caller`, async () => {
    const before = seen.length
    await d.call('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: 'RUN_TOOL:late_sample' }] })
    await waitFor(() => records(d.log).some(x => x.method === 'tools/call' && x.params.name === 'late_sample'))
    assert.equal((await d.cancel()).cancelled, true)
    await d.call('session/wait', { sessionId: 's1' })
    await d.prompt('sampling_tool')
    await waitFor(() => records(d.log).some(x => x.id === 'late-sampling' && !x.method))
    assert.equal(records(d.log).find(x => x.id === 'late-sampling' && !x.method).error?.code, -32600)
    assert(!seen.slice(before).some(x => JSON.stringify(x.messages).includes('SAMPLE_LATE')), 'late sampling reached the model')
    assert(d.events.findLast(x => x.event.type === 'tool/result')?.event.data.message.content.some(b => b.text.includes('sample answer')))
  })
  await step(`${runtime}: overlapping sessions keep sampling and cancellation isolated`, async () => {
    await d.call('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: 'RUN_TOOL:sample_slow' }] })
    await waitFor(() => samplingSockets.size > 0)
    await d.prompt('sampling_tool', 'parallel')
    assert(samplingSockets.size > 0, 'another session cancelled the first sample')
    const result = d.events.findLast(x => x.sessionId === 'parallel' && x.event.type === 'tool/result')?.event.data.message
    assert(result.content.some(b => b.text.includes('sample answer')))
    await d.cancel()
    await d.call('session/wait', { sessionId: 's1' })
    await waitFor(() => samplingSockets.size === 0)
  })
  await step(`${runtime}: a crashed server fails its tool, other servers still run`, async () => {
    await d.prompt('crash_tool')
    assert.equal(d.events.findLast(x => x.event.type === 'tool/result')?.event.data.message.isError, true)
    await d.prompt('second__read_only')
    assert(d.events.findLast(x => x.event.type === 'tool/result')?.event.data.message.content.some(b => b.text.includes('second:read_only')))
  })
  await step(`${runtime}: shutdown kills servers and descendants`, async () => {
    const pids = records(d.log).filter(x => x.event === 'start' || x.event === 'descendant').map(x => x.pid)
    await d.close()
    await waitFor(() => pids.every(pid => !live(pid)), 5000)
  })
  await step(`${runtime}: read-only exposes only explicitly readOnlyHint tools`, async () => {
    const ro = await driver(runtime, true)
    try {
      await ro.call('initialize', { cwd: ro.dir, provider: 'custom', model: 'mcp-test-model' })
      await ro.prompt()
      const names = toolNames(seen.findLast(x => x.tools?.length))
      assert(names.includes('read_only'))
      assert(!names.some(n => /write_tool|unannotated/.test(n)))
      await ro.prompt('write_tool')
      assert(!records(ro.log).some(x => x.method === 'tools/call' && x.params.name === 'write_tool'), 'forced write tool reached server')
    } finally { await ro.close() }
  })
  await step(`${runtime}: resume preserves collision aliases after a server removes a tool`, async () => {
    const first = await driver(runtime)
    try {
      await first.call('initialize', { cwd: first.dir, provider: 'custom', model: 'mcp-test-model' })
      await first.prompt('second__read_only')
    } finally { await first.close() }
    const resumed = await driver(runtime, false, {}, { dir: first.dir, skipFirstRead: true })
    try {
      await resumed.call('initialize', { cwd: resumed.dir, provider: 'custom', model: 'mcp-test-model' })
      await resumed.call('session/resume', { sessionId: 's1' })
      await resumed.prompt('second__read_only')
      const result = resumed.events.findLast(x => x.event.type === 'tool/result')?.event.data.message
      assert.equal(result?.isError, false, JSON.stringify(result))
      assert(result.content.some(b => b.text.includes('second:read_only')))
    } finally { await resumed.close() }
  })
  for (const route of [
    { name: 'custom Responses', provider: 'custom', model: 'mcp-test-model', env: { ALCOVE_CUSTOM_API: 'openai-responses' } },
    { name: 'custom Anthropic', provider: 'custom', model: 'mcp-test-model', env: { ALCOVE_CUSTOM_API: 'anthropic-messages' } },
    { name: 'OpenAI endpoint override', provider: 'openai', model: 'gpt-4.1', env: { OPENAI_BASE_URL: baseUrl + '/openai' } },
    { name: 'Anthropic endpoint override', provider: 'anthropic', model: 'claude-sonnet-4-5', env: { ANTHROPIC_BASE_URL: baseUrl + '/anthropic', ANTHROPIC_API_KEY: 'synthetic-test' } },
    { name: 'DeepSeek endpoint', provider: 'deepseek-official', model: 'deepseek-v4-flash', env: { DEEPSEEK_BASE_URL: baseUrl + '/deepseek', DEEPSEEK_API_KEY: 'synthetic-test' } }
  ]) {
    await step(`${runtime}: sampling preserves ${route.name} route and token budget`, async () => {
      const routed = await driver(runtime, false, route.env)
      const index = seen.length
      try {
        await routed.call('initialize', { cwd: routed.dir, provider: route.provider, model: route.model })
        await routed.prompt('sampling_tool')
        const sample = seen.slice(index).find(x => (x.max_tokens ?? x.max_completion_tokens ?? x.max_output_tokens) === 17)
        assert(sample, 'no sampling HTTP request with maxTokens=17')
        assert.equal(sample.model, route.model)
        assert(!sample.tools?.length && !sample.reasoning && !sample.reasoning_effort && !sample.thinking)
        assert(JSON.stringify(sample).includes('sampling system preserved'))
        assert(JSON.stringify(sample).includes('SAMPLE_TEXT'))
        if (route.provider !== 'custom') assert(sample.testPath.includes(route.provider === 'deepseek-official' ? 'deepseek' : route.provider))
        const result = routed.events.findLast(x => x.event.type === 'tool/result')?.event.data.message
        assert.equal(result?.isError, false, JSON.stringify(result))
        assert(result.content.some(b => b.text.includes('sample answer')))
        assert(JSON.stringify(sample).includes('sampling prior assistant'))
        const nextIndex = seen.length
        await routed.prompt('sample_one')
        const one = seen.slice(nextIndex).find(x => (x.max_tokens ?? x.max_completion_tokens ?? x.max_output_tokens) === 1)
        assert(one, 'sampling maxTokens=1 was silently increased')
      } finally { await routed.close() }
    })
  }
  await step(`${runtime}: hung initialization is bounded; healthy servers remain usable`, async () => {
    const hung = await driver(runtime, false, {}, { hung: true })
    try {
      await hung.call('initialize', { cwd: hung.dir, provider: 'custom', model: 'mcp-test-model' })
      await hung.prompt('read_only')
      assert(hung.stderr().includes('[mcp:hung]'))
      const start = records(hung.log).find(x => x.event === 'start' && x.key === 'hung')
      assert(start && !live(start.pid), 'hung server survived initialization timeout')
    } finally { await hung.close() }
  })
  await step(`${runtime}: malformed configuration is logged and session still completes`, async () => {
    const invalid = await driver(runtime, false, {}, { malformed: true })
    try {
      await invalid.call('initialize', { cwd: invalid.dir, provider: 'custom', model: 'mcp-test-model' })
      await invalid.prompt()
      assert.equal(records(invalid.log).length, 0)
      assert(invalid.stderr().includes('[mcp:config]'))
    } finally { await invalid.close() }
  })
}
fs.writeFileSync(path.join(work, 'model-requests.json'), JSON.stringify(seen, null, 2))
modelServer.closeAllConnections()
modelServer.close()
report.write(`node ${process.version} · ${process.platform}/${process.arch}\n\nReal pi/codex, local fake model HTTP server, real stdio MCP fixture.\nEvidence directory: ${work}\nRun: node e2e/mcp.test.mjs`)
process.exitCode = report.failures ? 1 : 0
