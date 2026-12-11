import { cpSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const [destination, versionOverride, ...selected] = process.argv.slice(2)
const providers = JSON.parse(readFileSync(path.join(repoRoot, 'providers.json'), 'utf8'))
const versions = { pi: '0.2.1', codex: '0.2.1', 'claude-code': '0.2.0', dsh: '0.1.0' }
const targets = selected.length > 0 ? selected : Object.keys(providers)

for (const id of targets) {
  if (!Object.hasOwn(providers, id)) throw new Error(`Unknown runtime provider: ${id}`)
  const info = providers[id]
  const version = versionOverride || versions[id]
  const dir = path.join(destination, id)
  mkdirSync(path.join(dir, 'bin'), { recursive: true })
  if (id === 'dsh') {
    cpSync(path.join(repoRoot, 'bridge'), path.join(dir, 'bridge'), { recursive: true })
  } else {
    mkdirSync(path.join(dir, 'adapter'), { recursive: true })
    cpSync(path.join(repoRoot, 'adapter', 'common'), path.join(dir, 'adapter', 'common'), { recursive: true })
    cpSync(path.join(repoRoot, 'adapter', id), path.join(dir, 'adapter', id), { recursive: true })
  }
  copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(dir, 'LICENSE'))

  const pkg = {
    name: `@precinct/${id}`,
    version,
    description: info.description,
    license: 'MIT',
    type: 'module',
    exports: { './package.json': './package.json' },
    // A runtime plugin carries no dsh bundle: Alcove installs it itself (ADR 0009).
    files: ['bin', 'adapter', 'LICENSE'],
    alcove: {
      protocol: 1,
      host: '>=0.1.0 <0.2.0',
      capabilities: ['settings_page', 'runtime_provider'],
      profiles: [],
      sidecar: {
        darwin: 'bin/managed-runtime-darwin',
        windows: 'bin/managed-runtime.exe'
      }
    }
  }
  if (id === 'dsh') {
    pkg.alcove.host = '>=0.1.7 <0.2.0'
    pkg.files = ['bin', 'bridge', 'LICENSE']
    pkg.alcove.capabilities.push('workspace_hook')
  }
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
}
