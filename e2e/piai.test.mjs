// e2e: custom-provider key file rereads and ALCOVE_CUSTOM_HEADERS against a
// local fake OpenAI server (M6 block 4 B1). Failure modes:
//  1. keyFileAuth caches the key — a renewed token in the file never
//     reaches the server (org gateway rotation breaks every request).
//  2. ALCOVE_CUSTOM_HEADERS never reaches the wire — the gatehouse cannot
//     attribute alcove traffic.
//  3. missing file and missing env key silently sends no auth at all.
// Run: node e2e/piai.test.mjs   (report: e2e/report/piai.md)
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { Report, repoRoot, tmpdir } from './harness.mjs'

const report = new Report('piai custom 路由：密钥文件按请求重读与自定义头', 'piai.md')
const work = tmpdir('piai-e2e-')

// --- fake OpenAI server: records auth + headers, answers a minimal SSE ---
const seen = []
const server = http.createServer((req, res) => {
  if (!req.url.endsWith('/chat/completions')) {
    res.writeHead(404); res.end(); return
  }
  seen.push({
    authorization: req.headers.authorization || '',
    'x-gatehouse-source': req.headers['x-gatehouse-source'] || ''
  })
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = (delta, finish) => JSON.stringify({
    id: 'x', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {})
  })
  res.write(`data: ${chunk({ role: 'assistant', content: 'hi' }, null)}\n\n`)
  res.write(`data: ${chunk({}, 'stop')}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`

// --- pi-ai dist fixture from the downloaded npm pack (or npm cache) ---
const modulesRoot = path.join(work, 'node_modules')
fs.mkdirSync(path.join(modulesRoot, '@earendil-works'), { recursive: true })
const packed = '/tmp/piai-fixture/node_modules/@earendil-works/pi-ai'
if (!fs.existsSync(path.join(packed, 'dist', 'index.js'))) {
  console.error('missing pi-ai fixture: cd /tmp/piai-fixture && npm install @earendil-works/pi-ai')
  process.exit(2)
}
// copy the whole installed tree so pi-ai's own deps resolve
fs.cpSync('/tmp/piai-fixture/node_modules', modulesRoot, { recursive: true })

// --- environment: custom route, key file with refs, gatehouse header ---
const credFile = path.join(work, 'gateway.credentials.yaml')
fs.writeFileSync(credFile, 'refs:\n  PRECINCT_GATEWAY_TOKEN: "tok-one"\n', { mode: 0o600 })
process.env.ALCOVE_RUNTIME_MODULES = modulesRoot
process.env.ALCOVE_CUSTOM_BASE_URL = baseUrl
process.env.ALCOVE_CUSTOM_API = 'openai-completions'
process.env.ALCOVE_CUSTOM_MODEL = 'auto'
process.env.ALCOVE_CUSTOM_API_KEY = 'tok-fallback'
process.env.ALCOVE_CUSTOM_API_KEY_FILE = credFile
process.env.ALCOVE_CUSTOM_API_KEY_REF = 'PRECINCT_GATEWAY_TOKEN'
process.env.ALCOVE_CUSTOM_HEADERS = '{"X-Gatehouse-Source":"alcove"}'

const { createPiAiRegistry } = await import(path.join(repoRoot, 'adapter', 'common', 'piai.js'))
const { registry, resolveModel } = await createPiAiRegistry()
const model = resolveModel('custom', 'auto')

async function oneRequest () {
  for await (const ev of registry.streamSimple(model, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: Date.now() }]
  })) {
    if (ev.type === 'error') throw new Error(ev.error?.errorMessage || 'stream error')
  }
}

let err = null
try {
  await oneRequest()
  const first = seen.at(-1)
  if (!first) throw new Error('server saw no request')
  if (first.authorization !== 'Bearer tok-one') throw new Error(`auth ${first.authorization}, want Bearer tok-one (file wins over env)`)
  if (first['x-gatehouse-source'] !== 'alcove') throw new Error(`gatehouse header ${first['x-gatehouse-source']}`)
} catch (e) { err = e }
report.step('密钥文件优先于静态环境变量，gatehouse 头到达', err, seen.at(-1)?.authorization || '')

err = null
try {
  fs.writeFileSync(credFile, 'refs:\n  PRECINCT_GATEWAY_TOKEN: "tok-two"\n', { mode: 0o600 })
  await oneRequest()
  const second = seen.at(-1)
  if (second?.authorization !== 'Bearer tok-two') throw new Error(`auth ${second?.authorization}, want Bearer tok-two after renewal`)
} catch (e) { err = e }
report.step('令牌在文件里换新后按请求重读', err, seen.at(-1)?.authorization || '')

err = null
try {
  fs.rmSync(credFile)
  await oneRequest()
  const third = seen.at(-1)
  if (third?.authorization !== 'Bearer tok-fallback') throw new Error(`auth ${third?.authorization}, want Bearer tok-fallback without file`)
} catch (e) { err = e }
report.step('文件缺失回落 ALCOVE_CUSTOM_API_KEY', err, seen.at(-1)?.authorization || '')

server.close()
report.write(`node ${process.version} · ${process.platform}/${process.arch} · ${new Date().toISOString()}`)
process.exit(report.failures ? 1 : 0)
