// Failure modes exercised through the packaged sidecar and pinned dsh:
// - A bad download is registered, or a failed update replaces the working tree.
// - A fresh profile needs pnpm, drops Alcove env, or loads bundles out of order.
// - Disabled/incompatible bundles still load, or an invalid profile starts anyway.
// - A legacy profile keeps dead tarball references, loses node_modules, or
//   resumes an empty conversation instead of sending the old turn to the model.
// - Removing a workspace leaves its profile behind or deletes unrelated data.
// Run with node --test e2e/dsh.test.mjs. Set PRECINCT_E2E_DSH_LEGACY_SEED
// to a legacy seed root. PRECINCT_E2E_DSH_ARCHIVE overrides the local builder.
// PRECINCT_E2E_DSH_LOCAL_BIN selects an installed dsh for the no-listener test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fakeDeepSeek, listen, rpcProcess, waitFor } from './dsh-harness.mjs'
import { repoRoot, tmpdir } from './harness.mjs'

const version = '0.2.1-rc.5'
const bridge = '@precinct/alcove-bridge'
const entry = 'dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
const platforms = { 'darwin-arm64': 'tar.gz', 'darwin-amd64': 'tar.gz', 'windows-amd64': 'zip' }
const platform = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`
const route = { provider: 'deepseek-official', model: 'deepseek-flash' }
const locks = ['pnpm-lock.yaml', 'node_modules/.pnpm/lock.yaml']
const tracePreload = fileURLToPath(new URL('./fixtures/dsh-trace.cjs', import.meta.url))

const read = file => fs.readFileSync(file, 'utf8')
const json = file => JSON.parse(read(file))
const writeJSON = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
const packageDir = (profile, name) => path.join(profile, 'node_modules', name)
const profileDir = (data, name) => path.join(data, 'dsh', 'profiles', name)

function run (command, args) {
  return execFileSync(command, args, { cwd: repoRoot, encoding: 'utf8', timeout: 600_000, stdio: ['ignore', 'pipe', 'inherit'] }).trim()
}

function stagePlugin (root) {
  run(process.execPath, ['bundle/stage.mjs', root, '', 'dsh'])
  const dir = path.join(root, 'dsh')
  const pkg = json(path.join(dir, 'package.json'))
  assert.equal(pkg.name, '@precinct/dsh')
  assert.deepEqual(pkg.alcove.capabilities.toSorted(), ['runtime_provider', 'settings_page', 'workspace_hook'])
  assert.deepEqual(pkg.alcove.profiles, [])
  assert.equal(pkg.engines?.dsh, undefined)
  assert.equal(pkg.dsh, undefined)
  assert.ok(pkg.files.includes('bridge'), 'npm pack must include the bridge')
  const binary = path.join(dir, pkg.alcove.sidecar[process.platform === 'win32' ? 'windows' : 'darwin'])
  run('go', ['build', '-buildvcs=false', '-ldflags', `-X main.providerID=dsh -X main.version=${pkg.version}`, '-o', binary, '.'])
  return { binary, pkg, bridgeDir: path.join(dir, 'bridge') }
}

let archiveRoot
let builtArchive
after(() => {
  if (archiveRoot) fs.rmSync(archiveRoot, { recursive: true, force: true })
})

function runtimeArchive () {
  const format = platforms[platform]
  assert.ok(format, `No managed dsh archive is released for ${platform}`)
  const override = process.env.PRECINCT_E2E_DSH_ARCHIVE
  if (!override && !builtArchive) {
    archiveRoot ??= tmpdir('dsh-archive-')
    builtArchive = run('bash', ['dsh/build-archive.sh', platform, archiveRoot])
  }
  const archive = override ? path.resolve(override) : builtArchive
  assert.ok(archive.endsWith(`.${format}`), `Expected a ${format} archive for ${platform}`)
  return archive
}

async function archiveRelease (t, root) {
  const archive = runtimeArchive()
  const size = fs.statSync(archive).size
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(archive)) hash.update(chunk)
  const digest = hash.digest('hex')
  const downloads = []
  const url = await listen(t, async (request, response) => {
    if (request.method !== 'GET' || request.url !== '/dsh') {
      response.writeHead(404).end()
      return
    }
    downloads.push(request.url)
    response.writeHead(200, { 'Content-Length': size, 'Content-Type': 'application/octet-stream' })
    await pipeline(fs.createReadStream(archive), response)
  })
  const releases = json(path.join(repoRoot, 'releases.json'))
  const file = path.join(root, 'releases.json')
  return {
    file,
    downloads,
    write (sha256 = digest) {
      releases.dsh = {
        version,
        assets: Object.fromEntries(Object.entries(platforms).map(([plat, assetFormat]) => [
          plat, { url: url + '/dsh', sha256, format: assetFormat, tree: true, entry }
        ]))
      }
      writeJSON(file, releases)
    }
  }
}

function isolatedEnv (root) {
  const home = path.join(root, 'home')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(home)
  fs.mkdirSync(bin)
  const env = { HOME: home, USERPROFILE: home, ALCOVE_NODE: process.execPath, CI: '1' }
  if (process.platform === 'win32') {
    const system = process.env.SystemRoot
    Object.assign(env, { SystemRoot: system, ComSpec: process.env.ComSpec, TEMP: root, TMP: root })
    fs.copyFileSync(process.execPath, path.join(bin, 'node.exe'))
    env.PATH = [bin, path.join(system, 'System32')].join(path.delimiter)
  } else {
    fs.symlinkSync(process.execPath, path.join(bin, 'node'))
    Object.assign(env, { PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter), TMPDIR: root })
  }
  return env
}

function sidecar (plugin, env, data, releaseFile) {
  return rpcProcess(plugin.binary, [], {
    env: { ...env, ALCOVE_DATA_DIR: data, ALCOVE_RUNTIME_RELEASES_FILE: releaseFile },
    hostAnswers: { 'settings.read': { value: null }, 'settings.write': {}, 'ui.update': {}, 'runtime.register': {}, 'runtime.unregister': {} }
  })
}

function action (host, action, payload) {
  return host.request('onUiAction', { contributionId: 'runtime', action, payload })
}

function bridgeIsShipped (profile, plugin) {
  const installed = packageDir(profile, bridge)
  assert.equal(fs.lstatSync(installed).isSymbolicLink(), false)
  for (const file of ['package.json', 'cordis.patch.yml', 'lib/index.js']) {
    assert.equal(read(path.join(installed, file)), read(path.join(plugin.bridgeDir, file)), `installed bridge ${file}`)
  }
}

function fixtureBundle (dir, id, range, { invalid = false } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const name = `@precinct/e2e-${id}`
  writeJSON(path.join(dir, 'package.json'), {
    name,
    version: '1.0.0',
    type: 'module',
    exports: { '.': './index.js', './cordis.patch.yml': './cordis.patch.yml' },
    engines: { dsh: range },
    dsh: { bundle: { patch: './cordis.patch.yml' } }
  })
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), invalid ? '- insert: [\n' : `- insert:\n    - id: e2e-${id}\n      name: '${name}'\n`)
  fs.writeFileSync(path.join(dir, 'index.js'), `import { appendFileSync } from 'node:fs'
export function apply () { appendFileSync(process.env.PRECINCT_E2E_DSH_BUNDLES, ${JSON.stringify(`${name}\n`)}) }
`)
  return { dir, name }
}

function runtime (t, root, registration, env, { data, profile, cwd, bundles = [], model }) {
  const trace = path.join(root, 'node.jsonl')
  const applied = path.join(root, 'bundles.txt')
  const peer = rpcProcess(registration.command, registration.args, {
    cwd,
    env: {
      ...env,
      ...registration.env,
      ALCOVE_DATA_DIR: data,
      ALCOVE_PROFILE: profile,
      ALCOVE_PLUGIN_PACKAGES: bundles.map(bundle => bundle.dir).join(path.delimiter),
      ALCOVE_DEFAULT_MODEL: JSON.stringify(route),
      DEEPSEEK_BASE_URL: model?.url ?? 'http://127.0.0.1:1',
      DEEPSEEK_API_KEY: 'test-only-placeholder',
      NODE_OPTIONS: `--require="${tracePreload}"`,
      PRECINCT_E2E_DSH_TRACE: trace,
      PRECINCT_E2E_DSH_BUNDLES: applied
    }
  })
  t.after(() => peer.stop())
  return { ...peer, trace, applied }
}

async function initialize (peer, cwd) {
  const ready = await peer.request('initialize', { cwd, ...route })
  assert.equal(ready.serverInfo.name, 'deepseek-harness-sdk-runtime')
}

function checkLaunch (peer, registration, profile, fresh) {
  const rows = read(peer.trace).trim().split('\n').map(JSON.parse)
  assert.ok(rows.length > 0, 'observe the real Node process')
  assert.ok(!rows.some(row => row.type === 'pnpm'), 'profile synchronization invoked pnpm')
  const expectedEntry = fs.realpathSync(registration.env.PRECINCT_RUNTIME_BIN)
  const cli = rows.filter(row => row.entry && fs.realpathSync(row.entry) === expectedEntry)
  assert.ok(cli.some(row => row.args.includes('--dump-config') &&
    row.args.includes(profile) && !row.args.includes('--from-default-profile')), 'validate the synchronized profile')
  if (fresh) {
    assert.ok(cli.some(row => row.args.includes('--from-default-profile') && row.args.includes('sdk')), 'copy the SDK template')
  }
  const launch = cli.find(row => row.args.includes(profile) && !row.args.includes('--dump-config'))
  assert.ok(launch, 'start the pinned dsh CLI with the selected profile')
  assert.equal(launch.telemetryDisabled, '1')
  assert.equal(launch.updateNotifierDisabled, '1')
  assert.equal(launch.npmUpdateNotifier, 'false')
}

async function turn (peer, sessionId, text, reply) {
  const start = peer.notifications.length
  const { messageId } = await peer.request('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] })
  assert.ok(messageId, 'dsh must accept the prompt')
  await peer.request('session/wait', { sessionId })
  const events = () => peer.notifications.slice(start)
    .filter(msg => msg.method === 'session.event' && msg.params.sessionId === sessionId)
    .map(msg => msg.params.event)
  const end = await waitFor(() => events().find(event => event.type === 'turn/end'), `turn/end for ${sessionId}`)
  assert.equal(end.data.reason.kind, 'completed', end.data.reason.message)
  assert.ok(events().some(event => event.type === 'assistant/message' &&
    event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('') === reply),
  'dsh must emit the streamed model reply as a durable message')
}

function messageIndex (request, role, text, after = -1) {
  return request.messages.findIndex((message, i) => {
    if (i <= after || message.role !== role) return false
    const content = typeof message.content === 'string'
      ? message.content
      : message.content.filter(block => block.type === 'text').map(block => block.text).join('')
    return content.includes(text)
  })
}

function readLegacySeed () {
  const seed = process.env.PRECINCT_E2E_DSH_LEGACY_SEED
  assert.ok(seed, 'Set PRECINCT_E2E_DSH_LEGACY_SEED to the pre-P5 legacy seed root')
  const dir = path.resolve(seed)
  const manifest = json(path.join(dir, 'manifest.json'))
  const { workspaceId, taskId, sessionId, bridgeVersion, prompt, reply } = manifest
  for (const id of [workspaceId, taskId, sessionId]) assert.match(id, /^[\w-]+$/)
  for (const value of [bridgeVersion, prompt, reply]) assert.ok(value)
  const data = path.join(dir, 'data')
  const workspace = json(path.join(data, 'workspaces.json')).find(item => item.id === workspaceId)
  assert.ok(workspace, 'legacy workspace record')
  assert.equal(workspace.profile, `ws-${workspaceId}`)
  const workspaceDir = path.join(dir, 'workspace')
  assert.ok(fs.statSync(workspaceDir).isDirectory(), 'seed workspace directory')
  const task = json(path.join(data, 'tasks.json')).workspaces[workspaceId].find(item => item.id === taskId)
  assert.ok(task, 'legacy task record')
  assert.equal(task.runtime ?? '', '')
  const history = json(path.join(data, 'tasks', workspaceId, `${taskId}.json`)).entries
  assert.ok(history.some(item => item.kind === 'user' && item.text === prompt))
  assert.ok(history.some(item => item.kind === 'assistant' && item.text === reply))

  const profile = profileDir(data, workspace.profile)
  const oldPackage = json(path.join(packageDir(profile, bridge), 'package.json'))
  assert.equal(oldPackage.version, bridgeVersion)
  const spec = json(path.join(profile, 'package.json')).dependencies[bridge]
  assert.match(spec, /^file:.*alcove-bridge\.tgz$/)
  const oldArchive = spec.slice('file:'.length)
  assert.ok(path.posix.isAbsolute(oldArchive) || path.win32.isAbsolute(oldArchive),
    'legacy manifest must name the old absolute tarball')
  const oldRelative = read(path.join(profile, locks[0])).match(/version:\s*['"]?file:(\.\.[^\r\n'"]*alcove-bridge\.tgz)['"]?/i)?.[1]
  assert.ok(oldRelative, 'the legacy lockfile must contain a relative tarball resolution')
  for (const lock of locks) {
    const contents = read(path.join(profile, lock))
    assert.ok(contents.includes(spec) && contents.includes(`file:${oldRelative}`), `${lock} must have both old tarball references`)
  }

  const sessions = path.join(data, 'dsh', 'sessions')
  const files = fs.readdirSync(sessions).flatMap(project => {
    const session = path.join(sessions, project, sessionId)
    if (!fs.existsSync(session)) return []
    return fs.readdirSync(session).filter(file => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(file)).map(file => path.join(session, file))
  })
  assert.ok(files.some(file => fs.statSync(file).size > 0), 'legacy runtime session log')
  return { data, workspace, workspaceDir, manifest, oldArchive, oldRelative, files }
}

function copyLegacyDSH (seed, target) {
  // Move the old archive references in the copy to a missing installation
  // path, while preserving the exact old session.
  const data = path.join(target, 'data')
  const cwd = path.join(target, 'workspace')
  fs.cpSync(path.join(seed.data, 'dsh'), path.join(data, 'dsh'), { recursive: true, verbatimSymlinks: true })
  fs.cpSync(seed.workspaceDir, cwd, { recursive: true, verbatimSymlinks: true })
  const profile = profileDir(data, seed.workspace.profile)
  const oldArchive = path.join(target, 'old Alcove.app', 'runtime', 'alcove-bridge.tgz')
  const oldRelative = path.relative(profile, oldArchive).split(path.sep).join('/')
  assert.ok(!fs.existsSync(oldArchive))
  const pj = path.join(profile, 'package.json')
  const manifest = json(pj)
  manifest.dependencies[bridge] = `file:${oldArchive}`
  writeJSON(pj, manifest)
  for (const lock of locks) {
    const file = path.join(profile, lock)
    fs.writeFileSync(file, read(file).replaceAll(seed.oldArchive, oldArchive).replaceAll(seed.oldRelative, oldRelative))
  }
  const retained = path.join(profile, 'node_modules', 'retained-by-migration.txt')
  fs.writeFileSync(retained, 'An existing node_modules entry survives migration.\n')
  return { data, profile, cwd, retained }
}

function checkRewrittenBridge (profile, plugin) {
  bridgeIsShipped(profile, plugin)
  const spec = json(path.join(profile, 'package.json')).dependencies[bridge]
  assert.match(spec, /^file:/)
  assert.equal(fs.realpathSync(path.resolve(profile, spec.slice('file:'.length))), fs.realpathSync(plugin.bridgeDir))
  for (const lock of locks) {
    const contents = read(path.join(profile, lock))
    assert.doesNotMatch(contents, /alcove-bridge\.tgz/i, `${lock} must drop all old tarball references`)
    assert.match(contents, /@precinct\/alcove-bridge/)
    const absolute = plugin.bridgeDir.split(path.sep).join('/')
    const relative = path.relative(profile, plugin.bridgeDir).split(path.sep).join('/')
    assert.ok(contents.includes(`file:${absolute}`) || contents.includes(`file:${relative}`),
      `${lock} must reference the shipped bridge directory`)
  }
}

async function resumeLegacy (t, root, registration, env, seed, plugin, model) {
  const copy = copyLegacyDSH(seed, fs.mkdtempSync(path.join(root, 'legacy-')))
  assert.notEqual(json(path.join(plugin.bridgeDir, 'package.json')).version, seed.manifest.bridgeVersion)
  const sessionId = seed.manifest.sessionId
  const peer = runtime(t, fs.mkdtempSync(path.join(root, 'boot-')), registration, env, {
    data: copy.data,
    profile: seed.workspace.profile,
    cwd: copy.cwd,
    model
  })
  await initialize(peer, copy.cwd)
  checkRewrittenBridge(copy.profile, plugin)
  assert.equal(read(copy.retained), 'An existing node_modules entry survives migration.\n')
  await peer.request('session/resume', { sessionId })
  const { cwd } = await peer.request('session/working-directory/set', { sessionId, path: copy.cwd })
  assert.equal(fs.realpathSync(cwd), fs.realpathSync(copy.cwd))
  checkLaunch(peer, registration, seed.workspace.profile, false)
  return { peer, copy }
}

test('legacy seed contains the real pre-P5 profile, transcript and session', () => {
  readLegacySeed()
})

test('local dsh launches, adopts the legacy profile and resumes its session without a server', async t => {
  const seed = readLegacySeed()
  const root = fs.realpathSync(tmpdir('precinct-dsh-local-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = isolatedEnv(root)
  const plugin = stagePlugin(root)
  const localOverride = process.env.PRECINCT_E2E_DSH_LOCAL_BIN
  let bin
  if (localOverride) {
    bin = fs.realpathSync(localOverride)
  } else {
    const extracted = fs.mkdtempSync(path.join(root, 'archive-'))
    run('tar', ['-xf', runtimeArchive(), '-C', extracted])
    bin = path.join(extracted, entry)
  }
  const host = sidecar(plugin, env, path.join(root, 'host-data'))
  try {
    await host.request('hello', { protocol: 1, alcoveVersion: '0.1.7', grantedCaps: plugin.pkg.alcove.capabilities })
    const notifications = method => host.notifications.filter(message => message.method === method)
    await waitFor(() => notifications('ui.update')[0], 'the local dsh settings page')
    await action(host, 'submit', { values: { source: 'local', command_path: bin } })
    const registration = (await waitFor(() => notifications('runtime.register')[0], 'supported local dsh registration')).params
    assert.equal(registration.kind, 'dsh')
    assert.equal(registration.env.PRECINCT_RUNTIME_BIN, bin)
    assert.equal(registration.readOnly ?? false, false)

    const { peer } = await resumeLegacy(t, root, registration, env, seed, plugin)
    await peer.request('session/wait', { sessionId: seed.manifest.sessionId })
    await assert.rejects(peer.request('session/resume', { sessionId: seed.manifest.sessionId }), /already open/i)
    await peer.request('shutdown', {})
    assert.equal((await peer.stop()).code, 0)

    const unsupported = path.join(root, 'unsupported.cjs')
    fs.writeFileSync(unsupported, 'console.log("0.2.2-rc.1")\n')
    await action(host, 'submit', { values: { source: 'local', command_path: unsupported } })
    assert.equal(notifications('runtime.unregister')[0]?.params.kind, 'dsh')
    assert.equal(notifications('runtime.register').length, 1)
    assert.ok(notifications('ui.update').at(-1).params.data.sections.some(section => section.description?.includes('0.2.2-rc.1')),
      'the settings page must explain the rejected local version')
  } finally {
    await host.stop()
  }
})

test('@precinct/dsh managed archive and runtime', async t => {
  const root = fs.realpathSync(tmpdir('precinct-dsh-e2e-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = isolatedEnv(root)
  const archive = await archiveRelease(t, root)
  const plugin = stagePlugin(root)
  const data = path.join(root, 'data')
  const cwd = path.join(root, 'workspace')
  fs.mkdirSync(cwd)
  const store = path.join(data, 'managed-runtime', 'dsh')
  const pointerFile = path.join(store, 'current.json')
  const profile = 'ws-e2e-dsh'
  archive.write('0'.repeat(64))
  const host = sidecar(plugin, env, data, archive.file)
  let registration
  const regs = () => host.notifications.filter(message => message.method === 'runtime.register')
  const pages = () => host.notifications.filter(message => message.method === 'ui.update')
  try {
    const hello = await host.request('hello', { protocol: 1, alcoveVersion: '0.1.7', grantedCaps: plugin.pkg.alcove.capabilities })
    assert.equal(hello.name, plugin.pkg.name)
    assert.equal(hello.version, plugin.pkg.version)
    await waitFor(() => pages()[0], 'the sidecar settings page')

    async function badDownload (operation) {
      const start = pages().length
      const before = archive.downloads.length
      await action(host, operation)
      await waitFor(() => pages().slice(start).find(message => message.params.data.sections.some(
        section => /SHA-256 mismatch/i.test(section.description))), `${operation} checksum rejection`)
      assert.equal(archive.downloads.length, before + 1)
      assert.ok(!fs.readdirSync(store).some(name => name.startsWith('.stage-')), 'failed download must clean its stage')
    }

    await t.test('reject a bad pin, install the real tree, and keep it after a bad update', async () => {
      await badDownload('install')
      assert.ok(!fs.existsSync(pointerFile))
      assert.equal(regs().length, 0)

      archive.write()
      await action(host, 'install')
      registration = (await waitFor(() => regs()[0], 'registration after verified download')).params
      const pointer = json(pointerFile)
      assert.equal(pointer.version, version)
      const [folder, ...relativeEntry] = pointer.executable.split('/')
      assert.match(folder, /^0\.2\.1-rc\.5-[0-9a-f]{8}$/)
      assert.equal(relativeEntry.join('/'), entry)
      assert.equal(registration.kind, 'dsh')
      assert.equal(registration.readOnly ?? false, false)
      assert.equal(registration.command, plugin.binary)
      assert.deepEqual(registration.args, ['adapter'])
      assert.equal(registration.env.PRECINCT_RUNTIME_BIN, path.join(store, pointer.executable))
      assert.equal(json(path.join(path.dirname(registration.env.PRECINCT_RUNTIME_BIN), '..', 'package.json')).version, version)
      const tree = path.join(store, folder, 'dsh')
      assert.equal(json(path.join(tree, 'node_modules', 'zod', 'package.json')).version, '4.4.3')
      assert.ok(!fs.existsSync(path.join(tree, 'node_modules', 'pnpm')))
      assert.equal(archive.downloads.length, 2)

      // Registration precedes the final settings update for the install.
      await waitFor(() => pages().some(message => message.params.data.sections.some(
        section => section.fields?.some(field => field.id === 'update'))), 'install completion')
      archive.write('0'.repeat(64))
      await badDownload('update')
      assert.deepEqual(json(pointerFile), pointer)
      assert.equal(regs().length, 1)
    })

    await t.test('fresh SDK profile launches with ordered bundles and removes disabled bundles', async fresh => {
      assert.ok(registration, 'the real archive must be installed')
      const boot = fs.mkdtempSync(path.join(root, 'boot-'))
      const soul = path.join(boot, 'SOUL.md')
      const persona = 'Precinct dsh E2E persona marker.'
      fs.writeFileSync(soul, persona)
      const reply = 'Fresh dsh turn completed.'
      const prompt = 'A fresh SDK profile can answer this.'
      const model = await fakeDeepSeek(fresh, reply)
      const alpha = fixtureBundle(path.join(root, 'alpha'), 'alpha', '>=0.2.1-rc.5 <0.2.2')
      const beta = fixtureBundle(path.join(root, 'beta'), 'beta', '>=0.2.1-rc.5 <0.2.2')
      const excluded = fixtureBundle(path.join(root, 'excluded'), 'excluded', '>=9.0.0', { invalid: true })
      const options = { data, profile, cwd, model }
      const peer = runtime(fresh, boot, registration, { ...env, ALCOVE_SOUL_FILE: soul }, { ...options, bundles: [beta, excluded, alpha] })
      await initialize(peer, cwd)
      await turn(peer, 'fresh-dsh', prompt, reply)
      assert.ok(model.requests.some(request => request.stream && messageIndex(request, 'user', prompt) >= 0 &&
        JSON.stringify(request.system ?? '').includes(persona)), 'Alcove persona must reach the real model request')
      assert.ok(model.requests.every(request => !request.hasTelemetryHeader), 'the archive must omit the dsh telemetry header')
      const profilePath = profileDir(data, profile)
      const bundles = () => json(path.join(profilePath, 'package.json')).dsh.profile.bundles
      assert.deepEqual(bundles().slice(-3), [bridge, beta.name, alpha.name])
      assert.ok(!bundles().includes(excluded.name))
      assert.ok(!fs.existsSync(packageDir(profilePath, excluded.name)))
      bridgeIsShipped(profilePath, plugin)
      assert.deepEqual(read(peer.applied).trim().split('\n').toSorted(), [alpha.name, beta.name])
      checkLaunch(peer, registration, profile, true)
      await peer.request('shutdown', {})
      await peer.stop()

      const next = runtime(fresh, fs.mkdtempSync(path.join(root, 'boot-')), registration, env, { ...options, bundles: [alpha] })
      await initialize(next, cwd)
      assert.deepEqual(bundles().slice(-2), [bridge, alpha.name])
      assert.ok(!bundles().includes(beta.name))
      assert.ok(!fs.existsSync(packageDir(profilePath, beta.name)))
      assert.equal(read(next.applied).trim(), alpha.name)
      await next.request('shutdown', {})
      await next.stop()

      const invalid = fixtureBundle(path.join(root, 'invalid'), 'invalid', '>=0.2.1-rc.5 <0.2.2', { invalid: true })
      const bad = runtime(fresh, fs.mkdtempSync(path.join(root, 'boot-')), registration, env, { ...options, bundles: [invalid] })
      await assert.rejects(bad.request('initialize', { cwd, ...route }), /dump-config|yaml|patch/i)
      assert.equal((await bad.stop()).code, 1)
      const ran = read(bad.trace).trim().split('\n').map(JSON.parse).filter(row => row.type === 'node')
      assert.ok(ran.some(row => row.args.includes('--dump-config')), 'run profile validation against the bad bundle')
      assert.ok(!ran.some(row => row.args.includes('--profile') && !row.args.includes('--dump-config')),
        'do not start the runtime after profile validation fails')
    })

    await t.test('legacy bridge, both locks, node_modules and the actual session survive takeover', async legacy => {
      assert.ok(registration, 'the real archive must be installed')
      const seed = readLegacySeed()
      const { prompt, reply, sessionId } = seed.manifest
      const nextPrompt = 'Continue the saved legacy dsh exchange.'
      const nextReply = 'Resumed dsh turn completed.'
      const model = await fakeDeepSeek(legacy, nextReply)
      const { peer, copy } = await resumeLegacy(legacy, root, registration, env, seed, plugin, model)
      await turn(peer, sessionId, nextPrompt, nextReply)
      assert.ok(model.requests.some(request => {
        const user = messageIndex(request, 'user', prompt)
        const assistant = messageIndex(request, 'assistant', reply, user)
        return request.stream && user >= 0 && assistant >= 0 && messageIndex(request, 'user', nextPrompt, assistant) >= 0
      }), 'the model request must include the old exchange followed by the new prompt')
      await peer.request('shutdown', {})
      await peer.stop()
      for (const file of seed.files) {
        assert.ok(fs.existsSync(path.join(copy.data, path.relative(seed.data, file))), 'the legacy session remains at its original relative path')
      }
    })

    await t.test('workspace removal deletes only its dsh profile', async () => {
      const removed = profileDir(data, profile)
      const unrelated = profileDir(data, 'ws-other')
      assert.ok(fs.existsSync(removed), 'fresh profile must exist before the workspace is removed')
      fs.mkdirSync(unrelated)
      const sessions = path.join(data, 'dsh', 'sessions')
      assert.ok(fs.statSync(sessions).isDirectory())
      host.notify('onWorkspaceEvent', { kind: 'removed', workspace: { id: 'e2e-dsh', dir: cwd, profile } })
      await waitFor(() => !fs.existsSync(removed), 'removed workspace profile cleanup')
      assert.ok(fs.statSync(unrelated).isDirectory())
      assert.ok(fs.statSync(sessions).isDirectory())
      assert.ok(fs.existsSync(pointerFile))
    })
  } finally {
    await host.stop()
  }
})
