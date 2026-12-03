// Shared e2e helpers for precinct-runtimes (see e2e/FAILURE-MODES.md).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function tmpdir (prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export class Report {
  constructor (title, file) {
    this.title = file.replace('.md', '')
    this.file = file
    this.lines = []
    this.failures = 0
  }

  step (name, err, detail = '') {
    const ok = !err
    if (!ok) this.failures++
    const d = ok ? detail : `${detail} ${err?.message ?? err}`.trim()
    this.lines.push(`| ${name} | ${ok ? 'PASS' : 'FAIL'} | ${String(d).replaceAll('|', '/')} |`)
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${d ? ' — ' + d : ''}`)
  }

  write (env) {
    const dir = path.join(repoRoot, 'e2e', 'report')
    fs.mkdirSync(dir, { recursive: true })
    const body = `# ${this.title}\n\n${env}\n\n| 步骤 | 结果 | 说明 |\n| --- | --- | --- |\n${this.lines.join('\n')}\n`
    fs.writeFileSync(path.join(dir, this.file), body)
  }
}

// hostHarness spawns a built sidecar binary and plays the Alcove host end
// of alcove-plugin/1 (newline JSON-RPC over stdio): it sends `hello` as a
// request, answers the sidecar's host calls, and records runtime.register /
// unregister params. The sidecar bootstraps (binary resolution) after the
// handshake, so tests wait for the registrations they expect.
export function hostHarness (binary, { caps = ['runtime_provider', 'settings_page'], env = {}, answers = {} } = {}) {
  const child = spawn(binary, [], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const registrations = []
  const unregistrations = []
  const uiUpdates = []
  const stderrLines = []
  let buf = ''
  let nextId = 0
  const pending = new Map()

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => { stderrLines.push(String(d)) })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '')
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id !== undefined && typeof msg.method === 'string') {
        // a host-bound call from the sidecar
        if (msg.method === 'runtime.register') registrations.push({ ...msg.params })
        if (msg.method === 'runtime.unregister') unregistrations.push({ ...msg.params })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: answers[msg.method] ?? {} }) + '\n')
        continue
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const p = pending.get(msg.id)
        if (p) {
          pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || 'sidecar error'))
          else p.resolve(msg.result)
        }
      }
    }
  })

  function call (method, params, ms = 10000) {
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timeout`))
      }, ms)
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) }
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  function hello () {
    return call('hello', { protocol: 1, alcoveVersion: '0.1.0', dshVersion: '0.2.1-rc.5', grantedCaps: caps })
  }

  function waitFor (fn, ms = 15000) {
    return new Promise((resolve, reject) => {
      const start = Date.now()
      const tick = () => {
        try {
          const v = fn()
          if (v) { resolve(v); return }
        } catch {}
        if (Date.now() - start > ms) { reject(new Error('waitFor timeout')); return }
        setTimeout(tick, 40)
      }
      tick()
    })
  }

  return {
    child, registrations, unregistrations, uiUpdates, stderrLines, hello, waitFor, call,
    kill () { try { child.kill('SIGTERM') } catch {} }
  }
}

// writeFakeCommand writes an executable node script masquerading as a cli.
export function writeFakeCommand (dir, name, source) {
  const file = path.join(dir, name)
  fs.writeFileSync(file, source, { mode: 0o755 })
  return file
}

export function nodePreamble () {
  return `#!/usr/bin/env node\n`
}
