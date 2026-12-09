// e2e: @precinct/claude-code adapter (M6 block 4 B4). Failure modes:
//  1. the permission channel ever falls back to allow — socket down,
//     bridge down, bad token, cancellation must all deny.
//  2. managed mode leaks into native (SOUL/model flag/CLAUDE_CONFIG_DIR)
//     or native leaves residue in the user's home.
//  3. resume mapping lost across adapter restart — a continued session
//     spawns a fresh claude without --resume and loses the context.
//  4. read-only sessions still let Edit/Write/Bash through.
//  5. the messages converter serves requests without the bearer or binds
//     beyond loopback.
//  6. plugin MCP overwrites alcove, loses server names/argv/cwd/env, leaks
//     inherited credentials, or leaves its private launch config behind.
//  7. replacing the Claude process re-reads the host config, or managed
//     read-only/native mode loads Alcove plugins.
//  9. a hand-over (ADR 0011/0014): session/resume with agentSessionId runs
//     another claude session than the one handed, keeps the old process
//     alive next to the new one, or does not say which it runs;
//     session/release leaves the claude process running while the user
//     resumes the session in a terminal; another Alcove session holding the
//     same claude session keeps its process (two processes write one
//     conversation), or loses it while at work.
//  8. a Claude session exposing plugin tools can start or resume a subagent,
//     fork a skill, or start a workflow that inherits those tools, or these
//     paths are disabled in sessions without plugin tools.
// Run: node e2e/claude-code.test.mjs   (report: e2e/report/claude-code.md)
// CLAUDE_ADAPTER points at another adapter/claude-code/bin.js (to compare with main).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import http from 'node:http'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Report, tmpdir, writeNodeCommand } from './harness.mjs'

const report = new Report('claude-code 适配器', 'claude-code.md')
const adapter = process.env.CLAUDE_ADAPTER || path.join(process.cwd(), 'adapter', 'claude-code', 'bin.js')
const fakeClaudeSrc = path.join(process.cwd(), 'e2e', 'fixtures', 'fake-claude.mjs')

// ---- fake bridge: unix socket speaking alcove-bridge/1 -------------------
const sockPath = (dir, name) => process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-${name}` : path.join(dir, name)

function fakeBridge (socketPath, { outcome = 'allowed-once', drop = false, seen, onAsk, onCancel, onHello } = {}) {
  const server = net.createServer((socket) => {
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (!line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.method === 'host.hello') {
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n')
          onHello?.(socket)
        } else if (msg.method === 'approval.ask') {
          seen?.push(msg.params)
          if (onAsk) { onAsk(msg, socket); continue }
          if (drop) continue // never answer: simulates a stuck bridge
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { outcome } }) + '\n')
        } else if (msg.method === 'request.cancel') {
          onCancel?.(msg.params.requestId)
        }
      }
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve(server))
  })
}

// ---- adapter driver ------------------------------------------------------
function driveAdapter ({ env = {}, args = [] } = {}) {
  const child = spawn(process.execPath, [adapter, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const events = []
  const statuses = []
  let buf = ''
  let nextId = 0
  const pending = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.method === 'session.event') events.push(msg.params)
      else if (msg.method === 'session.status') statuses.push(msg.params)
      else if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }))
        else p.resolve(msg.result)
      }
    }
  })
  let errBuf = ''
  child.stderr.on('data', (d) => { errBuf += String(d) })
  return {
    child,
    events,
    statuses,
    stderr: () => errBuf,
    call (method, params) {
      return this.together([method, params])[0]
    },
    // together sends several requests in one write, as one stdin chunk.
    together (...reqs) {
      let out = ''
      const answers = reqs.map(([method, params]) => {
        const id = ++nextId
        out += JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
        return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
      })
      child.stdin.write(out)
      return answers
    },
    kill () { try { child.kill() } catch {} }
  }
}

function installFakeClaude (dir, behavior = 'perm') {
  const target = path.join(dir, process.platform === 'win32' ? 'claude.cmd' : 'claude')
  if (process.platform === 'win32') {
    fs.writeFileSync(target, `@node "${fakeClaudeSrc}" %*\r\n`)
  } else {
    fs.writeFileSync(target, `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeSrc}" "$@"\n`, { mode: 0o755 })
  }
  return target
}

function readLog (logPath) {
  if (!fs.existsSync(logPath)) return []
  return fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
}

async function runTurnScenario (name, { outcome, drop, readOnly = false, native = false, behavior = 'perm', bridgeOff = false, extraEnv = {}, prompt = 'hello', permission = '' }) {
  const work = tmpdir('claude-e2e-')
  const binDir = path.join(work, 'bin')
  fs.mkdirSync(binDir)
  const claudeBin = installFakeClaude(binDir, behavior)
  const logPath = path.join(work, 'claude-log.jsonl')
  const stateDir = path.join(work, 'state')
  const bridgePath = sockPath(work, 'bridge.sock')
  const seen = []
  let bridge
  if (!bridgeOff) bridge = await fakeBridge(bridgePath, { outcome, drop, seen })
  const env = {
    PRECINCT_RUNTIME_BIN: claudeBin,
    PRECINCT_RUNTIME_STATE: stateDir,
    PRECINCT_RUNTIME_DATA_DIR: work,
    FAKE_CLAUDE_LOG: logPath,
    FAKE_CLAUDE_BEHAVIOR: behavior,
    ALCOVE_SOUL_FILE: path.join(work, 'soul.md'),
    ALCOVE_PERSONAL_HOME: path.join(work, 'personal')
  }
  fs.writeFileSync(env.ALCOVE_SOUL_FILE, 'soul-text')
  if (!bridgeOff) {
    env.ALCOVE_BRIDGE_HOST = bridgePath
    env.ALCOVE_BRIDGE_HOST_TOKEN = 'tok'
  }
  if (readOnly) env.ALCOVE_READ_ONLY = '1'
  Object.assign(env, typeof extraEnv === 'function' ? extraEnv(work) : extraEnv)
  if (permission) env.ALCOVE_PERMISSION = permission
  const drv = driveAdapter({ env, args: native ? ['--native'] : [] })
  let err = null
  try {
    await drv.call('initialize', { cwd: work, provider: 'anthropic', model: 'claude-test' })
    await drv.call('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: prompt }] })
    await drv.call('session/wait', { sessionId: 's1' })
    // let the close/result settle
    await new Promise((r) => setTimeout(r, 300))
    const entries = readLog(logPath)
    const decision = entries.find((e) => e.kind === 'decision')?.decision
    return { work, drv, entries, decision, seen, env, stateDir, logPath, err: null }
  } catch (e) {
    return { work, drv, entries: readLog(logPath), decision: null, seen, env, stateDir, logPath, err: e }
  } finally {
    void bridge
  }
}

function cleanup (res, bridge) {
  res?.drv?.kill()
  try { bridge?.close() } catch {}
}

// --- 1. allow -------------------------------------------------------------
{
  const res = await runTurnScenario('allow', { outcome: 'allowed-once' })
  let err = res.err
  try {
    if (!err) {
      if (res.decision?.behavior !== 'allow') throw new Error(`decision ${JSON.stringify(res.decision)}`)
      const types = res.drv.events.map((e) => e.event.type)
      if (!types.includes('tool/result')) throw new Error('no tool/result event: ' + types)
      if (!types.includes('turn/end')) throw new Error('no turn/end')
      if (res.seen.length !== 1) throw new Error(`bridge saw ${res.seen.length} asks`)
      if (res.seen[0].toolName !== 'bash') throw new Error(`toolName ${res.seen[0].toolName}`)
    }
  } catch (e) { err = e }
  report.step('允许：桥 allowed-once → MCP 收到 allow，工具结果进事件流', err, JSON.stringify(res.decision || {}))
  cleanup(res)
}

// --- 2. deny --------------------------------------------------------------
{
  const res = await runTurnScenario('deny', { outcome: 'rejected' })
  let err = res.err
  try {
    if (!err && res.decision?.behavior !== 'deny') throw new Error(`decision ${JSON.stringify(res.decision)}`)
  } catch (e) { err = e }
  report.step('拒绝：桥 rejected → MCP 收到 deny', err, JSON.stringify(res.decision || {}))
  cleanup(res)
}

// --- 3. bridge down → deny -------------------------------------------------
{
  const res = await runTurnScenario('bridge-off', { bridgeOff: true })
  let err = res.err
  try {
    if (!err && res.decision?.behavior !== 'deny') throw new Error(`decision ${JSON.stringify(res.decision)}`)
    if (!err && res.seen.length !== 0) throw new Error('bridge saw asks while down')
  } catch (e) { err = e }
  report.step('桥不可达：MCP 立刻 deny（绝不回落 allow）', err, JSON.stringify(res.decision || {}))
  cleanup(res)
}

// --- 3b. permission tiers (ADR 0018) --------------------------------------
{
  const full = await runTurnScenario('full', { outcome: 'allowed-once', permission: 'full' })
  const ask = await runTurnScenario('ask', { outcome: 'allowed-once', permission: 'ask' })
  let err = full.err || ask.err
  try {
    if (!err) {
      const argv = (res) => res.entries.find((e) => e.kind === 'spawn')?.argv?.join(' ') || ''
      if (!argv(full).includes('--permission-mode bypassPermissions')) throw new Error('full: no bypassPermissions in ' + argv(full))
      if (!argv(ask).includes('--permission-mode default')) throw new Error('ask: no default permission mode in ' + argv(ask))
      if (ask.seen.length !== 1) throw new Error(`ask: bridge saw ${ask.seen.length} asks`)
    }
  } catch (e) { err = e }
  report.step('档位：完全放行带 --permission-mode bypassPermissions；确认每一步带 --permission-mode default 并经权限工具问桥', err, '')
  cleanup(full); cleanup(ask)
}

// --- 4. read-only ----------------------------------------------------------
{
  const res = await runTurnScenario('ro', { outcome: 'allowed-once', readOnly: true })
  let err = res.err
  try {
    if (!err) {
      if (res.decision?.behavior !== 'deny') throw new Error(`decision ${JSON.stringify(res.decision)}`)
      if (res.seen.length !== 0) throw new Error(`bridge was asked ${res.seen.length} times in read-only`)
      const spawnEntry = res.entries.find((e) => e.kind === 'spawn')
      const dt = spawnEntry?.argv?.join(' ') || ''
      for (const t of ['Edit', 'Write', 'NotebookEdit', 'Bash']) {
        if (!dt.includes(t)) throw new Error(`--disallowedTools missing ${t}`)
      }
    }
  } catch (e) { err = e }
  report.step('只读：--disallowedTools 四个全在，权限请求不过桥直接 deny', err, JSON.stringify(res.decision || {}))
  cleanup(res)
}

// --- 5. resume mapping across adapter restart ------------------------------
{
  const res = await runTurnScenario('resume', { outcome: 'allowed-once' })
  let err = res.err
  try {
    if (err) throw err
    const mapPath = path.join(res.stateDir, 'session-map.json')
    if (!fs.existsSync(mapPath)) throw new Error('no session-map.json')
    const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'))
    const claudeSid = map.s1
    if (!claudeSid) throw new Error('s1 not mapped')
    // restart the adapter against the same state dir
    res.drv.kill()
    await new Promise((r) => setTimeout(r, 300))
    const seen2 = []
    const bridgePath2 = sockPath(res.work, 'bridge2.sock')
    const bridge2 = await fakeBridge(bridgePath2, { outcome: 'allowed-once', seen: seen2 })
    const env2 = { ...res.env, ALCOVE_BRIDGE_HOST: bridgePath2 }
    const drv2 = driveAdapter({ env: env2 })
    await drv2.call('initialize', { cwd: res.work })
    await drv2.call('session/resume', { sessionId: 's1' })
    await drv2.call('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: 'continue' }] })
    await drv2.call('session/wait', { sessionId: 's1' })
    await new Promise((r) => setTimeout(r, 300))
    drv2.kill()
    bridge2.close()
    const entries = readLog(res.logPath)
    const spawns = entries.filter((e) => e.kind === 'spawn')
    const resumed = spawns.find((e) => e.argv.includes('--resume'))
    if (!resumed) throw new Error('no spawn with --resume after restart')
    const ri = resumed.argv.indexOf('--resume')
    if (resumed.argv[ri + 1] !== claudeSid) throw new Error(`resume id ${resumed.argv[ri + 1]} != ${claudeSid}`)
  } catch (e) { err = e }
  report.step('续聊映射：适配器重启后 session/resume 让 claude 带 --resume 原会话 id', err, '')
  cleanup(res)
}

// --- 6. managed vs native env ----------------------------------------------
{
  const managed = await runTurnScenario('managed', { outcome: 'allowed-once' })
  const nat = await runTurnScenario('native', { outcome: 'allowed-once', native: true })
  let err = managed.err || nat.err
  try {
    if (!err) {
      const mspawn = managed.entries.find((e) => e.kind === 'spawn')
      const nspawn = nat.entries.find((e) => e.kind === 'spawn')
      if (!mspawn || !nspawn) throw new Error('missing spawn entries')
      // managed: system prompt + config dir + model flag
      if (!mspawn.argv.includes('--append-system-prompt')) throw new Error('managed missing --append-system-prompt')
      const si = mspawn.argv.indexOf('--append-system-prompt')
      if (!String(mspawn.argv[si + 1]).includes('soul-text')) throw new Error('managed system prompt lacks SOUL')
      if (!mspawn.argv.includes('--model')) throw new Error('managed missing --model')
      if (!mspawn.env.CLAUDE_CONFIG_DIR) throw new Error('managed missing CLAUDE_CONFIG_DIR')
      // native: none of that
      if (nspawn.argv.includes('--append-system-prompt')) throw new Error('native has --append-system-prompt')
      if (nspawn.argv.includes('--model')) throw new Error('native has --model')
      if (nspawn.env.CLAUDE_CONFIG_DIR) throw new Error('native has CLAUDE_CONFIG_DIR')
      if (nspawn.env.ANTHROPIC_BASE_URL !== (process.env.ANTHROPIC_BASE_URL ?? null)) {
        throw new Error('native changed the inherited ANTHROPIC_BASE_URL')
      }
      // both: mcp-config inside the adapter state dir, never ~/.claude
      for (const sp of [mspawn, nspawn]) {
        // A turn ends at its result: nothing may go on in the background past it.
        if (sp.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS !== '1') throw new Error('background tasks not disabled')
        const mi = sp.argv.indexOf('--mcp-config')
        if (mi < 0) throw new Error('missing --mcp-config')
        if (sp.argv[mi + 1].includes('.claude')) throw new Error('mcp config inside .claude: ' + sp.argv[mi + 1])
        assert(!sp.argv.includes('--disallowedTools') && !sp.argv.includes('--disable-slash-commands'))
      }
    }
  } catch (e) { err = e }
  report.step('托管 vs 本机：SOUL/模型/CLAUDE_CONFIG_DIR 只在托管；mcp-config 都在状态目录；两种都关掉后台任务', err, '')
  cleanup(managed)
  cleanup(nat)
}

// --- 6b. native + a plugin's skills (ADR 0011 C4: pstack for a coding task) -------
// Fails if: the package is not readable (--add-dir) or is writable (by the file tools, or by sandboxed shell commands); `/name` is not loaded into the turn in native mode;
// the skill's absolute folder is not given (relative paths in it would not resolve).
{
  let pkg = ''
  const res = await runTurnScenario('native-pstack', {
    outcome: 'allowed-once', native: true, prompt: '/poteto-mode 给 greet 加名字参数',
    extraEnv: (work) => {
      pkg = path.join(work, 'pkg', 'pstack')
      fs.mkdirSync(path.join(pkg, 'skills', 'poteto-mode'), { recursive: true })
      fs.writeFileSync(path.join(pkg, 'skills', 'poteto-mode', 'SKILL.md'), '---\nname: poteto-mode\ndescription: d\n---\nPOTETO BODY see playbooks/feature.md\n')
      return { ALCOVE_PLUGIN_SKILL_DIRS: path.join(pkg, 'skills'), ALCOVE_PLUGIN_READ_DIRS: pkg }
    }
  })
  let err = res.err
  try {
    if (err) throw err
    const sp = res.entries.find((e) => e.kind === 'spawn')
    const ai = sp.argv.indexOf('--add-dir')
    if (ai < 0 || sp.argv[ai + 1] !== pkg) throw new Error('no --add-dir for the package: ' + sp.argv.join(' '))
    const di = sp.argv.indexOf('--disallowedTools')
    const denied = di < 0 ? [] : sp.argv.slice(di + 1, di + 4)
    for (const tool of ['Edit', 'Write', 'NotebookEdit']) {
      if (!denied.includes(`${tool}(/${pkg}/**)`)) throw new Error(`package not denied for ${tool}: ${denied.join(' ')}`)
    }
    const si = sp.argv.indexOf('--settings')
    const settings = si < 0 ? {} : JSON.parse(sp.argv[si + 1])
    if (!settings.sandbox?.filesystem?.denyWrite?.includes(pkg)) throw new Error('package not denied to sandboxed shell commands: ' + sp.argv.join(' '))
    if ('enabled' in settings.sandbox) throw new Error('the adapter changed whether the sandbox is on')
    if (sp.argv.includes('--append-system-prompt')) throw new Error('native got a system prompt')
    const input = res.entries.find((e) => e.kind === 'input')?.text || ''
    if (!input.startsWith('/poteto-mode ')) throw new Error('the request text changed: ' + input.slice(0, 80))
    if (!input.includes('<skill_content name="poteto-mode">') || !input.includes('POTETO BODY')) throw new Error('skill not loaded into the turn')
    if (!input.includes(`Base directory for this skill: ${path.join(pkg, 'skills', 'poteto-mode')}`)) throw new Error('no absolute skill folder')
  } catch (e) { err = e }
  report.step('本机模式 + 插件技能（pstack）：包目录 --add-dir 可读、Edit/Write/NotebookEdit 被禁、沙盒 denyWrite 挡住 shell 写入，/poteto-mode 带技能正文和绝对目录进这一轮', err, '')
  cleanup(res)
}

// --- 7. converter bearer rejection ------------------------------------------
{
  let err = null
  try {
    const { startMessagesProxy } = await import('../adapter/claude-code/messages-proxy.js')
    const proxy = await startMessagesProxy({ getRoute: () => ({ providerId: 'custom', modelId: 'm' }) })
    const port = Number(new URL(proxy.baseUrl).port)
    const http = await import('node:http')
    const post = (headers) => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
        headers: { 'content-type': 'application/json', ...headers }
      }, (res) => {
        let body = ''
        res.on('data', (d) => { body += d })
        res.on('end', () => resolve({ status: res.statusCode, body }))
      })
      req.on('error', reject)
      req.end(JSON.stringify({ model: 'm', max_tokens: 1, messages: [] }))
    })
    const noAuth = await post({})
    if (noAuth.status === 200) throw new Error('converter answered without bearer')
    const wrong = await post({ authorization: 'Bearer wrong' })
    if (wrong.status === 200) throw new Error('converter answered with wrong bearer')
    if (!proxy.baseUrl.startsWith('http://127.0.0.1')) throw new Error('converter not loopback-only: ' + proxy.baseUrl)
    await proxy.close()
  } catch (e) { err = e }
  report.step('转换器：只绑 loopback，无 bearer/错 bearer 一律拒绝', err, '')
}

async function until (fn) {
  const expires = Date.now() + 5000
  while (!fn()) {
    if (Date.now() > expires) throw new Error('timed out waiting for scenario')
    await delay(10)
  }
}

async function scenario (name, behavior, run) {
  const work = tmpdir('review-')
  const log = path.join(work, 'log')
  const state = path.join(work, 'state')
  let drv
  let err
  try {
    const start = async (env = {}, provider = 'anthropic', args = []) => {
      drv = driveAdapter({ env: {
        PRECINCT_RUNTIME_BIN: installFakeClaude(work), PRECINCT_RUNTIME_STATE: state,
        PRECINCT_RUNTIME_DATA_DIR: work, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_BEHAVIOR: behavior, ...env
      }, args })
      await drv.call('initialize', { cwd: work, provider, model: 'test' })
      return {
        drv, prompt: (id, text) => drv.call('session/prompt', { sessionId: id, contentBlocks: [{ type: 'text', text }] }),
        wait: (id) => drv.call('session/wait', { sessionId: id })
      }
    }
    await run({ work, start, state, entries: () => readLog(log) })
  } catch (e) { err = e } finally { drv?.kill() }
  report.step(name, err)
}

await scenario('并发审批按来源会话绑定；取消仅撤回对应审批', 'perm', async ({ work, start, entries }) => {
  const asks = []
  const cancelled = []
  const socketPath = sockPath(work, 'bridge.sock')
  const bridge = await fakeBridge(socketPath, {
    onAsk: (m, socket) => asks.push({ m, socket }), onCancel: (id) => cancelled.push(id)
  })
  try {
    const { prompt, wait } = await start({ ALCOVE_BRIDGE_HOST: socketPath, ALCOVE_BRIDGE_HOST_TOKEN: 'local-test' })
    await prompt('first', 'one')
    await until(() => asks.length === 1)
    await prompt('second', 'two')
    await until(() => asks.length === 2)
    assert.deepEqual(asks.map(({ m }) => m.params.sessionId), ['first', 'second'])
    const send = (socket, obj) => socket.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n')
    send(asks[1].socket, { id: 234, method: 'session.cancel', params: { sessionId: 'second' } })
    await until(() => cancelled.length > 0)
    assert.deepEqual(cancelled, [asks[1].m.params.requestId])
    for (const { m, socket } of asks) send(socket, { id: m.id, result: { outcome: 'allowed-once' } })
    await Promise.all([wait('first'), wait('second')])
    assert.equal(entries().filter(e => e.decision?.behavior === 'allow').length, 1)
  } finally { bridge.close() }
})

// Exercise the MCP entry point with a retired or missing capability. Keep it in memory.
async function permissionDecision (server, env) {
  const child = spawn(server.command, server.args, { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  try {
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'approve', arguments: { tool_name: 'Read', input: {}, tool_use_id: 'retired' } }
    }) + '\n')
    let line = ''
    for await (const chunk of child.stdout) {
      line += chunk
      if (line.includes('\n')) return JSON.parse(JSON.parse(line).result.content[0].text)
    }
    throw new Error('MCP exited without decision')
  } finally { child.kill() }
}

await scenario('旧进程迟到的 result 和 close 不结束替换进程的回合', 'replace', async ({ work, start, entries }) => {
  const ready = path.join(work, 'ready')
  const release = path.join(work, 'release')
  const asks = []
  const socketPath = sockPath(work, 'bridge.sock')
  const bridge = await fakeBridge(socketPath, { seen: asks })
  try {
    const { drv, prompt, wait } = await start({
      FAKE_REPLACEMENT_READY: ready, FAKE_RELEASE_TURN: release,
      ALCOVE_BRIDGE_HOST: socketPath, ALCOVE_BRIDGE_HOST_TOKEN: 'synthetic'
    })
    await prompt('s', 'first')
    await wait('s')
    const args = entries().find(e => e.kind === 'spawn').argv
    const oldConfig = args[args.indexOf('--mcp-config') + 1]
    if (process.platform !== 'win32') assert.equal(fs.statSync(oldConfig).mode & 0o777, 0o600)
    const oldServer = JSON.parse(fs.readFileSync(oldConfig, 'utf8')).mcpServers.alcove
    assert(!oldServer.args.some(arg => arg.includes(oldServer.env.ALCOVE_PERMISSION_TOKEN)))
    assert(!args.some(arg => arg.includes(oldServer.env.ALCOVE_PERMISSION_TOKEN)))
    const nextDir = path.join(work, 'next')
    fs.mkdirSync(nextDir)
    await drv.call('session/working-directory/set', { sessionId: 's', path: nextDir })
    await prompt('s', 'hold')
    await until(() => fs.existsSync(ready) && !fs.existsSync(oldConfig))
    assert.equal((await permissionDecision(oldServer, oldServer.env)).behavior, 'deny')
    assert.equal((await permissionDecision(oldServer, {})).behavior, 'deny')
    assert.equal(asks.length, 0)
    assert.equal(drv.events.filter(e => e.event.type === 'turn/end').length, 1)
    fs.writeFileSync(release, '')
    await wait('s')
    await prompt('s', 'reuse')
    await wait('s')
    assert.equal(drv.events.filter(e => e.event.type === 'turn/end').length, 3)
    assert.equal(entries().filter(e => e.kind === 'spawn').length, 2)
  } finally { bridge.close() }
})

await scenario('连续两轮使用当前 assistant 用量，多内容块只记一次', 'plain', async ({ start }) => {
  const { drv, prompt, wait } = await start()
  for (const turn of [1, 2]) {
    await prompt('s', 'test')
    await wait('s')
    const usage = drv.events.filter(e => e.event.type === 'assistant/message' && e.event.data.turn === turn)
      .map(e => e.event.data.usage).filter(Boolean)
    assert.deepEqual(usage, [{ inputTokens: turn * 100, outputTokens: turn * 10, cacheReadTokens: 0, cacheWriteTokens: 0 }])
  }
})

await scenario('自定义 Anthropic 请求保留消息与请求头，凭据轮换和回落均在同一进程生效', 'http', async ({ work, start, entries }) => {
  const file = path.join(work, 'credentials')
  const fallback = randomBytes(16).toString('hex')
  let expected
  const seen = []
  const upstream = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push({
      auth: req.headers['x-api-key'] === expected && !req.headers.authorization,
      route: req.url, beta: req.headers['anthropic-beta'], source: req.headers['x-source'],
      prompt: JSON.parse(body).messages[0].content
    })
    res.end(JSON.stringify({ content: [{ type: 'text', text: 'ack' }] }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  try {
    const { prompt, wait } = await start({
      ALCOVE_CUSTOM_API: 'anthropic-messages', ALCOVE_CUSTOM_BASE_URL: `http://127.0.0.1:${upstream.address().port}/gateway/v1`,
      ALCOVE_CUSTOM_HEADERS: '{"x-source":"fixture"}', ALCOVE_CUSTOM_API_KEY_REF: 'TEST',
      ALCOVE_CUSTOM_API_KEY_FILE: file, ALCOVE_CUSTOM_API_KEY: fallback
    }, 'custom')
    for (const step of ['first', 'rotated', 'fallback']) {
      if (step === 'fallback') { fs.unlinkSync(file); expected = fallback } else {
        expected = randomBytes(16).toString('hex')
        fs.writeFileSync(file, `refs:\n  TEST: ${JSON.stringify(expected)}\n`, { mode: 0o600 })
      }
      await prompt('s', step)
      await wait('s')
      assert.deepEqual(seen.at(-1), { auth: true, route: '/gateway/v1/messages?beta=true', beta: 'test-version', source: 'fixture', prompt: step })
    }
    const exchanges = entries().filter(e => e.kind === 'http')
    assert.equal(exchanges.length, 3)
    assert(exchanges.every(e => e.status === 200 && e.ok && e.isolated))
    assert.equal(entries().filter(e => e.kind === 'spawn').length, 1)
  } finally { upstream.close() }
})

await scenario('Windows npm 垫片 claude.cmd：解析到 cli.js 由 node 启动，参数原样传入', 'plain', async ({ work, start, entries }) => {
  const npmDir = path.join(work, 'npm')
  const pkgDir = path.join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code')
  fs.mkdirSync(pkgDir, { recursive: true })
  fs.writeFileSync(path.join(pkgDir, 'cli.js'), `import(${JSON.stringify(pathToFileURL(fakeClaudeSrc).href)})\n`)
  // Same tail line as npm's cmd-shim output.
  const shim = path.join(npmDir, 'claude.cmd')
  fs.writeFileSync(shim, '@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\n' +
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n')
  const { drv, prompt, wait } = await start({ PRECINCT_RUNTIME_BIN: shim })
  await prompt('s', 'via shim')
  await wait('s')
  const spawned = entries().filter(e => e.kind === 'spawn')
  assert.equal(spawned.length, 1)
  assert(spawned[0].argv.includes('--mcp-config'))
  const ends = drv.events.filter(e => e.event.type === 'turn/end').map(e => e.event.data.reason.kind)
  assert.deepEqual(ends, ['completed'])
})

function writePluginMcpFixture (work) {
  const cwd = path.join(work, 'plugin workspace')
  fs.mkdirSync(cwd)
  const hostToken = randomBytes(12).toString('hex')
  const explicitKey = randomBytes(12).toString('hex')
  const script = path.join(work, 'mcp fixture.mjs')
  fs.writeFileSync(script, `
    import readline from 'node:readline'
    for await (const line of readline.createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line)
      if (method !== 'initialize') continue
      const { ALCOVE_PLUGIN_HOST_TOKEN, ALCOVE_MCP_CONFIG, ANTHROPIC_API_KEY, OTHER_API_KEY,
        ALCOVE_CUSTOM_API_KEY, TEST_EXPLICIT_API_KEY, TEST_MCP_INHERITED, TEST_MCP_LITERAL } = process.env
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {
        cwd: process.cwd(), args: process.argv.slice(2),
        hasHostToken: ALCOVE_PLUGIN_HOST_TOKEN === ${JSON.stringify(hostToken)},
        hasInheritedCredential: [ANTHROPIC_API_KEY, OTHER_API_KEY, ALCOVE_CUSTOM_API_KEY].some(v => v !== undefined),
        hasConfigPath: ALCOVE_MCP_CONFIG !== undefined,
        explicitKeyPreserved: TEST_EXPLICIT_API_KEY === ${JSON.stringify(explicitKey)},
        inherited: TEST_MCP_INHERITED, literal: TEST_MCP_LITERAL
      } }))
    }
  `)
  const configPath = path.join(work, 'host-mcp.json')
  const server = {
    plugin: '@test/office', command: process.execPath, args: [script, 'argument with spaces', '${LITERAL}'], cwd,
    env: { ALCOVE_PLUGIN_HOST_TOKEN: hostToken, TEST_EXPLICIT_API_KEY: explicitKey, TEST_MCP_LITERAL: '${LITERAL}' }
  }
  fs.writeFileSync(configPath, JSON.stringify({
    mcpServers: { alcove: server, 'office-main': server, 'office-extra': server }
  }), { mode: 0o600 })
  return { configPath, cwd }
}

function installPluginClaudeProbe (work) {
  return writeNodeCommand(work, 'claude-probe', `
    const { appendFileSync } = await import('node:fs')
    appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({
      kind: 'mcpEnv',
      hasConfigPath: process.env.ALCOVE_MCP_CONFIG !== undefined,
      workflowsDisabled: process.env.CLAUDE_CODE_DISABLE_WORKFLOWS === '1',
      teamsDisabled: process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS !== '1'
    }) + '\\n')
    await import(${JSON.stringify(pathToFileURL(fakeClaudeSrc).href)})
  `)
}

function claudeMcpConfig (entry) {
  const index = entry.argv.indexOf('--mcp-config')
  assert(index >= 0)
  const file = entry.argv[index + 1]
  return { file, servers: JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers }
}

async function initializePlugin (server, cwd, inherited) {
  const child = spawn(server.command, server.args, {
    cwd, env: { ...process.env, ...inherited, ...server.env }, stdio: ['pipe', 'pipe', 'pipe']
  })
  const output = new Promise((resolve, reject) => {
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdout += chunk
      if (stdout.includes('\n')) resolve(stdout.split('\n')[0])
    })
    child.once('error', reject)
    child.once('close', code => reject(new Error(`plugin exited before initialize (${code})`)))
  })
  const timer = setTimeout(() => child.kill(), 5000)
  try {
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n')
    return JSON.parse(await output).result
  } finally {
    clearTimeout(timer)
    child.kill()
  }
}

await scenario('插件 MCP 合并、隔离环境、保留工作目录和参数，重启 Claude 后继续使用已读配置', 'plain', async ({ work, start, state, entries }) => {
  const { configPath, cwd } = writePluginMcpFixture(work)
  const inherited = {
    ANTHROPIC_API_KEY: 'test-anthropic-key', OTHER_API_KEY: 'test-other-key',
    ALCOVE_CUSTOM_API_KEY: 'test-custom-key', TEST_MCP_INHERITED: 'keep'
  }
  const { drv, prompt, wait } = await start({
    ...inherited, ALCOVE_MCP_CONFIG: configPath, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
    PRECINCT_RUNTIME_BIN: installPluginClaudeProbe(work)
  })
  fs.unlinkSync(configPath) // The adapter has consumed the file before the first prompt.
  await prompt('s', 'first')
  await wait('s')
  const first = entries().find(e => e.kind === 'spawn')
  const { file, servers } = claudeMcpConfig(first)
  assert.deepEqual(Object.keys(servers).sort(), ['alcove', 'office-extra', 'office-main'])
  assert.equal(path.basename(servers.alcove.args[0]), 'alcove-mcp.js')
  assert(first.env.hasAnthropicApiKey)
  // The scenario turns agent teams on: with plugin MCP servers loaded they stay on, as subagents and skills do.
  assert.deepEqual(entries().find(e => e.kind === 'mcpEnv'), {
    kind: 'mcpEnv', hasConfigPath: false,
    workflowsDisabled: process.env.CLAUDE_CODE_DISABLE_WORKFLOWS === '1',
    teamsDisabled: false
  })
  // Subagents and skills stay available with plugin MCP servers loaded.
  for (const flag of ['Agent', 'Task', 'SendMessage', '--disable-slash-commands']) {
    assert(!first.argv.includes(flag), `unexpected subagent restriction ${flag}`)
  }
  const privateFiles = fs.readdirSync(state).filter(name => name.endsWith('.json') && name !== 'session-map.json')
  if (process.platform !== 'win32') {
    for (const name of privateFiles) assert.equal(fs.statSync(path.join(state, name)).mode & 0o777, 0o600)
  }
  for (const key of ['office-main', 'office-extra']) {
    assert.deepEqual(await initializePlugin(servers[key], first.cwd, inherited), {
      cwd: fs.realpathSync(cwd), args: ['argument with spaces', '${LITERAL}'],
      hasHostToken: true, hasInheritedCredential: false, hasConfigPath: false,
      explicitKeyPreserved: true, inherited: 'keep', literal: '${LITERAL}'
    })
  }
  const nextDir = path.join(work, 'next')
  fs.mkdirSync(nextDir)
  await drv.call('session/working-directory/set', { sessionId: 's', path: nextDir })
  await prompt('s', 'continued')
  await wait('s')
  await until(() => !fs.existsSync(file))
  const second = entries().filter(e => e.kind === 'spawn').at(-1)
  assert(second.argv.includes('--resume'))
  assert.deepEqual(Object.keys(claudeMcpConfig(second).servers).sort(), Object.keys(servers).sort())
  await drv.call('shutdown', {})
  assert.deepEqual(fs.readdirSync(state).filter(name => name.endsWith('.json')), ['session-map.json'])
  assert.deepEqual(drv.events.filter(e => e.event.type === 'turn/end').map(e => e.event.data.reason.kind), ['completed', 'completed'])
})

for (const [name, env, args] of [
  ['只读 Claude', { ALCOVE_READ_ONLY: '1' }, []],
  ['本机 Claude', {}, ['--native']]
]) {
  await scenario(`${name} 仅使用内置 alcove 服务器，不加载 Alcove 插件 MCP`, 'plain', async ({ work, start, entries }) => {
    const { configPath } = writePluginMcpFixture(work)
    const { prompt, wait } = await start({
      ALCOVE_MCP_CONFIG: configPath, PRECINCT_RUNTIME_BIN: installPluginClaudeProbe(work), ...env
    }, 'anthropic', args)
    await prompt('s', 'hello')
    await wait('s')
    const entry = entries().find(e => e.kind === 'spawn')
    assert.deepEqual(Object.keys(claudeMcpConfig(entry).servers), ['alcove'])
    for (const flag of ['Agent', 'Task', 'SendMessage', '--disable-slash-commands']) {
      assert(!entry.argv.includes(flag), `unexpected subagent restriction ${flag}`)
    }
    assert.deepEqual(entries().find(e => e.kind === 'mcpEnv'), {
      kind: 'mcpEnv', hasConfigPath: false,
      workflowsDisabled: process.env.CLAUDE_CODE_DISABLE_WORKFLOWS === '1',
      teamsDisabled: process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS !== '1'
    })
  })
}

await scenario('接手：session/resume{agentSessionId} 接上给的 claude 会话并告知；session/release 结束进程，下一轮再 --resume', 'plain', async ({ start, state, entries }) => {
  const { drv, prompt, wait } = await start({}, 'anthropic', ['--native'])
  await prompt('s', 'one')
  await wait('s')
  const first = entries().filter(e => e.kind === 'spawn')
  assert.equal(first.length, 1)
  assert(!first[0].argv.includes('--resume'), 'a new session resumed something')
  // A terminal session's claude session handed to this task.
  const res = await drv.call('session/resume', { sessionId: 's', agentSessionId: 'term-claude-1' })
  assert.deepEqual(res, { sessionId: 's', agentSessionId: 'term-claude-1' })
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8')).s, 'term-claude-1')
  assert(entries().some(e => e.kind === 'exit' && e.pid === first[0].pid), 'the old claude process still runs after the hand-over')
  await prompt('s', 'two')
  await wait('s')
  const second = entries().filter(e => e.kind === 'spawn')[1]
  assert.equal(second?.argv[second.argv.indexOf('--resume') + 1], 'term-claude-1')
  // Which claude session it runs, asked without handing one.
  assert.deepEqual(await drv.call('session/resume', { sessionId: 's' }), { sessionId: 's', agentSessionId: 'term-claude-1' })
  // Let go: the process ends before the answer.
  // A prompt right behind the release waits for the process to end.
  const released = drv.call('session/release', { sessionId: 's' })
  const third_ = prompt('s', 'three')
  await released
  assert(entries().some(e => e.kind === 'exit' && e.pid === second.pid), 'session/release answered while claude still ran')
  await third_
  await wait('s')
  const third = entries().filter(e => e.kind === 'spawn')[2]
  assert.equal(third?.argv[third.argv.indexOf('--resume') + 1], 'term-claude-1')
  // Never two at once: each spawn after the previous exit.
  const exits = entries().filter(e => e.kind === 'exit')
  for (const [prev, next] of [[first[0], second], [second, third]]) {
    const ended = exits.find(e => e.pid === prev.pid)
    assert(ended && ended.at <= next.at, `process ${next.pid} started before ${prev.pid} ended`)
  }
})

await scenario('接手别的会话持有的 claude 会话：原会话忙则拒绝；空闲则先结束其进程、解除映射，再由新会话 --resume，原会话下一轮另起', 'plain', async ({ work, start, state, entries }) => {
  const hold = path.join(work, 'release-hold')
  const { drv, prompt, wait } = await start({ FAKE_RELEASE_TURN: hold }, 'anthropic', ['--native'])
  const map = () => JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8'))
  // Busy owner: refused, its turn untouched.
  await prompt('c', 'hold')
  await until(() => fs.existsSync(path.join(state, 'session-map.json')) && map().c)
  const held = map().c
  await assert.rejects(drv.call('session/resume', { sessionId: 'd', agentSessionId: held }), e => e.code === -32002)
  assert.equal(map().c, held)
  assert.equal(map().d, undefined)
  fs.writeFileSync(hold, '')
  await wait('c')
  // Idle owner with a resident process.
  await prompt('a', 'one')
  await wait('a')
  const taken = map().a
  const owner = entries().filter(e => e.kind === 'spawn').at(-1)
  // A prompt right behind the hand-over waits for the owner's process to end.
  const adopted = drv.call('session/resume', { sessionId: 'b', agentSessionId: taken })
  const queued = prompt('b', 'two')
  assert.deepEqual(await adopted, { sessionId: 'b', agentSessionId: taken })
  assert(entries().some(e => e.kind === 'exit' && e.pid === owner.pid), "the former owner's claude process still runs")
  assert.equal(map().a, undefined)
  assert.equal(map().b, taken)
  await queued
  await wait('b')
  const spawns = entries().filter(e => e.kind === 'spawn')
  const bSpawn = spawns.find(e => e.argv.includes('--resume') && e.argv[e.argv.indexOf('--resume') + 1] === taken)
  assert(bSpawn, 'session b did not resume the handed claude session')
  assert(entries().find(e => e.kind === 'exit' && e.pid === owner.pid).at <= bSpawn.at, 'two processes held the claude session at once')
  // The former owner starts a claude session of its own.
  await prompt('a', 'three')
  await wait('a')
  const aSpawn = entries().filter(e => e.kind === 'spawn').at(-1)
  assert(!aSpawn.argv.includes('--resume'), 'the former owner resumed a claude session')
  assert(map().a && map().a !== taken)
  assert.equal(map().b, taken)
  assert.deepEqual(['a', 'b', 'c'].map(sid => drv.events.filter(e => e.sessionId === sid && e.event.type === 'turn/end').length), [2, 1, 1])
})

await scenario('连续两次接手同一 claude 会话：后一次等前一次把原进程结束后再判归属，同一时刻只有一个进程', 'plain', async ({ state, start, entries }) => {
  const { drv, prompt, wait } = await start({ FAKE_SIGTERM_DELAY_MS: '800' }, 'anthropic', ['--native'])
  const map = () => JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8'))
  await prompt('a', 'one')
  await wait('a')
  const taken = map().a
  const owner = entries().filter(e => e.kind === 'spawn').at(-1)
  // b takes it from a, whose process is slow to exit; c takes it from b meanwhile.
  const toB = drv.call('session/resume', { sessionId: 'b', agentSessionId: taken })
  const toC = drv.call('session/resume', { sessionId: 'c', agentSessionId: taken })
  await toC
  assert(entries().some(e => e.kind === 'exit' && e.pid === owner.pid), "c took the claude session while a's process still ran")
  await toB
  await prompt('c', 'two')
  await wait('c')
  const cSpawn = entries().filter(e => e.kind === 'spawn').at(-1)
  assert.equal(cSpawn.argv[cSpawn.argv.indexOf('--resume') + 1], taken)
  assert(entries().find(e => e.kind === 'exit' && e.pid === owner.pid).at <= cSpawn.at, 'two processes held the claude session at once')
  assert.equal(map().c, taken)
  assert.equal(map().a, undefined)
  assert.equal(map().b, undefined)
})

await scenario('接手未完成时 session/release：等原持有会话的进程退出后才应答', 'plain', async ({ state, start, entries }) => {
  const { drv, prompt, wait } = await start({ FAKE_SIGTERM_DELAY_MS: '800' }, 'anthropic', ['--native'])
  await prompt('a', 'one')
  await wait('a')
  const taken = JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8')).a
  const owner = entries().filter(e => e.kind === 'spawn').at(-1)
  const adopted = drv.call('session/resume', { sessionId: 'b', agentSessionId: taken })
  await drv.call('session/release', { sessionId: 'b' })
  assert(entries().some(e => e.kind === 'exit' && e.pid === owner.pid), "session/release answered while the former owner's process still ran")
  await adopted
})

await scenario('session/resume 与 prompt 同一次写入：prompt 等接手完成再 --resume，原会话同批的 prompt 另起', 'plain', async ({ state, start, entries }) => {
  const { drv, prompt, wait } = await start({ FAKE_SIGTERM_DELAY_MS: '300' }, 'anthropic', ['--native'])
  const map = () => JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8'))
  await prompt('a', 'one')
  await wait('a')
  const taken = map().a
  const owner = entries().filter(e => e.kind === 'spawn').at(-1)
  const text = (t) => ({ contentBlocks: [{ type: 'text', text: t }] })
  const [adopted, pb, pa] = drv.together(
    ['session/resume', { sessionId: 'b', agentSessionId: taken }],
    ['session/prompt', { sessionId: 'b', ...text('two') }],
    ['session/prompt', { sessionId: 'a', ...text('three') }]
  )
  assert.deepEqual(await adopted, { sessionId: 'b', agentSessionId: taken })
  await Promise.all([pb, pa])
  await wait('b')
  await wait('a')
  const spawns = entries().filter(e => e.kind === 'spawn' && e.pid !== owner.pid)
  const resumed = spawns.filter(e => e.argv.includes('--resume'))
  assert.equal(resumed.length, 1, `spawns ${JSON.stringify(spawns.map(e => e.argv.slice(e.argv.indexOf('--resume'))))}`)
  assert.equal(resumed[0].argv[resumed[0].argv.indexOf('--resume') + 1], taken)
  const ended = entries().find(e => e.kind === 'exit' && e.pid === owner.pid)
  assert(ended && ended.at <= resumed[0].at, 'two processes held the claude session at once')
  assert.equal(map().b, taken)
  assert(map().a && map().a !== taken)
})

await scenario('取消排在别的接手后面、被挡住的 prompt（原会话进程仍挂着）：这一轮只结束一次', 'plain', async ({ work, state, start }) => {
  const socketPath = sockPath(work, 'bridge.sock')
  let hello
  const bridge = await fakeBridge(socketPath, { onHello: (socket) => { hello = socket } })
  try {
    const { drv, prompt, wait } = await start({ FAKE_SIGTERM_DELAY_MS: '800', ALCOVE_BRIDGE_HOST: socketPath, ALCOVE_BRIDGE_HOST_TOKEN: 'local-test' }, 'anthropic', ['--native'])
    await until(() => hello)
    const map = () => JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8'))
    for (const sid of ['x', 'y', 'a']) {
      await prompt(sid, 'zero')
      await wait(sid)
    }
    // Two hand-overs whose former owners are slow to exit run first; c's,
    // taking a's claude session, queues behind them and holds a meanwhile,
    // long enough for a's cancelled process to exit while still attached.
    const toB = drv.call('session/resume', { sessionId: 'b', agentSessionId: map().x })
    const toD = drv.call('session/resume', { sessionId: 'd', agentSessionId: map().y })
    const toC = drv.call('session/resume', { sessionId: 'c', agentSessionId: map().a })
    await prompt('a', 'two')
    await until(() => drv.events.filter(e => e.sessionId === 'a' && e.event.type === 'user/message').length === 2)
    hello.write(JSON.stringify({ jsonrpc: '2.0', id: 901, method: 'session.cancel', params: { sessionId: 'a' } }) + '\n')
    await Promise.all([toB, toD, toC])
    await wait('a')
    await delay(300)
    const ends = drv.events.filter(e => e.sessionId === 'a' && e.event.type === 'turn/end').map(e => JSON.stringify(e.event))
    assert.equal(ends.length, 2, `turn/end for a: ${JSON.stringify(ends)}`)
  } finally { bridge.close() }
})

report.write(`node ${process.version} · ${process.platform}/${process.arch} · ${new Date().toISOString()}`)
process.exit(report.failures ? 1 : 0)
