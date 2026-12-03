import { cpSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const [destination, versionOverride, ...selected] = process.argv.slice(2)
const providers = JSON.parse(readFileSync(path.join(repoRoot, 'providers.json'), 'utf8'))
const versions = { pi: '0.1.0', codex: '0.1.0', 'claude-code': '0.1.0' }
const targets = selected.length > 0 ? selected : Object.keys(providers)

for (const id of targets) {
  if (!Object.hasOwn(providers, id)) throw new Error(`Unknown runtime provider: ${id}`)
  const info = providers[id]
  const version = versionOverride || versions[id]
  const dir = path.join(destination, id)
  mkdirSync(path.join(dir, 'bin'), { recursive: true })
  mkdirSync(path.join(dir, 'adapter'), { recursive: true })
  cpSync(path.join(repoRoot, 'adapter', 'common'), path.join(dir, 'adapter', 'common'), { recursive: true })
  cpSync(path.join(repoRoot, 'adapter', id), path.join(dir, 'adapter', id), { recursive: true })
  copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(dir, 'LICENSE'))
  writeFileSync(path.join(dir, 'cordis.patch.yml'), '[]\n')

  const pkg = {
    name: `@precinct/${id}`,
    version,
    description: info.description,
    license: 'MIT',
    type: 'module',
    exports: {
      './cordis.patch.yml': './cordis.patch.yml',
      './package.json': './package.json'
    },
    files: ['bin', 'adapter', 'cordis.patch.yml', 'LICENSE'],
    engines: { dsh: '>=0.2.1-rc.5 <0.3.0' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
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
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
}
