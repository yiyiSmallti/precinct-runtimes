#!/usr/bin/env node
// Fake `codex app-server` for the codex hand-over e2e: answers the JSON-RPC
// calls the adapter makes and logs each request for assertions.
// env controls:
//   FAKE_CODEX_LOG       file to append JSON lines ({ method, threadId, text, at })
//   FAKE_UNSUBSCRIBE_MS  delay before thread/unsubscribe answers (default 0)
// A turn whose input contains "slow" completes after 800 ms, others after 50 ms.
import fs from 'node:fs'
import readline from 'node:readline'

const logPath = process.env.FAKE_CODEX_LOG || ''
const unsubscribeMs = Number(process.env.FAKE_UNSUBSCRIBE_MS || 0)
let threads = 0
let turns = 0

function log (obj) {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify({ ...obj, at: Date.now() }) + '\n')
}

function send (obj) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n')
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.id === undefined || typeof m.method !== 'string') return
  const p = m.params || {}
  const text = p.input?.[0]?.text
  log({ method: m.method, threadId: p.threadId, ...(text !== undefined ? { text } : {}) })
  switch (m.method) {
    case 'thread/start':
      send({ id: m.id, result: { thread: { id: `fresh-${++threads}` } } })
      break
    case 'thread/resume':
      send({ id: m.id, result: { thread: { id: p.threadId } } })
      break
    case 'thread/unsubscribe':
      setTimeout(() => send({ id: m.id, result: {} }), unsubscribeMs)
      break
    case 'turn/start': {
      const turn = { id: `turn-${++turns}` }
      send({ id: m.id, result: { turn } })
      send({ method: 'turn/started', params: { threadId: p.threadId, turn } })
      setTimeout(() => {
        send({ method: 'item/completed', params: { threadId: p.threadId, item: { type: 'agentMessage', text: `ok: ${text}` } } })
        send({ method: 'turn/completed', params: { threadId: p.threadId, turn: { ...turn, status: 'completed' } } })
      }, String(text).includes('slow') ? 800 : 50)
      break
    }
    default:
      send({ id: m.id, result: {} })
  }
})
