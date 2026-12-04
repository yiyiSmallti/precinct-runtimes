import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolveLaunch } from '../common/shim.js'

try {
  const [, , configPath, name] = process.argv
  const launches = JSON.parse(readFileSync(configPath, 'utf8'))
  if (!Object.hasOwn(launches, name)) throw new Error('Missing plugin server')
  const { command, args = [], cwd, env } = launches[name]
  // Passing a complete env also excludes credentials set inside Claude.
  // npm .cmd/.bat shims cannot be spawned directly on Windows.
  const launch = resolveLaunch(command)
  const child = spawn(launch.command, [...launch.args, ...args], { cwd, env, stdio: ['pipe', 'inherit', 'ignore'] })
  // A pipe delivers EOF when Claude closes stdin or kills this launcher.
  child.stdin.on('error', () => {})
  process.stdin.pipe(child.stdin)
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => child.kill(signal))
  }
  const [code] = await once(child, 'close')
  if (code) process.stderr.write(`Alcove plugin MCP exited (${code})\n`)
  process.exitCode = code ?? 1
} catch (err) {
  // Spawn errors can carry raw argv. Log only the system error code.
  process.stderr.write(`Alcove plugin MCP launch failed${err.code ? ` (${err.code})` : ''}\n`)
  process.exitCode = 1
} finally {
  process.stdin.destroy()
}
