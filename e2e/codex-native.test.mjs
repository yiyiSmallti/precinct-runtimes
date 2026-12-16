// e2e: codex-native registration gating (M6 block 4 B2). Failure modes:
//  1. an unsupported or missing `codex` still registers codex-native —
//     the user picks an executor that cannot work.
//  2. a PATH entry that is a relative path or symlink-to-nowhere slips
//     past resolution.
//  3. native adapter runs write into the user's ~/.codex (they must not:
//     config.toml/CODEX_HOME stay untouched).
//  4. a real codex later on the inherited PATH masks removal of the fixture.
// Run: node e2e/codex-native.test.mjs   (report: e2e/report/codex-native.md)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Report, hostHarness, tmpdir, writeNodeCommand, writeNpmShim } from './harness.mjs'

const report = new Report('codex-native 登记门控与本机隔离', 'codex-native.md')
const sidecar = process.env.CODEX_TEST_SIDECAR || '/tmp/rt-bins/codex-sidecar'
if (!fs.existsSync(sidecar)) {
  console.error('build the sidecar first: go build -ldflags "-X main.providerID=codex -X main.version=0.1.0" -o /tmp/rt-bins/codex-sidecar .')
  process.exit(2)
}

function fakeCodex (dir, versionOutput) {
  return writeNodeCommand(dir, 'codex', `console.log(${JSON.stringify(versionOutput)})\n`)
}

async function gateCase (name, versionOutput, wantNative, source = 'local') {
  const work = tmpdir('codex-gate-')
  const binDir = path.join(work, 'bin')
  fs.mkdirSync(binDir)
  const fake = fakeCodex(binDir, versionOutput)
  const dataDir = path.join(work, 'data')
  const env = {
    ALCOVE_DATA_DIR: dataDir,
    PATH: binDir + path.delimiter + (process.env.PATH || '')
  }
  const localPrefs = source ? { value: { source, ...(source === 'local' && { commandPath: fake }) } } : {}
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
    const managed = h.registrations.find(r => r.kind === 'codex')
    if (source === 'managed') {
      if (managed) throw new Error('managed install requested but unavailable')
    } else if (!managed || fs.realpathSync(managed.env.PRECINCT_RUNTIME_BIN) !== fs.realpathSync(fake) ||
      managed.mode === 'native' || managed.args.includes('--native')) {
      throw new Error('managed mode did not reuse the selected executable with Alcove configuration')
    }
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
await gateCase('受支持版本 0.174.0（C4 真实运行验证过）：登记 codex-native', 'codex-cli 0.174.0', true)
await gateCase('不受支持版本 0.175.0：不登记 codex-native', 'codex-cli 0.175.0', false)
await gateCase('不受支持版本 0.170.0：不登记 codex-native', 'codex-cli 0.170.0', false)

await gateCase('未指定来源且未安装托管版本时复用本机命令，托管与本机配置分开', 'codex-cli 0.173.0', true, '')
await gateCase('明确指定托管安装且未安装时只登记 codex-native', 'codex-cli 0.173.0', true, 'managed')

// a previously registered codex-native is withdrawn once discovery fails
{
  const work = tmpdir('codex-gate-')
  const binDir = path.join(work, 'bin')
  fs.mkdirSync(binDir)
  const nodeBin = path.join(binDir, process.platform === 'win32' ? 'node.exe' : 'node')
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, nodeBin)
  else fs.symlinkSync(process.execPath, nodeBin)
  const fake = fakeCodex(binDir, 'codex-cli 0.173.0')
  const h = hostHarness(sidecar, {
    env: { ALCOVE_DATA_DIR: path.join(work, 'data'), PATH: binDir },
    answers: { 'settings.read': {}, 'settings.write': {} }
  })
  let err = null
  try {
    await h.hello()
    await h.waitFor(() => h.registrations.some((r) => r.kind === 'codex-native'), 12000)
    const submit = () => h.call('onUiAction', { contributionId: 'runtime', action: 'submit', payload: { values: {} } })
    fakeCodex(binDir, 'codex-cli 0.170.0')
    await submit()
    await h.waitFor(() => h.unregistrations.some((r) => r.kind === 'codex-native'), 4000)
    fs.rmSync(fake)
    fakeCodex(binDir, 'codex-cli 0.173.0')
    await submit()
    await h.waitFor(() => h.registrations.filter((r) => r.kind === 'codex-native').length === 2, 4000)
    fs.rmSync(fake)
    await submit()
    await h.waitFor(() => h.unregistrations.filter((r) => r.kind === 'codex-native').length === 2, 4000)
  } catch (e) { err = e } finally { h.kill() }
  report.step('本机 codex 降级或移除后撤销已登记的 codex-native，恢复后重新登记', err, '')
}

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

// Drive an actual prompt so the app-server is spawned in each mode.
for (const native of [true, false]) {
  const work = tmpdir('codex-child-')
  const marker = path.join(work, 'observed.json')
  const exe = writeNodeCommand(work, 'codex', `const fs = require('node:fs')
fs.writeFileSync(process.env.TEST_MARKER, JSON.stringify({
  openai: process.env.OPENAI_API_KEY === 'synthetic-openai',
  custom: process.env.OTHER_API_KEY === 'synthetic-other',
  hasCustom: 'OTHER_API_KEY' in process.env,
  managedHome: process.env.CODEX_HOME === process.env.PRECINCT_RUNTIME_STATE
}))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }))
})
`)
  const adapter = path.join(process.cwd(), 'adapter', 'codex', 'bin.js')
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, [adapter, ...(native ? ['--native'] : [])], {
    env: {
      PATH: process.env.PATH, HOME: work, TEST_MARKER: marker, PRECINCT_RUNTIME_BIN: exe,
      PRECINCT_RUNTIME_STATE: path.join(work, 'state'),
      OPENAI_API_KEY: 'synthetic-openai', OTHER_API_KEY: 'synthetic-other'
    }, stdio: ['pipe', 'ignore', 'pipe']
  })
  let err = null
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { cwd: work, provider: 'openai' } }) + '\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'test', contentBlocks: [] } }) + '\n')
    const deadline = Date.now() + 5000
    while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
    const obs = JSON.parse(fs.readFileSync(marker, 'utf8'))
    if (!obs.openai || obs.custom !== native || obs.hasCustom !== native || obs.managedHome === native) {
      throw new Error('app-server credential or home isolation mismatch')
    }
    if (fs.existsSync(path.join(work, '.codex'))) throw new Error('unexpected write to ~/.codex')
  } catch (e) { err = e } finally { child.kill() }
  report.step(native ? '本机 app-server 保留两种 API Key，用户主目录无写入' : '托管 app-server 只保留选中凭据并使用隔离目录', err)
}

// npm installs codex as codex.cmd on Windows; elsewhere a PATH symlink to
// the shim reaches the same discovery and --version probe.
{
  const work = tmpdir('codex-shim-')
  const npmDir = path.join(work, 'npm')
  const binDir = path.join(work, 'bin')
  fs.mkdirSync(binDir)
  const shim = writeNpmShim(npmDir, 'codex', '@openai/codex', 'console.log("codex-cli 0.173.0")\n')
  let pathDir = npmDir
  if (process.platform !== 'win32') {
    fs.symlinkSync(shim, path.join(binDir, 'codex'))
    pathDir = binDir
  }
  const h = hostHarness(sidecar, {
    env: { ALCOVE_DATA_DIR: path.join(work, 'data'), PATH: pathDir + path.delimiter + (process.env.PATH || '') },
    answers: { 'settings.read': {}, 'settings.write': {} }
  })
  let err = null
  let detail = ''
  try {
    await h.hello()
    const nat = await h.waitFor(() => h.registrations.find((r) => r.kind === 'codex-native'), 12000)
    detail = path.basename(nat.env.PRECINCT_RUNTIME_BIN)
    if (fs.realpathSync.native(nat.env.PRECINCT_RUNTIME_BIN) !== fs.realpathSync.native(shim)) {
      throw new Error(`PRECINCT_RUNTIME_BIN ${nat.env.PRECINCT_RUNTIME_BIN}`)
    }
  } catch (e) { err = e } finally { h.kill() }
  report.step('PATH 上的 npm 垫片 codex.cmd：解析到 cli.js 由 node 探测版本，登记 codex-native', err, detail)
}

// The adapter starts app-server through the shim's script with node, so
// quoted -c overrides reach codex verbatim instead of through cmd.exe.
{
  const work = tmpdir('codex-shim-')
  const marker = path.join(work, 'argv.json')
  const shim = writeNpmShim(path.join(work, 'npm'), 'codex', '@openai/codex', `const fs = require('node:fs')
fs.writeFileSync(process.env.TEST_MARKER, JSON.stringify(process.argv.slice(2)))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }))
})
`)
  const gitRoot = path.join(work, 'wt "git" & dir')
  const adapter = path.join(process.cwd(), 'adapter', 'codex', 'bin.js')
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, [adapter, '--native'], {
    env: {
      PATH: process.env.PATH, HOME: work, TEST_MARKER: marker, PRECINCT_RUNTIME_BIN: shim,
      PRECINCT_RUNTIME_STATE: path.join(work, 'state'), ALCOVE_WORKTREE_GIT_WRITABLE: gitRoot
    }, stdio: ['pipe', 'ignore', 'pipe']
  })
  let err = null
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { cwd: work, provider: 'openai' } }) + '\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'test', contentBlocks: [] } }) + '\n')
    const deadline = Date.now() + 5000
    while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
    const argv = JSON.parse(fs.readFileSync(marker, 'utf8'))
    const want = ['app-server', '--listen', 'stdio://', '-c', `sandbox_workspace_write.writable_roots+=[${JSON.stringify(gitRoot)}]`]
    if (JSON.stringify(argv) !== JSON.stringify(want)) throw new Error(`argv ${JSON.stringify(argv)}`)
  } catch (e) { err = e } finally { child.kill() }
  report.step('npm 垫片 codex.cmd：app-server 由 node 启动背后的 cli.js，-c 参数原样传入', err)
}

report.write(`node ${process.version} · ${process.platform}/${process.arch} · ${new Date().toISOString()}`)
process.exit(report.failures ? 1 : 0)
