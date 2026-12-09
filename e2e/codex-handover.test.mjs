// e2e: @precinct/codex hand-over (ADR 0011/0014, session/resume with
// agentSessionId) against a fake app-server whose thread/unsubscribe answers
// late. Failure modes:
//  1. a prompt arriving while the adoption waits on unsubscribe starts a turn
//     on the old thread; the adoption then moves the session to the new
//     thread and drops the old mapping, so the turn never ends and
//     session/wait hangs.
//  2. that prompt marks the old thread loaded, so the adoption answers
//     success without resuming the handed thread.
//  3. a prompt to the session losing the thread starts a turn on it while
//     it changes hands, or keeps running on it afterwards.
//  4. a thread another session is at work on is taken from it.
//  5. a prompt in the same stdin chunk as the hand-over overtakes it before
//     the adoption holds the sessions.
// Run: node e2e/codex-handover.test.mjs   (report: e2e/report/codex-handover.md)
// CODEX_ADAPTER points at another adapter/codex/bin.js (to compare with main).
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Report, repoRoot, tmpdir, writeNodeCommand } from './harness.mjs'

const report = new Report('codex 会话交接', 'codex-handover.md')
const adapter = process.env.CODEX_ADAPTER || path.join(repoRoot, 'adapter', 'codex', 'bin.js')
const fakeServer = path.join(repoRoot, 'e2e', 'fixtures', 'fake-codex-app-server.mjs')
const UNSUBSCRIBE_MS = 600

function within (promise, ms, what) {
  let timer
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms) })
  ])
}

function driveAdapter (env) {
  const child = spawn(process.execPath, [adapter, '--native'], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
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
      if (msg.method === 'session.event') events.push(msg.params)
      else if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }))
        else p.resolve(msg.result)
      }
    }
  })
  child.stderr.resume()
  // together sends several requests in one write, as one stdin chunk.
  const together = (...reqs) => {
    let out = ''
    const answers = reqs.map(([method, params]) => {
      const id = ++nextId
      out += JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
    })
    child.stdin.write(out)
    return answers
  }
  const call = (method, params) => together([method, params])[0]
  return {
    child,
    events,
    call,
    together,
    prompt: (sid, text) => call('session/prompt', { sessionId: sid, contentBlocks: [{ type: 'text', text }] }),
    wait: (sid) => within(call('session/wait', { sessionId: sid }), 5000, `session/wait ${sid}`),
    turnEnds: (sid) => events.filter(e => e.sessionId === sid && e.event.type === 'turn/end').map(e => e.event.data.reason.kind)
  }
}

async function scenario (name, run) {
  const work = tmpdir('codex-handover-')
  const log = path.join(work, 'log')
  const exe = writeNodeCommand(work, 'codex', `import(${JSON.stringify(pathToFileURL(fakeServer).href)})\n`)
  const drv = driveAdapter({
    HOME: work, PRECINCT_RUNTIME_BIN: exe, PRECINCT_RUNTIME_STATE: path.join(work, 'state'),
    FAKE_CODEX_LOG: log, FAKE_UNSUBSCRIBE_MS: String(UNSUBSCRIBE_MS)
  })
  let err = null
  try {
    await drv.call('initialize', { cwd: work, provider: 'openai' })
    const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []
    await run({ drv, calls, state: path.join(work, 'state') })
  } catch (e) { err = e } finally { drv.child.kill() }
  report.step(name, err)
}

await scenario('接手等 unsubscribe 期间同一会话来的 prompt：等接手完成，在接手的线程上开 turn 并正常结束', async ({ drv, calls, state }) => {
  await drv.prompt('s', 'one')
  await drv.wait('s')
  const old = calls().find(c => c.method === 'turn/start').threadId
  const adopted = drv.call('session/resume', { sessionId: 's', agentSessionId: 'term-thread' })
  await delay(100)
  await drv.prompt('s', 'during')
  assert.deepEqual(await within(adopted, 5000, 'session/resume'), { sessionId: 's', agentSessionId: 'term-thread' })
  await drv.wait('s')
  const log = calls()
  const resumed = log.find(c => c.method === 'thread/resume' && c.threadId === 'term-thread')
  assert(resumed, 'the handed thread was never resumed')
  const during = log.find(c => c.method === 'turn/start' && c.text === 'during')
  assert.equal(during?.threadId, 'term-thread', `the prompt ran on ${during?.threadId}, not the handed thread`)
  assert(during.at >= resumed.at, 'the turn started before the handed thread was resumed')
  assert(!log.some(c => c.method === 'turn/start' && c.threadId === old && c.text === 'during'))
  assert.deepEqual(drv.turnEnds('s'), ['completed', 'completed'])
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8')).s, 'term-thread')
})

await scenario('从空闲的会话接走线程时，原会话来的 prompt 等交接完成，另起新线程而不碰被接走的线程', async ({ drv, calls, state }) => {
  await drv.prompt('a', 'a1')
  await drv.wait('a')
  const taken = calls().find(c => c.method === 'turn/start').threadId
  const adopted = drv.call('session/resume', { sessionId: 'b', agentSessionId: taken })
  await delay(100)
  await drv.prompt('a', 'a2')
  assert.deepEqual(await within(adopted, 5000, 'session/resume'), { sessionId: 'b', agentSessionId: taken })
  await drv.wait('a')
  await drv.prompt('b', 'b1')
  await drv.wait('b')
  const log = calls()
  const a2 = log.find(c => c.method === 'turn/start' && c.text === 'a2')
  assert(a2 && a2.threadId !== taken, `session a still ran on the taken thread ${a2?.threadId}`)
  assert.equal(log.find(c => c.method === 'turn/start' && c.text === 'b1')?.threadId, taken)
  assert.deepEqual(drv.turnEnds('a'), ['completed', 'completed'])
  assert.deepEqual(drv.turnEnds('b'), ['completed'])
  const map = JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8'))
  assert.equal(map.b, taken)
  assert.equal(map.a, a2.threadId)
})

await scenario('线程正被别的会话跑着：拒绝接手（-32002），那一轮照常结束', async ({ drv, calls }) => {
  await drv.prompt('c', 'slow')
  let thread
  for (let i = 0; i < 100 && !thread; i++) {
    thread = calls().find(c => c.method === 'turn/start')?.threadId
    if (!thread) await delay(20)
  }
  assert(thread, 'no turn started')
  await assert.rejects(drv.call('session/resume', { sessionId: 'd', agentSessionId: thread }), e => e.code === -32002)
  await drv.wait('c')
  assert.deepEqual(drv.turnEnds('c'), ['completed'])
})

await scenario('session/resume 与 prompt 同一次写入：prompt 不抢在接手前，接手成功且在接手的线程上开 turn；原会话同批的 prompt 另起新线程', async ({ drv, calls, state }) => {
  await drv.prompt('a', 'a1')
  await drv.wait('a')
  const taken = calls().find(c => c.method === 'turn/start').threadId
  await drv.prompt('s', 's1')
  await drv.wait('s')
  const [adopted, p1, p2] = drv.together(
    ['session/resume', { sessionId: 's', agentSessionId: taken }],
    ['session/prompt', { sessionId: 's', contentBlocks: [{ type: 'text', text: 's2' }] }],
    ['session/prompt', { sessionId: 'a', contentBlocks: [{ type: 'text', text: 'a2' }] }]
  )
  assert.deepEqual(await within(adopted, 5000, 'session/resume'), { sessionId: 's', agentSessionId: taken })
  await Promise.all([p1, p2])
  await drv.wait('s')
  await drv.wait('a')
  const log = calls()
  assert.equal(log.find(c => c.method === 'turn/start' && c.text === 's2')?.threadId, taken)
  const a2 = log.find(c => c.method === 'turn/start' && c.text === 'a2')
  assert(a2 && a2.threadId !== taken, `session a still ran on the taken thread ${a2?.threadId}`)
  assert.deepEqual(drv.turnEnds('s'), ['completed', 'completed'])
  assert.deepEqual(drv.turnEnds('a'), ['completed', 'completed'])
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'session-map.json'), 'utf8')).s, taken)
})

await scenario('两次接手同一线程排队、中间会话同批来了 prompt：后一次接手期间它也被挡住，所有 turn 都能结束', async ({ drv, calls }) => {
  await drv.prompt('a', 'a1')
  await drv.wait('a')
  const taken = calls().find(c => c.method === 'turn/start').threadId
  const [toB, toC, pb] = drv.together(
    ['session/resume', { sessionId: 'b', agentSessionId: taken }],
    ['session/resume', { sessionId: 'c', agentSessionId: taken }],
    ['session/prompt', { sessionId: 'b', contentBlocks: [{ type: 'text', text: 'b1' }] }]
  )
  assert.deepEqual(await within(toB, 5000, 'session/resume b'), { sessionId: 'b', agentSessionId: taken })
  const c = await within(toC.then(r => r, e => e), 5000, 'session/resume c')
  await pb
  await drv.wait('b')
  const b1 = calls().find(x => x.method === 'turn/start' && x.text === 'b1')
  if (c instanceof Error) {
    // b's prompt got going first: the thread stays with b.
    assert.equal(c.code, -32002)
    assert.equal(b1?.threadId, taken)
  } else {
    assert.deepEqual(c, { sessionId: 'c', agentSessionId: taken })
    assert(b1 && b1.threadId !== taken, `b ran on the thread c took (${b1?.threadId})`)
    await drv.prompt('c', 'c1')
    await drv.wait('c')
    assert.equal(calls().find(x => x.method === 'turn/start' && x.text === 'c1')?.threadId, taken)
  }
  assert.deepEqual(drv.turnEnds('b'), ['completed'])
})

report.write(`node ${process.version} · ${process.platform}/${process.arch} · ${new Date().toISOString()}`)
process.exit(report.failures ? 1 : 0)
