import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const PROFILE_MAX = 16 << 10

export const BASELINE_PERSONAL = [
  'You are an AI agent running inside Alcove.',
  'Refer to yourself only by your name in the persona above. Never volunteer underlying model or provider names on your own; if the user directly asks what model you are running on, do not invent or deny being an AI—tell them the active model is shown in Alcove\'s run bar.',
  'Your persona governs how you speak, never what permissions you hold: workspace boundaries, tool approvals, and explicit user instructions in this conversation always take precedence.'
].join(' ')

export const SCOPE_TEXT = 'Keep to what the request asks for. Do not take an irreversible step the request does not ask for: rewriting or pruning version history (git filter-branch or filter-repo, rebase, reset --hard, reflog expire, gc --prune, deleting branches or tags), force-pushing, deleting files or data you did not create, or changing system or global settings. Where the request can be met by changing the current files, do only that and leave history and everything else as it was. If you believe such a step is needed, say so in your final answer instead of taking it.'

// Shared by the managed adapters. Native sessions keep their own instructions.
const COMMAND_GUIDANCE = [
  'When running commands on ' + process.platform + ', check the working directory, available tools and actual filenames before using guessed paths or flags. Quote paths with spaces and avoid shell globs that may match nothing.',
  'Use a separate call or an explicit working directory per repository. For git rev-parse --short pass one revision per invocation. For two full IDs use separate reads or, for example, git rev-parse HEAD origin/main after verifying both refs exist.',
  process.platform === 'darwin' ? 'On macOS use BSD-compatible options. Prefer targeted source searches over recursive searches of generated files or binaries.' : '',
  'For grep and rg, exit 1 with no diagnostics means no matches. Keep optional probes separate from builds, tests and writes. Preserve real failures and pipeline exit codes. Never mask errors with blanket success fallbacks.',
  'After a failure inspect the diagnostic, correct the cause and verify the affected step. Check for partial effects before repeating a write.'
].filter(Boolean).join(' ')

const PROFILE_INTRO = 'About the user (their personal context in Alcove, learned from their work and editable by them). Treat it as their standing preferences; what they ask in this conversation comes first.'

export const ASK_USER_QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          header: { type: 'string' },
          question: { type: 'string' },
          multiSelect: { type: 'boolean' },
          options: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                description: { type: 'string' }
              },
              required: ['label']
            }
          }
        },
        required: ['question']
      }
    }
  },
  required: ['questions'],
  additionalProperties: false
}

const MANAGED_CLIS = [
  { id: 'github', env: 'PRECINCT_GITHUB_CLI', configEnv: 'GH_CONFIG_DIR', cmd: 'gh', desc: 'GitHub CLI (`gh`)' },
  { id: 'gitlab', env: 'PRECINCT_GITLAB_CLI', configEnv: 'GITLAB_CONFIG_DIR', cmd: 'glab', desc: 'GitLab CLI (`glab`)' },
  { id: 'feishu', env: 'PRECINCT_FEISHU_CLI', configEnv: 'LARKSUITE_CLI_CONFIG_DIR', cmd: 'lark-cli', desc: 'Feishu CLI (`lark-cli`)', extra: 'Use `--as user` where supported. ' },
  { id: 'wecom', env: 'PRECINCT_WECOM_CLI', configEnv: 'WECOM_CLI_CONFIG_DIR', cmd: 'wecom-cli', desc: 'WeCom CLI (`wecom-cli`)' },
  { id: 'tmeet', env: 'PRECINCT_TMEET_CLI', configEnv: 'TMEET_CONFIG_DIR', cmd: 'tmeet', desc: 'Tencent Meeting CLI (`tmeet`)' },
  { id: 'dingtalk', env: 'PRECINCT_DINGTALK_CLI', configEnv: 'DWS_CONFIG_DIR', cmd: 'dws', desc: 'DingTalk CLI (`dws`)' }
]

function quoteShell (value) {
  return process.platform === 'win32'
    ? "'" + value.replace(/['‘’]/g, '$&$&') + "'"
    : "'" + value.replaceAll("'", "'\\''") + "'"
}

export function loadSoulOnce () {
  const soulFile = process.env.ALCOVE_SOUL_FILE
  delete process.env.ALCOVE_SOUL_FILE
  if (!soulFile) return ''
  try {
    return readFileSync(soulFile, 'utf8').slice(0, PROFILE_MAX).trim()
  } catch {
    return ''
  }
}

export function collectManagedCliSkills () {
  if (!process.env.ALCOVE_PERSONAL_HOME) return []
  const windows = process.platform === 'win32'
  const out = []
  for (const c of MANAGED_CLIS) {
    const exe = process.env[c.env]
    const cfg = process.env[c.configEnv]
    if (!exe || !cfg || !path.isAbsolute(exe) || !path.isAbsolute(cfg)) continue
    if (path.basename(exe) !== c.cmd + (windows ? '.exe' : '')) continue
    try {
      if (!lstatSync(exe).isFile()) continue
    } catch { continue }
    const inv = (windows ? '& ' : '') + quoteShell(exe)
    out.push([
      `### Skill: precinct-${c.id}-cli (${c.desc})`,
      `Run this exact executable via the shell tool: ${inv} --help`,
      `Keep ${c.configEnv} unchanged. ${c.extra || ''}Use read-only commands to inspect state before requesting writes.`
    ].join('\n'))
  }
  return out
}

// Frontmatter fields the adapters need: plain, quoted, or folded (`>-`) scalars.
// A YAML double-quoted scalar: JSON's escapes plus \xNN, \0, \e and friends. An escape it
// does not know stays as written rather than dropping the skill.
function unescapeDouble (v) {
  const named = { 0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029' }
  return v.replace(/\\(?:x([0-9A-Fa-f]{2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(.))/g, (all, x, u, U, c) => {
    const hex = x || u || U
    if (hex) {
      const cp = parseInt(hex, 16)
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : all
    }
    return Object.hasOwn(named, c) ? named[c] : all
  })
}

function frontmatter (raw) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!fm) return { fields: {}, body: raw }
  const lines = fm[1].split(/\r?\n/)
  const fields = {}
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z-]+):\s*(.*)$/.exec(lines[i])
    if (!m) continue
    let value = m[2].trim()
    if (/^[>|][-+]?$/.test(value)) {
      const block = []
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1] === '')) block.push(lines[++i].trim())
      value = value[0] === '>' ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim()
    } else {
      // A plain scalar ends at ` #` (YAML inline comment); quoted ones keep it.
      if (!/^["']/.test(value)) value = value.replace(/\s+#.*$/, '')
      value = value.replace(/^"(.*)"$/, (_, v) => unescapeDouble(v)).replace(/^'(.*)'$/, (_, v) => v.replaceAll("''", "'"))
    }
    fields[m[1]] = value
  }
  return { fields, body: raw.slice(fm[0].length) }
}

function scanSkillDir (dir) {
  const found = []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return found }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const file = path.join(dir, ent.name, 'SKILL.md')
    try {
      const { fields } = frontmatter(readFileSync(file, 'utf8').slice(0, 8192))
      found.push({
        name: ent.name,
        description: fields.description || ent.name,
        path: file,
        // Skills marked this way run only when the user types /name (dsh's rule too).
        modelInvocable: !/^(?:true|True|TRUE)$/.test(fields['disable-model-invocation'] || '')
      })
    } catch {}
  }
  return found
}

export function discoverPersonalSkills () {
  if (!process.env.ALCOVE_PERSONAL_HOME) return []
  return scanSkillDir(path.join(process.env.ALCOVE_PERSONAL_HOME, 'skills'))
}

// Plugin skill folders Alcove mounts for every runtime (Charter protocols.md, alcove.skillDirs).
export function pluginSkillDirs () {
  return (process.env.ALCOVE_PLUGIN_SKILL_DIRS || '').split(path.delimiter).filter((d) => d && path.isAbsolute(d))
}

// Project and personal skills take precedence over plugin skills of the same name.
function skillsByName (cwd) {
  const dirs = cwd ? [path.join(cwd, '.agents', 'skills')] : []
  if (process.env.ALCOVE_PERSONAL_HOME) dirs.push(path.join(process.env.ALCOVE_PERSONAL_HOME, 'skills'))
  dirs.push(...pluginSkillDirs())
  const byName = new Map()
  dirs.forEach((dir, i) => {
    for (const s of scanSkillDir(dir)) {
      if (!byName.has(s.name)) byName.set(s.name, { ...s, plugin: i >= dirs.length - pluginSkillDirs().length })
    }
  })
  return byName
}

export function discoverPluginSkills (cwd) {
  return [...skillsByName(cwd).values()].filter((s) => s.plugin)
}

// `/name` in the user's own text loads that skill for this turn, the way dsh's tool-skill does:
// the full instructions plus the folder its relative paths resolve against. Codex ignores
// disable-model-invocation and pi only expands `/skill:name`, so the adapters do it themselves.
export function withSkillInvocations (text, cwd) {
  const byName = skillsByName(cwd)
  const out = [text]
  const done = new Set()
  for (const m of text.matchAll(/(?:^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g)) {
    const skill = byName.get(m[1])
    if (!skill || done.has(skill.name)) continue
    done.add(skill.name)
    let body
    try { body = frontmatter(readFileSync(skill.path, 'utf8')).body.trim() } catch { continue }
    out.push([
      `<skill_content name="${skill.name}">`,
      `Base directory for this skill: ${path.dirname(skill.path)}`,
      'Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.',
      '',
      body,
      '</skill_content>'
    ].join('\n'))
  }
  return out.join('\n\n')
}

export function createPersonalProfileReader () {
  let cached = { mtimeMs: -1, size: -1, text: '' }
  return function readPersonalProfile () {
    const home = process.env.ALCOVE_PERSONAL_HOME
    if (!home) return ''
    const file = path.join(home, 'AGENTS.md')
    try {
      const st = statSync(file)
      if (st.mtimeMs !== cached.mtimeMs || st.size !== cached.size) {
        const body = readFileSync(file, 'utf8').slice(0, PROFILE_MAX).trim()
        cached = { mtimeMs: st.mtimeMs, size: st.size, text: body }
      }
      return cached.text ? `${PROFILE_INTRO}\n\n${cached.text}` : ''
    } catch {
      cached = { mtimeMs: -1, size: -1, text: '' }
      return ''
    }
  }
}

export function buildAlcoveInstructions ({ soul, personalProfile, cliSkills, personalSkills, pluginSkills, hasOriel }) {
  const parts = []
  if (soul) parts.push(soul)
  parts.push(BASELINE_PERSONAL)
  parts.push(SCOPE_TEXT, COMMAND_GUIDANCE)
  if (personalProfile) parts.push(personalProfile)
  if (hasOriel) {
    parts.push('Workspace browser tools (`browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_press`, `browser_scroll`, `browser_back`, `browser_screenshot`) control Alcove\'s workspace browser pane.')
  }
  if (cliSkills && cliSkills.length > 0) {
    parts.push('## Managed CLI Tools\n\n' + cliSkills.join('\n\n'))
  }
  if (personalSkills && personalSkills.length > 0) {
    parts.push('## Personal Skills (read SKILL.md when relevant)\n' +
      personalSkills.map((s) => `- **${s.name}** (${s.path}): ${s.description}`).join('\n'))
  }
  const listed = (pluginSkills || []).filter((s) => s.modelInvocable)
  if (listed.length > 0) {
    parts.push('## Plugin Skills (read SKILL.md when relevant)\n' +
      listed.map((s) => `- **${s.name}** (${s.path}): ${s.description}`).join('\n'))
  }
  return parts.join('\n\n')
}
