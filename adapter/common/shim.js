import { readFileSync } from 'node:fs'
import path from 'node:path'

// Node cannot spawn .cmd/.bat shims directly, and cmd.exe would mangle
// multi-line prompt arguments: run the npm shim's target script with node.
// shim.go applies the same resolution to the sidecar's version probes.
export function resolveLaunch (bin) {
  if (!/\.(cmd|bat)$/i.test(bin)) return { command: bin, args: [] }
  const dir = path.dirname(bin)
  const m = readFileSync(bin, 'utf8').match(/"([^"]+\.[cm]?js)"\s+%\*/i)
  if (!m) throw new Error(`cannot resolve the script behind ${bin}`)
  const script = m[1].replace(/%~?dp0%?\\?/gi, dir + path.sep).replace(/[\\/]/g, path.sep)
  return { command: process.execPath, args: [path.resolve(dir, script)] }
}
