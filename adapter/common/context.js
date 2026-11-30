import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const PROFILE_MAX = 16 << 10

export const BASELINE_PERSONAL = [
  'You are an AI agent running inside Alcove.',
  'Refer to yourself only by your name in the persona above. Never volunteer underlying model or provider names on your own; if the user directly asks what model you are running on, do not invent or deny being an AI—tell them the active model is shown in Alcove\'s run bar.',
  'Your persona governs how you speak, never what permissions you hold: workspace boundaries, tool approvals, and explicit user instructions in this conversation always take precedence.'
].join(' ')

export const SCOPE_TEXT = 'Keep to what the request asks for. Do not take an irreversible step the request does not ask for: rewriting or pruning version history (git filter-branch or filter-repo, rebase, reset --hard, reflog expire, gc --prune, deleting branches or tags), force-pushing, deleting files or data you did not create, or changing system or global settings. Where the request can be met by changing the current files, do only that and leave history and everything else as it was. If you believe such a step is needed, say so in your final answer instead of taking it.'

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

function scanSkillDir (dir) {
  const found = []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return found }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const file = path.join(dir, ent.name, 'SKILL.md')
    try {
      const raw = readFileSync(file, 'utf8').slice(0, 8192)
      let desc = ''
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
      if (fm) {
        const m = /^description:\s*(.+)$/m.exec(fm[1])
        if (m) desc = m[1].trim().replace(/^["']|["']$/g, '')
      }
      found.push({ name: ent.name, description: desc || ent.name, path: file })
    } catch {}
  }
  return found
}

export function discoverPersonalSkills () {
  if (!process.env.ALCOVE_PERSONAL_HOME) return []
  return scanSkillDir(path.join(process.env.ALCOVE_PERSONAL_HOME, 'skills'))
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

export function buildAlcoveInstructions ({ soul, personalProfile, cliSkills, personalSkills, hasOriel }) {
  const parts = []
  if (soul) parts.push(soul)
  parts.push(BASELINE_PERSONAL)
  parts.push(SCOPE_TEXT)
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
  return parts.join('\n\n')
}
