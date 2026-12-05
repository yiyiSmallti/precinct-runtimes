// Observe the real CLI and any package-manager launch without recording its environment.
const { appendFileSync } = require('node:fs')
const child = require('node:child_process')
const { syncBuiltinESMExports } = require('node:module')

function record (row) {
  appendFileSync(process.env.PRECINCT_E2E_DSH_TRACE, JSON.stringify(row) + '\n')
}

record({
  type: 'node',
  entry: process.argv[1],
  args: process.argv.slice(2),
  telemetryDisabled: process.env.DSH_TELEMETRY_DISABLED,
  updateNotifierDisabled: process.env.NO_UPDATE_NOTIFIER,
  npmUpdateNotifier: process.env.npm_config_update_notifier
})

for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const original = child[method]
  child[method] = function (command, args, ...rest) {
    const invocation = [command, ...(Array.isArray(args) ? args : [])]
    if (invocation.some(arg => /(?:^|[\\/\s])pnpm(?:\.(?:c?js|cmd|exe))?(?:$|\s)/i.test(arg))) {
      record({ type: 'pnpm' })
    }
    return original.call(this, command, args, ...rest)
  }
}
syncBuiltinESMExports()
