// e2e: codex-native registration gating (M6 block 4 B2). Failure modes:
//  1. an unsupported or missing `codex` still registers codex-native —
//     the user picks an executor that cannot work.
//  2. a PATH entry that is a relative path or symlink-to-nowhere slips
//     past resolution.
//  3. native adapter runs write into the user's ~/.codex (they must not:
//     config.toml/CODEX_HOME stay untouched).
// Run: node e2e/codex-native.test.mjs   (report: e2e/report/codex-native.md)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Report, hostHarness, tmpdir, writeFakeCommand } from './harness.mjs'

const report = new Report('codex-native 登记门控与本机隔离', 'codex-native.md')
const sidecar = '/tmp/rt-bins/codex-sidecar'
if (!fs.existsSync(sidecar)) {
  console.error('build the sidecar first: go build -ldflags "-X main.providerID=codex -X main.version=0.1.0" -o /tmp/rt-bins/codex-sidecar .')
  process.exit(2)
}

function fakeCodex (dir, versionOutput) {
  return writeFakeCommand(dir, process.platform === 'win32' ? 'codex' : 'codex',
    `#!/usr/bin/env node\nconsole.log(${JSON.stringify(versionOutput)})\n`)
}

async function gateCase (name, versionOutput, wantNative) {
  const work = tmpdir('codex-gate-')
  const binDir = path.join(work, 'bin')
  fs.mkdirSync(binDir)
  const fake = fakeCodex(binDir, versionOutput)
  const dataDir = path.join(work, 'data')
  const env = {
    ALCOVE_DATA_DIR: dataDir,
    PATH: binDir + path.delimiter + (process.env.PATH || '')
  }
  const localPrefs = { value: { source: 'local', commandPath: fake } }
  const h = hostHarness(sidecar, {
    env,
    answers: { 'settings.read': localPrefs, 'settings.write': {} }
  })
  let err = null
  try {
    await h.hello()
    await h.waitFor(() => h.registrations.length > 0, 12000)
    // native registration is sequential right after the managed one; give it
    // a moment to either arrive or be skipped by the gate.
    await h.waitFor(() => h.registrations.some((r) => r.kind === 'codex-native'), 4000).catch(() => {})
    const kinds = h.registrations.map((r) => r.kind)
    const hasNative = kinds.includes('codex-native')
    if (hasNative !== wantNative) {
      throw new Error(`registrations ${kinds}, native ${hasNative}, want ${wantNative}`)
    }
    if (hasNative) {
      const nat = h.registrations.find((r) => r.kind === 'codex-native')
      if (nat.mode !== 'native') throw new Error(`mode ${nat.mode}`)
      if (nat.readOnly !== true) throw new Error('readOnly not true')
      if (!nat.args?.includes('--native')) throw new Error('missing --native arg')
    }
  } catch (e) { err = e } finally { h.kill() }
  report.step(name, err, '')
}

// managed registration needs a resolvable binary: the local fake serves as
// both the managed-source binary (via prefs) and the PATH candidate.
await gateCase('受支持版本 0.173.0：登记 codex-native（mode native、readOnly、--native）', 'codex-cli 0.173.0', true)
await gateCase('受支持版本 0.172.x：登记 codex-native', '0.172.1', true)
await gateCase('不受支持版本 0.170.0：不登记 codex-native', 'codex-cli 0.170.0', false)

// absent codex on PATH: empty bin dir without the fake
{
  const work = tmpdir('codex-gate-')
  const binDir = path.join(work, 'bin')
  fs.mkdirSync(binDir)
  // a codex binary exists for the managed kind (prefs), but PATH has none:
  // put the fake outside PATH and point command_path at it.
  const hidden = path.join(work, 'hidden')
  fs.mkdirSync(hidden)
  const fake = fakeCodex(hidden, 'codex-cli 0.173.0')
  const h = hostHarness(sidecar, {
    env: { ALCOVE_DATA_DIR: path.join(work, 'data'), PATH: binDir },
    answers: { 'settings.read': { value: { source: 'local', commandPath: fake } }, 'settings.write': {} }
  })
  let err = null
  try {
    await h.hello()
    await h.waitFor(() => h.registrations.length > 0, 12000)
    const kinds = h.registrations.map((r) => r.kind)
    if (kinds.includes('codex-native')) throw new Error('codex-native registered without codex on PATH')
    if (!kinds.includes('codex')) throw new Error(`managed codex missing: ${kinds}`)
  } catch (e) { err = e } finally { h.kill() }
  report.step('PATH 没有 codex：不登记 codex-native（托管仍登记）', err, '')
}

// native adapter leaves a fake HOME's .codex untouched: run the adapter
// with --native against the fake codex and inspect the HOME afterwards.
{
  const work = tmpdir('codex-native-home-')
  const binDir = path.join(work, 'bin')
  fs.mkdirSync(binDir)
  // fake codex that speaks just enough app-server: it never answers,
  // the point is only that the adapter must not write ~/.codex.
  writeFakeCommand(binDir, 'codex', `#!/usr/bin/env node
const lines = []
process.stdin.on('data', () => {})
setInterval(() => {}, 1000)
`)
  const fakeHome = path.join(work, 'home')
  fs.mkdirSync(fakeHome)
  const state = path.join(work, 'state')
  fs.mkdirSync(state)
  const adapter = path.join(process.cwd(), 'adapter', 'codex', 'bin.js')
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, [adapter, '--native'], {
    env: {
      ...process.env,
      PRECINCT_RUNTIME_BIN: path.join(binDir, 'codex'),
      PRECINCT_RUNTIME_STATE: state,
      PRECINCT_RUNTIME_DATA_DIR: work,
      HOME: fakeHome,
      ALCOVE_WORKTREE_GIT_WRITABLE: '/tmp/wtgit-x'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let err = null
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { cwd: work } }) + '\n')
    await new Promise((resolve) => setTimeout(resolve, 2500))
    child.kill()
    const dotCodex = path.join(fakeHome, '.codex')
    if (fs.existsSync(dotCodex)) {
      throw new Error(`fake HOME .codex was written: ${fs.readdirSync(dotCodex)}`)
    }
  } catch (e) { err = e } finally { try { child.kill() } catch {} }
  report.step('本机模式运行不写 ~/.codex', err, '')
}

report.write(`node ${process.version} · ${process.platform}/${process.arch} · ${new Date().toISOString()}`)
process.exit(report.failures ? 1 : 0)
