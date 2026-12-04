// e2e: @precinct/pi adapter launch through an npm .cmd shim. Failure modes:
//  1. PRECINCT_RUNTIME_BIN is npm's pi.cmd (Windows) and the adapter spawns
//     it directly — node cannot start a .cmd, so every turn fails.
//  2. the shim runs under cmd.exe and the -e / --session paths are rewritten.
//  3. a shim whose script cannot be resolved hangs or crashes the adapter
//     instead of ending the turn with an error.
// Run: node e2e/pi.test.mjs   (report: e2e/report/pi.md)
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { Report, repoRoot, tmpdir, writeNpmShim } from './harness.mjs'

const report = new Report('pi 适配器：npm 垫片 pi.cmd', 'pi.md')
const adapter = path.join(repoRoot, 'adapter', 'pi', 'bin.js')

const fakePi = `const fs = require('node:fs')
fs.writeFileSync(process.env.TEST_MARKER, JSON.stringify(process.argv.slice(2)))
const out = (r) => process.stdout.write(JSON.stringify(r) + '\\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (!m.id) return
  out({ type: 'response', id: m.id, command: m.type, success: true, data: {} })
  if (m.type === 'prompt') {
    out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'pong' }], usage: {} } })
    out({ type: 'agent_settled' })
  }
})
`

function driveAdapter (env) {
  const child = spawn(process.execPath, [adapter], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const events = []
  const pending = new Map()
  let nextId = 0
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.method === 'session.event') events.push(msg.params.event)
      else if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message))
        else p.resolve(msg.result)
      }
    }
  })
  child.stderr.resume()
  return {
    events,
    call (method, params, ms = 10000) {
      const id = ++nextId
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)) }, ms)
        pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v) },
          reject: (e) => { clearTimeout(timer); reject(e) }
        })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    },
    kill () { try { child.kill() } catch {} }
  }
}

function setup (shimSource) {
  const work = tmpdir('pi-shim-')
  const shim = writeNpmShim(path.join(work, 'npm'), 'pi', '@earendil-works/pi-coding-agent', fakePi)
  if (shimSource !== undefined) fs.writeFileSync(shim, shimSource)
  const state = path.join(work, process.platform === 'win32' ? 'pi state & dir' : 'pi "state" & dir')
  const drv = driveAdapter({ PRECINCT_RUNTIME_BIN: shim, PRECINCT_RUNTIME_STATE: state, TEST_MARKER: path.join(work, 'argv.json') })
  return { work, state, drv }
}

{
  const { work, state, drv } = setup()
  let err = null
  try {
    await drv.call('initialize', { cwd: work, provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    await drv.call('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: 'ping\nsecond line' }] })
    await drv.call('session/wait', { sessionId: 's1' })
    const argv = JSON.parse(fs.readFileSync(path.join(work, 'argv.json'), 'utf8'))
    const flag = (f) => argv[argv.indexOf(f) + 1]
    if (flag('--mode') !== 'rpc') throw new Error(`argv ${JSON.stringify(argv)}`)
    if (flag('-e') !== path.join(repoRoot, 'adapter', 'pi', 'extension.mjs')) throw new Error(`-e ${flag('-e')}`)
    if (flag('--session') !== path.join(state, 'sessions', 's1.jsonl')) throw new Error(`--session ${flag('--session')}`)
    const ends = drv.events.filter((e) => e.type === 'turn/end').map((e) => e.data.reason.kind)
    if (JSON.stringify(ends) !== '["completed"]') throw new Error(`turn/end ${ends}`)
  } catch (e) { err = e } finally { drv.kill() }
  report.step('npm 垫片 pi.cmd：解析到 cli.js 由 node 启动，-e/--session 路径原样传入，回合完成', err)
}

{
  const { work, drv } = setup('@ECHO off\r\nnode pi-without-script %*\r\n')
  let err = null
  let detail = ''
  try {
    await drv.call('initialize', { cwd: work })
    const res = await drv.call('session/prompt', { sessionId: 's1', contentBlocks: [{ type: 'text', text: 'ping' }] }).then(() => null, (e) => e)
    if (!res || !/cannot resolve the script behind/.test(res.message)) throw new Error(`prompt ${res?.message ?? 'succeeded'}`)
    detail = res.message.replace(work, '<tmp>')
    await drv.call('initialize', { cwd: work })
  } catch (e) { err = e } finally { drv.kill() }
  report.step('解析不出脚本的垫片：prompt 报错，适配器继续响应', err, detail)
}

report.write(`node ${process.version} · ${process.platform}/${process.arch} · ${new Date().toISOString()}`)
process.exit(report.failures ? 1 : 0)
