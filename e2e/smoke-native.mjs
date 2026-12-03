// Real smoke: codex-native and claude-code-native through the real adapters
// and the real CLI binaries, in a scratch git worktree, with a test bridge
// that answers one approval. Raw logs kept under outputs/adr0008-block4-smoke/.
// Run: node e2e/smoke-native.mjs [codex|claude]   (default: both)
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import os from 'node:os'

const outRoot = path.join(process.cwd(), 'outputs', 'adr0008-block4-smoke')
fs.mkdirSync(outRoot, { recursive: true })
const which = process.argv[2] || 'both'

function fakeBridge (socketPath, seen) {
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
          seen.push(msg.params)
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { outcome: 'allowed-once' } }) + '\n')
        }
      }
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve(server))
  })
}

function drive (adapterPath, args, env, logFile) {
  const log = fs.createWriteStream(logFile)
  const child = spawn(process.execPath, [adapterPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const events = []
  let buf = ''
  let nextId = 0
  const pending = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    log.write('[stdout] ' + chunk.replace(/\n$/, '').split('\n').join('\n[stdout] ') + '\n')
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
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
  child.stderr.on('data', (d) => log.write('[stderr] ' + String(d)))
  return {
    child, events, log,
    call (method, params) {
      const id = ++nextId
      log.write('[stdin] ' + JSON.stringify({ id, method }) + '\n')
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    },
    kill () { try { child.kill() } catch {} }
  }
}

function waitFor (fn, ms, what) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const t = setInterval(() => {
      if (fn()) { clearInterval(t); resolve() } else if (Date.now() - start > ms) {
        clearInterval(t); reject(new Error('timeout waiting for ' + what))
      }
    }, 200)
  })
}

async function smoke (name, adapterRel, binEnv, promptText, markerFile) {
  const dir = path.join(outRoot, name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  // scratch git worktree
  execFileSync('git', ['init'], { cwd: dir })
  execFileSync('git', ['add', '--all'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=smoke@x', '-c', 'user.name=smoke', 'commit', '--allow-empty', '-m', 'init'], { cwd: dir })
  // claude native respects the user's own config chain — project settings
  // included. This machine's user settings run in defaultMode:auto (never
  // prompts), so the scratch project pins defaultMode:default, which is
  // what makes real claude consult the permission MCP for out-of-cwd writes.
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'default' } }))
  // unix socket paths have a ~104 char limit on macOS: keep them in a
  // short tmpdir, not the (long) scratch dir.
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smk-'))
  const bridgePath = path.join(sockDir, 'b.sock')
  const seen = []
  const bridge = await fakeBridge(bridgePath, seen)
  const logFile = path.join(outRoot, name + '.log')
  const adapterPath = path.join(process.cwd(), adapterRel)
  const stateDir = path.join(dir, 'state')
  let bin = process.env[binEnv]
  if (!bin) {
    const want = binEnv === 'SMOKE_CODEX_BIN' ? 'codex' : 'claude'
    try { bin = execFileSync('which', [want]).toString().trim() } catch {}
  }
  const drv = drive(adapterPath, ['--native'], {
    PRECINCT_RUNTIME_BIN: bin,
    PRECINCT_RUNTIME_STATE: stateDir,
    PRECINCT_RUNTIME_DATA_DIR: dir,
    ALCOVE_BRIDGE_HOST: bridgePath,
    ALCOVE_BRIDGE_HOST_TOKEN: 'smoke-tok'
  }, logFile)
  const outcome = { name, ok: false, detail: '', approvals: 0 }
  // the outside path must be outside the cwd but not in /tmp (macOS seatbelt
  // allows all of /tmp): use a sibling scratch dir next to the worktree.
  const outsideDir = path.join(dir, '..', name + '-elsewhere')
  fs.mkdirSync(outsideDir, { recursive: true })
  const outsideMarker = path.join(outsideDir, 'outside-marker.txt')
  try { fs.rmSync(outsideMarker, { force: true }) } catch {}
  try {
    await drv.call('initialize', { cwd: dir })
    const fullPrompt = promptText + ' Then, using a shell command, write the exact text "outside" into the file ' + outsideMarker + ' (it is outside this directory).'
    await drv.call('session/prompt', { sessionId: 'smoke', contentBlocks: [{ type: 'text', text: fullPrompt }] })
    await waitFor(() => fs.existsSync(path.join(dir, markerFile)) && fs.existsSync(outsideMarker), 240000, 'both markers written')
    outcome.ok = true
    outcome.detail = markerFile + ' written; outside marker: ' + fs.existsSync(outsideMarker) + '; content: ' + JSON.stringify(fs.readFileSync(path.join(dir, markerFile), 'utf8').slice(0, 80))
    outcome.approvals = seen.length
    if (seen.length < 1) {
      outcome.ok = false
      outcome.detail += ' — but no approval reached the bridge'
    }
  } catch (e) {
    outcome.detail = 'FAILED: ' + e.message
  }
  drv.kill()
  bridge.close()
  await new Promise((r) => setTimeout(r, 500))
  drv.log.end()
  return outcome
}

const results = []
if (which === 'both' || which === 'codex') {
  results.push(await smoke(
    'codex-native', 'adapter/codex/bin.js', 'SMOKE_CODEX_BIN',
    'Create a file named smoke-marker.txt containing exactly the text: codex-native smoke ok — then stop.',
    'smoke-marker.txt'
  ))
}
if (which === 'both' || which === 'claude') {
  results.push(await smoke(
    'claude-code-native', 'adapter/claude-code/bin.js', 'SMOKE_CLAUDE_BIN',
    'Create a file named smoke-marker.txt containing exactly the text: claude-code-native smoke ok — then stop.',
    'smoke-marker.txt'
  ))
}
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name} — ${r.detail} (approvals seen: ${r.approvals})`)
}
process.exit(results.every((r) => r.ok) ? 0 : 1)
