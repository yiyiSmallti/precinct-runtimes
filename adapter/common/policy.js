import { realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function resolveBoundaryPath (target) {
  let cur = path.resolve(target)
  const suffix = []
  while (true) {
    try {
      const real = realpathSync(cur)
      return suffix.length ? path.join(real, ...suffix.reverse()) : real
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return path.resolve(target)
      suffix.push(path.basename(cur))
      cur = parent
    }
  }
}

export function isInsideWorkspace (cwd, filePath) {
  const root = resolveBoundaryPath(cwd)
  const resolved = resolveBoundaryPath(path.resolve(cwd, filePath))
  if (resolved === root) return true
  const rel = path.relative(root, resolved)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export function checkShellApprovalReason (command, cwd) {
  const cmd = String(command || '').trim()
  if (!cmd) return null
  if (/(?:^|[;&|]\s*)(?:sudo|su|doas|shutdown|reboot|mkfs|launchctl|systemctl|diskutil)\b/.test(cmd)) {
    return `Run privileged or system command: ${cmd.slice(0, 180)}`
  }
  if (/\brm\s+-[A-Za-z]*r[A-Za-z]*f?[A-Za-z]*\s+\/(?:\s|$)/.test(cmd)) {
    return `Run destructive root command: ${cmd.slice(0, 180)}`
  }
  // Check absolute path redirections (> /outside/path, tee /outside/path) or rm/mv/cp to outside paths.
  const tmpRoot = resolveBoundaryPath(os.tmpdir())
  const isAllowedTarget = (p) => {
    if (p === '/dev/null' || p.startsWith('/dev/fd/')) return true
    if (isInsideWorkspace(cwd, p)) return true
    const resolved = resolveBoundaryPath(p)
    const relTmp = path.relative(tmpRoot, resolved)
    return resolved === tmpRoot || (relTmp !== '' && !relTmp.startsWith('..') && !path.isAbsolute(relTmp))
  }
  for (const m of cmd.matchAll(/(?:>{1,2}|\btee(?:\s+-a)?|\brm(?:\s+-[A-Za-z]+)*|\btouch|\bmkdir(?:\s+-[A-Za-z]+)*|\bcp(?:\s+-[A-Za-z]+)*\s+\S+|\bmv(?:\s+-[A-Za-z]+)*\s+\S+)\s+(['"]?)(\/[^'"\s;|&)]+)\1/g)) {
    const absTarget = m[2]
    if (absTarget && !isAllowedTarget(absTarget)) {
      return `Modify path outside workspace (${absTarget}): ${cmd.slice(0, 180)}`
    }
  }
  return null
}
