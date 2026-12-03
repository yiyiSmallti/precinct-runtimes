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
// Run: node e2e/claude-code.test.mjs   (report: e2e/report/claude-code.md)
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Report, tmpdir } from './harness.mjs'

const report = new Report('claude-code 适配器', 'claude-code.md')
const adapter = path.join(process.cwd(), 'adapter', 'claude-code', 'bin.js')
const fakeClaudeSrc = path.join(process.cwd(), 'e2e', 'fixtures', 'fake-claude.mjs')

// ---- fake bridge: unix socket speaking alcove-bridge/1 -------------------
function fakeBridge (socketPath, { outcome = 'allowed-once', drop = false, seen } = {}) {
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
        } else if (msg.method === 'approval.ask') {
          seen?.push(msg.params)
          if (drop) continue // never answer: simulates a stuck bridge
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { outcome } }) + '\n')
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
      const id = ++nextId
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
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

async function runTurnScenario (name, { outcome, drop, readOnly = false, native = false, behavior = 'perm', bridgeOff = false }) {
  const work = tmpdir('claude-e2e-')
  const binDir = path.join(work, 'bin')
  fs.mkdirSync(binDir)
  const claudeBin = installFakeClaude(binDir, behavior)
  const logPath = path.join(work, 'claude-log.jsonl')
  const stateDir = path.join(work, 'state')
  const bridgePath = path.join(work, 'bridge.sock')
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
  const drv = driveAdapter({ env, args: native ? ['--native'] : [] })
  let err = null
  try {
    await drv.call('initialize', { cwd: work, provider: 'anthropic', model: 'claude-test' })
    await drv.call('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: 'hello' }] })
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
    const bridgePath2 = path.join(res.work, 'bridge2.sock')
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
      if (nspawn.env.ANTHROPIC_BASE_URL) throw new Error('native has ANTHROPIC_BASE_URL')
      // both: mcp-config inside the adapter state dir, never ~/.claude
      for (const sp of [mspawn, nspawn]) {
        const mi = sp.argv.indexOf('--mcp-config')
        if (mi < 0) throw new Error('missing --mcp-config')
        if (sp.argv[mi + 1].includes('.claude')) throw new Error('mcp config inside .claude: ' + sp.argv[mi + 1])
      }
    }
  } catch (e) { err = e }
  report.step('托管 vs 本机：SOUL/模型/CLAUDE_CONFIG_DIR 只在托管；mcp-config 都在状态目录', err, '')
  cleanup(managed)
  cleanup(nat)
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

report.write(`node ${process.version} · ${process.platform}/${process.arch} · ${new Date().toISOString()}`)
process.exit(report.failures ? 1 : 0)
