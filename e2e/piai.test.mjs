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
import { pathToFileURL } from 'node:url'
import { Report, repoRoot, tmpdir } from './harness.mjs'

const report = new Report('piai custom 路由：密钥文件按请求重读与自定义头', 'piai.md')
const work = tmpdir('piai-e2e-')

// --- fake OpenAI server: records auth + headers, answers a minimal SSE ---
const seen = []
const server = http.createServer(async (req, res) => {
  if (!req.url.endsWith('/chat/completions')) {
    res.writeHead(404); res.end(); return
  }
  let body = ''
  req.on('data', (d) => { body += d })
  await new Promise((resolve) => req.on('end', resolve))
  seen.push({
    body,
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

const { createPiAiRegistry } = await import(pathToFileURL(path.join(repoRoot, 'adapter', 'common', 'piai.js')).href)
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
  if (first.authorization !== 'Bearer tok-one') throw new Error('file credential did not take precedence')
  if (first['x-gatehouse-source'] !== 'alcove') throw new Error(`gatehouse header ${first['x-gatehouse-source']}`)
} catch (e) { err = e }
report.step('密钥文件优先于静态环境变量，gatehouse 头到达', err)

err = null
try {
  fs.writeFileSync(credFile, 'refs:\n  PRECINCT_GATEWAY_TOKEN: "tok-two"\n', { mode: 0o600 })
  await oneRequest()
  const second = seen.at(-1)
  if (second?.authorization !== 'Bearer tok-two') throw new Error('rotated credential did not reach upstream')
} catch (e) { err = e }
report.step('令牌在文件里换新后按请求重读', err)

err = null
try {
  fs.rmSync(credFile)
  await oneRequest()
  const third = seen.at(-1)
  if (third?.authorization !== 'Bearer tok-fallback') throw new Error('static credential did not reach upstream')
} catch (e) { err = e }
report.step('文件缺失回落 ALCOVE_CUSTOM_API_KEY', err)

// Claude Code managed mode: image blocks in user messages and tool results
// must survive the Anthropic Messages → pi-ai conversion.
err = null
try {
  const { startMessagesProxy } = await import(pathToFileURL(path.join(repoRoot, 'adapter', 'claude-code', 'messages-proxy.js')).href)
  const proxy = await startMessagesProxy({ getRoute: () => ({ providerId: 'custom', modelId: 'auto' }) })
  try {
    const image = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })
    const res = await fetch(proxy.baseUrl + '/v1/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'auto',
        max_tokens: 16,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'look' }, image('VVNFUg==')] },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.png' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [image('VE9PTA==')] }] }
        ]
      })
    })
    await res.text()
    if (res.status !== 200) throw new Error(`proxy status ${res.status}`)
    const urls = JSON.parse(seen.at(-1).body).messages.flatMap((m) => Array.isArray(m.content) ? m.content : [])
      .filter((p) => p.type === 'image_url').map((p) => p.image_url.url)
    for (const data of ['VVNFUg==', 'VE9PTA==']) {
      if (!urls.includes(`data:image/png;base64,${data}`)) throw new Error(`image ${data} missing upstream: ${urls}`)
    }
  } finally { proxy.close() }
} catch (e) { err = e }
report.step('Claude 转换器：用户消息与工具结果里的图片转成 pi-ai 图片内容送达上游', err)

server.close()
report.write(`node ${process.version} · ${process.platform}/${process.arch} · ${new Date().toISOString()}`)
process.exit(report.failures ? 1 : 0)
