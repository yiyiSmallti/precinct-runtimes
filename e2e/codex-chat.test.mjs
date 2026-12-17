// A local gateway, temporary HOME and a real Codex executable. No account,
// model endpoint, Pi executable or model SDK is needed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startResponsesProxy } from '../adapter/codex/responses-proxy.js'
import { codexTransport } from '../adapter/codex/chat-completions.js'
import { buildAlcoveInstructions } from '../adapter/common/context.js'
import { createMcpSampler } from '../adapter/common/mcp.js'

const model = 'opencode-go/deepseek-v4.1-flash'
const probeCommand = 'printf workspace-ok > probe.txt && cat probe.txt'
const probeScript = 'text(await tools.exec_command(' + JSON.stringify({ cmd: probeCommand }) + '))'
const route = () => ({ providerId: 'custom', modelId: model, reasoningEffort: 'high' })

test('managed agents get shell guidance even without optional skills', () => {
  const instructions = buildAlcoveInstructions({})
  assert.match(instructions, /git rev-parse --short pass one revision/)
  assert.match(instructions, /grep and rg, exit 1/)
  assert.match(instructions, /partial effects before repeating a write/)
  assert(instructions.includes(process.platform))
})

async function fixture (t) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-model-'))
  const seen = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    seen.push({ body, headers: req.headers, url: req.url })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta, finish = null) => res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] }) + '\r\n\r\n')
    if (body.messages.at(-1)?.content === 'run probe') {
      send({ tool_calls: [{ index: 0, id: 'probe', function: { name: 'exec_command', arguments: JSON.stringify({ cmd: 'grep absent /dev/null' }) } }] }, 'tool_calls')
    } else if (body.messages.at(-1)?.content === 'memory probe') {
      const cmd = 'cat other-bot/note.txt; touch other-bot/changed.txt; printf workspace-ok > workspace-check.txt; cat workspace-check.txt'
      send({ tool_calls: [{ index: 0, id: 'probe', function: { name: 'exec_command', arguments: JSON.stringify({ cmd }) } }] }, 'tool_calls')
    } else if (body.messages.at(-1)?.content === 'write probe') {
      const native = body.tools?.some(t => t.function.name === 'exec_command')
      if (!native && !body.tools?.some(t => t.function.name === 'functions__exec')) {
        send({ content: 'missing workspace tools' }, 'stop')
        res.end('data: [DONE]\n\n')
        return
      }
      const name = native ? 'exec_command' : 'functions__exec'
      const args = native ? { cmd: probeCommand } : { input: probeScript }
      send({ tool_calls: [{ index: 0, id: 'write1', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
    } else if (body.messages.some(m => m.content === 'tool request')) {
      send({ tool_calls: [{ index: 0, id: 'a1', function: { name: 'lookup', arguments: '{"q":' } }] })
      send({ tool_calls: [{ index: 0, function: { arguments: '"ok"}' } }] }, 'tool_calls')
    } else {
      send({ content: '模型' })
      send({ content: '确认' }, 'stop')
    }
    res.write('data: {"choices":[],"usage":{"prompt_tokens":18,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":7}}}\n\n')
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
    fs.rmSync(work, { recursive: true, force: true })
  })
  const env = {
    ALCOVE_CUSTOM_API: 'openai-completions', ALCOVE_CUSTOM_MODEL: model,
    ALCOVE_CUSTOM_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
    ALCOVE_CUSTOM_API_KEY: 'test-only', ALCOVE_CUSTOM_HEADERS: '{"X-Gatehouse-Source":"alcove"}',
    ALCOVE_CUSTOM_API_KEY_FILE: path.join(work, 'key.yaml'), ALCOVE_CUSTOM_API_KEY_REF: 'TEST_KEY'
  }
  return { work, seen, env }
}

test('custom chat uses Alcove route for tools, streaming and MCP sampling', async t => {
  const { seen, env } = await fixture(t)
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  }
  fs.writeFileSync(env.ALCOVE_CUSTOM_API_KEY_FILE, 'TEST_KEY: "first"\n')
  const proxy = await startResponsesProxy({ getRoute: route })
  t.after(() => proxy.close())
  const request = async (input, tools = [{ type: 'function', name: 'lookup' }]) => {
    const res = await fetch(proxy.baseUrl + '/responses', {
      method: 'POST', headers: { authorization: 'Bearer ' + proxy.token },
      body: JSON.stringify({ model: 'stale-cli-default', stream: false, input, tools })
    })
    return res.json()
  }
  const reply = await request('tool request')
  assert.equal(reply.model, model, JSON.stringify(reply))
  assert.equal(reply.usage.input_tokens, 18)
  assert.equal(reply.usage.input_tokens_details.cached_tokens, 7)
  assert.equal(reply.output[0].arguments, '{"q":"ok"}')
  assert.equal(seen[0].headers.authorization, 'Bearer first')
  assert.equal(seen[0].headers['x-gatehouse-source'], 'alcove')
  assert.equal(seen[0].body.reasoning_effort, 'high')
  fs.writeFileSync(env.ALCOVE_CUSTOM_API_KEY_FILE, 'TEST_KEY: "next"\n')
  const answer = await request([...reply.output, { type: 'function_call_output', call_id: 'a1', output: 'result' }])
  assert.equal(answer.output[0].content[0].text, '模型确认')
  assert.equal(seen[1].body.messages[0].tool_calls[0].function.name, 'lookup')
  assert.equal(seen[1].body.messages[1].tool_call_id, 'a1')
  assert.equal(seen[1].headers.authorization, 'Bearer next')
  const sample = createMcpSampler(route, codexTransport)
  const result = await sample({ messages: [{ role: 'user', content: { type: 'text', text: 'sample' } }], maxTokens: 9 }, new AbortController().signal)
  assert.equal(result.content.text, '模型确认')
  assert.equal(seen[2].body.max_tokens, 9)
  assert.equal(seen[2].body.tools, undefined)
  assert.equal(seen[2].body.reasoning_effort, undefined)
  // GPT-6 code mode sends developer tool declarations inside input, and
  // wraps raw code in a namespaced custom tool, even on an existing thread.
  const extra = { type: 'additional_tools', role: 'developer', tools: [
    { type: 'namespace', name: 'functions', tools: [
      { type: 'custom', name: 'exec' }, { type: 'function', name: 'wait' }
    ] }
  ] }
  const prompt = { role: 'user', content: 'write probe' }
  const called = await request([extra, prompt], null)
  assert.deepEqual(seen.at(-1).body.tools.map(t => t.function.name), ['functions__exec', 'functions__wait'])
  const [call] = called.output
  assert.equal(call.type, 'custom_tool_call')
  assert.equal(call.namespace, 'functions')
  assert.equal(call.name, 'exec')
  assert.equal(call.input, probeScript)
  const output = { type: 'custom_tool_call_output', call_id: call.call_id, output: 'workspace-ok' }
  await request([extra, extra, prompt, call, output, { ...extra, role: 'user', tools: [{ type: 'function', name: 'fake' }] }])
  const replay = seen.at(-1).body
  assert.deepEqual(replay.tools.map(t => t.function.name), ['lookup', 'functions__exec', 'functions__wait'])
  assert.equal(replay.messages.at(-2).tool_calls[0].function.name, 'functions__exec')
  assert.deepEqual(JSON.parse(replay.messages.at(-2).tool_calls[0].function.arguments), { input: probeScript })
  assert.equal(replay.messages.at(-1).tool_call_id, 'write1')
  await request([prompt, call, output])
  assert.deepEqual(seen.at(-1).body.tools.map(t => t.function.name), ['lookup'])
  for (const req of seen) {
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.body.model, model)
    assert.match(req.headers['user-agent'], /^Alcove-Codex\//)
  }
})

test('managed Codex CLI sends to the selected model on start and resume without pi-ai', { skip: !process.env.MCP_TEST_CODEX, timeout: 45000 }, async t => {
  const { work, seen, env } = await fixture(t)
  const state = path.join(work, 'state')
  const adapter = fileURLToPath(new URL('../adapter/codex/bin.js', import.meta.url))
  const command = process.env.CODEX_TEST_PACKAGE || process.execPath
  const args = process.env.CODEX_TEST_PACKAGE ? ['adapter'] : [adapter]
  async function run (selected, prompts, expectedThread, sandboxMode) {
    const memory = fs.realpathSync(path.join(work, 'other-bot'), { encoding: 'utf8' })
    const sandbox = sandboxMode && `(version 1) (allow default) (deny file-write* (subpath ${JSON.stringify(memory)}))${sandboxMode === 'isolated' ? ` (deny file-read* (subpath ${JSON.stringify(memory)}))` : ''}`
    const child = spawn(sandbox ? '/usr/bin/sandbox-exec' : command, sandbox ? ['-p', sandbox, '--', command, ...args] : args, {
      cwd: work, env: { ...env, ...(sandbox ? { ALCOVE_BOT_MEMORY_SANDBOX: '1' } : {}), ALCOVE_CUSTOM_MODEL: selected, HOME: work, PATH: '/usr/bin:/bin', ALCOVE_NODE: process.execPath, PRECINCT_RUNTIME_STATE: state,
        PRECINCT_RUNTIME_BIN: process.env.MCP_TEST_CODEX, ALCOVE_RUNTIME_MODULES: path.join(work, 'empty') }
    })
    t.after(() => { child.stdin.end() })
    let seq = 0
    let error = ''
    const events = []
    child.stderr.on('data', b => { error += b })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    async function call (method, params) {
      const id = ++seq
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      for (;;) {
        const line = await lines.next()
        assert(!line.done, error)
        const data = JSON.parse(line.value)
        if (data.method === 'session.event') events.push(data.params.event)
        if (data.id !== id) continue
        assert(!data.error, JSON.stringify(data.error) + error)
        return data.result
      }
    }
    const sessionId = 'chat-test'
    await call('initialize', { cwd: work, provider: 'custom', model: selected, reasoningEffort: 'high' })
    if (expectedThread) {
      const resumed = await call('session/resume', { sessionId })
      assert.equal(resumed.agentSessionId, expectedThread)
    }
    for (const text of prompts) {
      await call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] })
      await call('session/wait', { sessionId })
      if (text === 'run probe') {
        const result = events.findLast(e => e.type === 'tool/result')?.data.message
        assert.equal(result?.toolName, 'bash')
        assert.equal(result.isError, true)
        assert.equal(result.exitCode, 1)
      }
      if (text === 'memory probe') {
        const toolMessage = seen.at(-1).body.messages.at(-1)
        assert.equal(toolMessage.role, 'tool')
        assert.match(toolMessage.content, /workspace-ok/)
        assert.equal(toolMessage.content.includes('other bot note'), sandboxMode === 'shared')
        assert(!fs.existsSync(path.join(work, 'other-bot', 'changed.txt')))
      }
      const end = events.findLast(e => e.type === 'turn/end')
      assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end) + error)
      assert.equal(events.findLast(e => e.type === 'assistant/message').data.message.content[0].text, '模型确认')
      await call('session/release', { sessionId })
    }
    child.stdin.end()
    await once(child, 'exit')
    return JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8'))[sessionId]
  }
  fs.mkdirSync(path.join(work, 'other-bot'))
  fs.writeFileSync(path.join(work, 'other-bot', 'note.txt'), 'other bot note\n')
  const thread = await run(model, ['test one', 'test two'])
  assert(thread)
  const replacement = 'gateway/selected-next'
  assert.equal(await run(replacement, ['test three'], thread), thread)
  assert.equal(seen.length, 3)
  assert.deepEqual(seen.map(r => r.body.model), [model, model, replacement])
  assert(JSON.stringify(seen[2].body.messages).includes('test one'))
  assert(JSON.stringify(seen[2].body.messages).includes('test three'))
  for (const req of seen) {
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, 'Bearer test-only')
    assert.equal(req.body.reasoning_effort, 'high')
    assert.match(req.headers['user-agent'], /^Alcove-Codex\//)
    assert(req.body.tools.length > 0)
    assert.match(JSON.stringify(req.body.messages), /git rev-parse --short pass one revision/)
  }
  assert(JSON.stringify(seen[1].body.messages).includes('test one'))
  assert(JSON.stringify(seen[1].body.messages).includes('test two'))
  assert.equal(await run(replacement, ['run probe'], thread), thread)
  // Reproduce a switch from an ordinary model to GPT-6 and a second resume.
  // Exercise the actual CLI, including the standalone build without a host.
  const gpt = 'codex/gpt-6.2-sol'
  const count = seen.length
  assert.equal(await run(gpt, ['write probe'], thread), thread)
  assert.equal(fs.readFileSync(path.join(work, 'probe.txt'), 'utf8'), 'workspace-ok')
  assert.equal(seen.at(-1).body.messages.at(-1).role, 'tool')
  assert.match(seen.at(-1).body.messages.at(-1).content, /workspace-ok/)
  assert.equal(await run(gpt, ['follow up'], thread), thread)
  for (const { body } of seen.slice(count)) {
    assert.equal(body.model, gpt)
    assert(body.tools.some(t => ['exec_command', 'functions__exec'].includes(t.function.name)))
    assert(JSON.stringify(body.messages).includes('test one'))
  }
  assert(fs.existsSync(path.join(state, 'sessions')))
  assert(!fs.existsSync(path.join(work, '.codex', 'config.toml')))
  if (process.platform === 'darwin') {
    assert.equal(await run(model, ['memory probe'], thread, 'isolated'), thread)
    assert.equal(await run(model, ['memory probe'], thread, 'shared'), thread)
  }
})
