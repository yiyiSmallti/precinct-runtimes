// Real stdio MCP fixture, no dependencies. Only synthetic test data is recorded.
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const log = value => appendFileSync(process.env.MCP_TEST_LOG, JSON.stringify(value) + '\n')
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const text = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] })
const tool = (name, ro = true) => ({ name, description: `Fixture ${name}`, inputSchema: { type: 'object', properties: {} }, ...(ro === null ? {} : { annotations: { readOnlyHint: ro } }) })
let changed = Boolean(process.env.MCP_TEST_CATALOG && existsSync(process.env.MCP_TEST_CATALOG))
let sampleId = 1000
const samples = new Map()
const slow = new Map()
const late = new Set()
log({ event: 'start', pid: process.pid, cwd: process.cwd(), key: process.env.MCP_TEST_KEY,
  clean: !process.env.OPENAI_API_KEY && !process.env.ALCOVE_CUSTOM_API_KEY && !process.env.ALCOVE_CUSTOM_BASE_URL && !process.env.ALCOVE_MCP_CONFIG && !process.env.Mixed_Api_Key && !process.env.alcove_custom_private,
  explicit: process.env.EXPLICIT_API_KEY, workspace: process.env.ALCOVE_WORKSPACE_ID })
const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
log({ event: 'descendant', pid: child.pid })
const lines = createInterface({ input: process.stdin })
lines.on('line', async line => {
  const m = JSON.parse(line)
  log({ event: 'frame', method: m.method, id: m.id, params: m.params, error: m.error, result: m.result })
  if (m.method === 'initialize') {
    if (process.env.MCP_TEST_HANG) return
    send({ id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fixture', version: '1' } } })
  } else if (m.method === 'notifications/initialized') {
    // Valid JSON that is not a frame must be skipped, not crash the adapter.
    process.stdout.write('null\n')
    send({ id: 'idle-sampling', method: 'sampling/createMessage', params: { maxTokens: 3, messages: [] } })
  } else if (m.method === 'tools/list') {
    const tools = m.params?.cursor
      ? [tool('sampling_tool'), tool('sample_one'), tool('image_tool'), tool('slow_tool'), tool('error_tool'), tool('change_tools'), tool('sample_slow'), tool('late_sample'), tool('crash_tool'), tool('x'.repeat(80)), tool('x'.repeat(79) + 'y'), ...(changed ? [tool('added_tool')] : [tool('removed_tool')])]
      : [null, 7, tool('read'), ...(process.env.MCP_TEST_SKIP_READ ? [] : [tool('read_only')]), tool('write_tool', false), tool('unannotated', null)]
    send({ id: m.id, result: { tools, ...(!m.params?.cursor ? { nextCursor: 'page-2' } : {}) } })
  } else if (m.method === 'tools/call') {
    const name = m.params.name
    if (name === 'sampling_tool' || name === 'sample_slow' || name === 'sample_one') {
      const id = ++sampleId
      samples.set(id, m.id)
      send({ id, method: 'sampling/createMessage', params: {
        maxTokens: name === 'sample_one' ? 1 : 17, systemPrompt: 'sampling system preserved',
        messages: [{ role: 'user', content: { type: 'text', text: 'sampling earlier user' } },
          { role: 'assistant', content: { type: 'text', text: 'sampling prior assistant' } },
          { role: 'user', content: { type: 'text', text: name === 'sample_slow' ? 'SAMPLE_SLOW' : 'SAMPLE_TEXT' } }],
        modelPreferences: { hints: [{ name: 'ignored-model' }] }
      } })
    } else if (name === 'slow_tool') {
      slow.set(m.id, setTimeout(() => { send({ id: m.id, result: text('too late') }); slow.delete(m.id) }, 60000))
    } else if (name === 'late_sample') {
      late.add(m.id)
    } else if (name === 'crash_tool') process.exit(1)
    else if (name === 'image_tool') send({ id: m.id, result: { content: [
      { type: 'text', text: 'image caption' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII=' }
    ] } })
    else if (name === 'error_tool') send({ id: m.id, result: { ...text('fixture failure'), isError: true } })
    else if (name === 'change_tools') {
      changed = true
      if (process.env.MCP_TEST_CATALOG) writeFileSync(process.env.MCP_TEST_CATALOG, 'changed')
      send({ method: 'notifications/tools/list_changed' })
      send({ id: m.id, result: text('changed') })
    } else send({ id: m.id, result: { content: [{ type: 'text', text: `${process.env.MCP_TEST_KEY}:${name}` }, { type: 'text', text: 'second text block' }] } })
  } else if (m.method === 'notifications/cancelled') {
    clearTimeout(slow.get(m.params.requestId))
    slow.delete(m.params.requestId)
    if (late.delete(m.params.requestId)) {
      // Keep working after cancellation, then ask for sampling as a slow server would.
      setTimeout(() => {
        samples.set('late-sampling', m.params.requestId)
        send({ id: 'late-sampling', method: 'sampling/createMessage', params: { maxTokens: 5, messages: [{ role: 'user', content: { type: 'text', text: 'SAMPLE_LATE' } }] } })
      }, 300)
    }
  } else if (samples.has(m.id)) {
    send({ id: samples.get(m.id), result: text(m.error ? { samplingError: m.error } : m.result) })
    samples.delete(m.id)
  }
})
