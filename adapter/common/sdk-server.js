export function createSdkServer (handlers) {
  function writeFrame (frame) {
    process.stdout.write(JSON.stringify(frame) + '\n')
  }

  function notify (method, params) {
    writeFrame({ jsonrpc: '2.0', method, params })
  }

  function emitEvent (sessionId, type, data) {
    notify('session.event', { sessionId, event: { type, data } })
  }

  function emitStatus (sessionId, status) {
    notify('session.status', { sessionId, status })
  }

  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '')
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id !== undefined && typeof msg.method === 'string') {
        const id = msg.id
        Promise.resolve()
          .then(() => handlers.onRequest(msg.method, msg.params || {}))
          .then(
            (result) => writeFrame({ jsonrpc: '2.0', id, result }),
            (err) => writeFrame({
              jsonrpc: '2.0',
              id,
              error: { code: err?.code ?? -32603, message: String(err?.message ?? err) }
            })
          )
      }
    }
  })

  process.stdin.on('end', () => {
    Promise.resolve(handlers.onShutdown?.()).finally(() => process.exit(0))
  })

  return { notify, emitEvent, emitStatus }
}
