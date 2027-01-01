import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const SLACK_API = 'https://slack.com/api'
const SECRET_BOT_TOKEN = 'slackBotToken'
const SECRET_APP_TOKEN = 'slackAppToken'
const STORAGE_RUNS_KEY = 'slackRuns'
const STORAGE_CURSORS_KEY = 'channelCursors'
const MAX_PROMPT_CHARS = 3900
const MAX_RUNS = 30
const VALID_AGENTS = new Set(['claude', 'codex', 'gemini', 'opencode', 'cursor'])
const VALID_TRANSPORTS = new Set(['socket', 'poll'])

let cleanupFns = []

function truncate(text, limit) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 16))}\n...(truncated)`
}

function parseCsvList(raw) {
  return String(raw ?? '')
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function sanitizeWorkspaceName(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return (cleaned || 'slack-task').slice(0, 80)
}

function slugify(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
}

async function readTokens(ceruden) {
  let botToken = null
  let appToken = null
  try {
    botToken = (await ceruden.secrets.get(SECRET_BOT_TOKEN))?.trim() || null
    appToken = (await ceruden.secrets.get(SECRET_APP_TOKEN))?.trim() || null
  } catch {
    // Keyring may be unavailable on headless Linux; fall back to env.
  }
  botToken = botToken || String(process.env.SLACK_BOT_TOKEN ?? '').trim() || null
  appToken = appToken || String(process.env.SLACK_APP_TOKEN ?? '').trim() || null
  return { botToken, appToken }
}

async function slackApi(method, token, body = null, signal = undefined) {
  const isPost = body !== null
  const response = await fetch(`${SLACK_API}/${method}`, {
    method: isPost ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(isPost ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      'User-Agent': 'ceruden-slack-bot-bridge'
    },
    ...(isPost ? { body: JSON.stringify(body) } : {}),
    signal
  })
  if (!response.ok) {
    throw new Error(`Slack HTTP ${response.status}: ${response.statusText}`)
  }
  const data = await response.json()
  if (!data.ok) {
    throw new Error(`Slack ${method} failed: ${data.error || 'unknown_error'}`)
  }
  return data
}

async function readWorkspaceDiffSummary(workspacePath, hostId) {
  if (!workspacePath || (hostId && hostId !== 'local')) {
    return ''
  }
  try {
    const [statRes, statusRes] = await Promise.all([
      execFileAsync('git', ['-C', workspacePath, 'diff', '--stat'], {
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 512 * 1024,
        windowsHide: true
      }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['-C', workspacePath, 'status', '--short'], {
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 512 * 1024,
        windowsHide: true
      }).catch(() => ({ stdout: '' }))
    ])
    const stat = statRes.stdout.trim()
    const status = statusRes.stdout.trim()
    if (!stat && !status) {
      return 'No uncommitted workspace changes.'
    }
    const parts = []
    if (stat) {
      parts.push(stat)
    }
    if (status) {
      parts.push(`Changed files:\n${status}`)
    }
    return truncate(parts.join('\n\n'), 1400)
  } catch {
    return ''
  }
}

function parseMentionPrompt(rawText, botUserId) {
  let cleaned = String(rawText ?? '')
  if (botUserId) {
    const mentionRegex = new RegExp(`<@${botUserId}(?:\\|[^>]+)?>`, 'g')
    cleaned = cleaned.replace(mentionRegex, ' ')
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim()
  let repoHint = null
  const repoMatch = /^repo:([A-Za-z0-9_.-]+)\s+([\s\S]+)$/i.exec(cleaned)
  if (repoMatch) {
    repoHint = repoMatch[1]
    cleaned = repoMatch[2].trim()
  }
  return { repoHint, promptText: cleaned }
}

function buildShareLink(shareUrlBase, workspaceId) {
  const base = String(shareUrlBase ?? '').trim()
  if (!base || !/^https?:\/\//i.test(base)) {
    return ''
  }
  const normalized = base.endsWith('/') ? base : `${base}/`
  return `${normalized}${encodeURIComponent(workspaceId)}`
}

/** @type {import('ceruden/worker').Activate} */
export default async function activate(ceruden) {
  let latestState = {
    status: 'disconnected',
    transport: 'socket',
    teamName: null,
    botUserId: null,
    botName: null,
    hasBotToken: false,
    hasAppToken: false,
    projects: [],
    selectedProjectId: null,
    runs: [],
    lastEventAt: null,
    error: null
  }

  let socket = null
  let reconnectTimer = null
  let pollTimer = null
  let reconnectAttempt = 0
  let shouldBeConnected = false
  let seenEventKeys = new Set()

  async function listGitProjects(preferredId) {
    const projRes = await ceruden.host.call('project.list', {}).catch(() => ({ projects: [] }))
    const gitProjects = (projRes?.projects ?? [])
      .filter((proj) => proj.kind === 'git')
      .map((proj) => ({
        id: proj.id,
        name: proj.name,
        hostId: proj.hostId ?? null
      }))
    const selected =
      gitProjects.find((proj) => proj.id === preferredId)?.id ?? gitProjects[0]?.id ?? null
    return { gitProjects, selected }
  }

  async function persistRuns(runs) {
    const trimmed = runs.slice(0, MAX_RUNS)
    latestState = { ...latestState, runs: trimmed }
    await ceruden.storage.set(STORAGE_RUNS_KEY, trimmed).catch(() => undefined)
    ceruden.panels.post('slack.updated', latestState)
  }

  async function updateStatusBar() {
    const running = latestState.runs.filter((run) => run.status === 'running').length
    let text = 'Slack: off'
    let tone = 'neutral'
    if (latestState.status === 'connected') {
      text = running > 0 ? `Slack: ${running} running` : 'Slack: live'
      tone = running > 0 ? 'accent' : 'success'
    } else if (latestState.status === 'connecting') {
      text = 'Slack: connecting'
      tone = 'warning'
    } else if (latestState.status === 'error') {
      text = 'Slack: error'
      tone = 'danger'
    }
    await ceruden.host
      .call('statusBar.update', {
        id: 'slack-bridge',
        text,
        tone,
        tooltip: latestState.teamName
          ? `Slack Bot Bridge (${latestState.teamName})`
          : 'Slack Bot Bridge'
      })
      .catch(() => undefined)
  }

  function clearConnectionHandles() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (socket) {
      try {
        socket.close()
      } catch {
        // Ignore close errors.
      }
      socket = null
    }
  }

  async function postSlackReply(channel, threadTs, text) {
    const { botToken } = await readTokens(ceruden)
    if (!botToken) {
      return
    }
    await slackApi('chat.postMessage', botToken, {
      channel,
      thread_ts: threadTs,
      text: truncate(text, 3500)
    }).catch((err) => ceruden.log(`slack reply failed: ${err.message}`))
  }

  async function handleMention({ channel, ts, threadTs, user, text }) {
    const eventKey = `${channel}:${ts}`
    if (seenEventKeys.has(eventKey)) {
      return
    }
    seenEventKeys.add(eventKey)
    if (seenEventKeys.size > 500) {
      seenEventKeys = new Set([...seenEventKeys].slice(-250))
    }

    const settings = (await ceruden.settings.get().catch(() => ({}))) ?? {}
    const allowedChannels = parseCsvList(settings.channelIds)
    if (allowedChannels.length > 0 && !allowedChannels.includes(channel)) {
      return
    }
    const allowedUsers = parseCsvList(settings.allowedUsers)
    if (allowedUsers.length > 0 && user && !allowedUsers.includes(user)) {
      await postSlackReply(
        channel,
        threadTs || ts,
        'Your Slack user ID is not in the Ceruden Slack Bridge allowlist.'
      )
      return
    }
    if (user && latestState.botUserId && user === latestState.botUserId) {
      return
    }

    const { repoHint, promptText } = parseMentionPrompt(text, latestState.botUserId)
    if (!promptText) {
      await postSlackReply(
        channel,
        threadTs || ts,
        'Mention me with a task prompt (optionally prefixed with `repo:<project-name>`).'
      )
      return
    }

    const { gitProjects, selected } = await listGitProjects(String(settings.defaultProjectId ?? ''))
    let targetProject = null
    if (repoHint) {
      targetProject = gitProjects.find(
        (proj) => proj.name.toLowerCase() === repoHint.toLowerCase()
      )
    }
    if (!targetProject) {
      targetProject = gitProjects.find((proj) => proj.id === selected) ?? gitProjects[0] ?? null
    }
    if (!targetProject) {
      await postSlackReply(
        channel,
        threadTs || ts,
        'No Git project is currently open in Ceruden. Open a repository and retry.'
      )
      return
    }

    const agent = VALID_AGENTS.has(settings.agent) ? settings.agent : 'claude'
    const workspaceName = sanitizeWorkspaceName(`slack-${slugify(promptText) || 'task'}`)
    const fullPrompt = truncate(
      [
        `Task requested from Slack channel ${channel}${user ? ` by <@${user}>` : ''}:`,
        '',
        promptText,
        '',
        'Work in this isolated worktree, verify changes with tests, and leave a concise summary.'
      ].join('\n'),
      MAX_PROMPT_CHARS
    )

    const replyThread = threadTs || ts
    try {
      const created = await ceruden.host.call('workspace.create', {
        projectId: targetProject.id,
        ...(targetProject.hostId ? { hostId: targetProject.hostId } : {}),
        name: workspaceName,
        agent,
        prompt: fullPrompt,
        open: false
      })
      const wsRes = await ceruden.host.call('workspace.list', {}).catch(() => ({ workspaces: [] }))
      const createdWs = (wsRes?.workspaces ?? []).find((ws) => ws.id === created.workspaceId)
      const run = {
        id: eventKey,
        channel,
        threadTs: replyThread,
        requestedBy: user || 'unknown',
        projectName: targetProject.name,
        workspaceName,
        workspaceId: created.workspaceId,
        workspacePath: createdWs?.path ?? null,
        hostId: createdWs?.hostId ?? targetProject.hostId ?? null,
        terminalId: created.terminalId ?? null,
        agent,
        prompt: truncate(promptText, 400),
        status: 'running',
        diffSummary: '',
        startedAt: Date.now(),
        completedAt: null
      }
      latestState = { ...latestState, lastEventAt: Date.now() }
      await persistRuns([run, ...latestState.runs])
      await updateStatusBar()

      const shareLink = buildShareLink(settings.shareUrlBase, created.workspaceId)
      const lines = [
        `Queued Ceruden run in *${targetProject.name}* (\`${workspaceName}\`) with *${agent}*.`,
        shareLink ? `Workspace: ${shareLink}` : ''
      ].filter(Boolean)
      await postSlackReply(channel, replyThread, lines.join('\n'))
      await ceruden.host
        .call('notifications.show', {
          title: 'Slack task queued',
          body: `${targetProject.name}: ${truncate(promptText, 120)}`
        })
        .catch(() => undefined)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await postSlackReply(channel, replyThread, `Failed to start Ceruden run: ${message}`)
    }
  }

  async function pollChannelsOnce() {
    const [{ botToken }, settings, savedCursors] = await Promise.all([
      readTokens(ceruden),
      ceruden.settings.get().catch(() => ({})),
      ceruden.storage.get(STORAGE_CURSORS_KEY).catch(() => ({}))
    ])
    if (!botToken) {
      throw new Error('Slack bot token (xoxb-...) is required.')
    }
    const channels = parseCsvList(settings?.channelIds)
    if (channels.length === 0) {
      throw new Error('Add at least one Slack channel ID in Setup to use Channel Polling.')
    }
    if (!latestState.botUserId) {
      const auth = await slackApi('auth.test', botToken)
      latestState = {
        ...latestState,
        teamName: auth.team || null,
        botUserId: auth.user_id || null,
        botName: auth.user || null
      }
    }
    const cursors = typeof savedCursors === 'object' && savedCursors !== null ? { ...savedCursors } : {}
    let cursorsChanged = false

    for (const channel of channels) {
      const oldest = cursors[channel] || String(Math.floor(Date.now() / 1000) - 60)
      const query = new URLSearchParams({
        channel,
        oldest,
        limit: '20',
        inclusive: 'false'
      })
      const history = await slackApi(`conversations.history?${query.toString()}`, botToken)
      const messages = Array.isArray(history.messages) ? [...history.messages].reverse() : []
      let newestTs = cursors[channel] || oldest
      for (const msg of messages) {
        if (msg.ts && Number(msg.ts) > Number(newestTs)) {
          newestTs = msg.ts
        }
        const mentionsBot =
          latestState.botUserId &&
          typeof msg.text === 'string' &&
          msg.text.includes(`<@${latestState.botUserId}`)
        if (mentionsBot && !msg.bot_id) {
          await handleMention({
            channel,
            ts: msg.ts,
            threadTs: msg.thread_ts || msg.ts,
            user: msg.user || '',
            text: msg.text
          })
        }
      }
      if (newestTs !== cursors[channel]) {
        cursors[channel] = newestTs
        cursorsChanged = true
      }
    }
    if (cursorsChanged) {
      await ceruden.storage.set(STORAGE_CURSORS_KEY, cursors).catch(() => undefined)
    }
    latestState = { ...latestState, lastEventAt: Date.now(), error: null }
    ceruden.panels.post('slack.updated', latestState)
  }

  async function openSocketMode(appToken) {
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error(
        'Native WebSocket is not available in this Node runtime. Switch connection mode to Channel Polling.'
      )
    }
    const opened = await slackApi('apps.connections.open', appToken, {})
    const wssUrl = opened.url
    if (!wssUrl) {
      throw new Error('Slack did not return a Socket Mode WebSocket URL.')
    }
    const ws = new globalThis.WebSocket(wssUrl)
    socket = ws

    ws.addEventListener('open', () => {
      reconnectAttempt = 0
      latestState = { ...latestState, status: 'connected', error: null, lastEventAt: Date.now() }
      ceruden.panels.post('slack.updated', latestState)
      void updateStatusBar()
    })

    ws.addEventListener('message', (event) => {
      let frame
      try {
        frame = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (frame.envelope_id && ws.readyState === ws.OPEN) {
        try {
          ws.send(JSON.stringify({ envelope_id: frame.envelope_id }))
        } catch {
          // Ignore send errors if socket closed mid-frame.
        }
      }
      if (frame.type === 'disconnect') {
        try {
          ws.close()
        } catch {
          // Ignore close errors.
        }
        return
      }
      if (frame.type === 'events_api') {
        const inner = frame.payload?.event
        if (inner && inner.type === 'app_mention') {
          void handleMention({
            channel: inner.channel,
            ts: inner.ts,
            threadTs: inner.thread_ts || inner.ts,
            user: inner.user || '',
            text: inner.text || ''
          })
        }
      }
    })

    ws.addEventListener('error', () => {
      ceruden.log('Slack Socket Mode WebSocket error')
    })

    ws.addEventListener('close', () => {
      if (socket === ws) {
        socket = null
      }
      if (!shouldBeConnected) {
        latestState = { ...latestState, status: 'disconnected' }
        ceruden.panels.post('slack.updated', latestState)
        void updateStatusBar()
        return
      }
      reconnectAttempt += 1
      const delayMs = Math.min(60_000, 1500 * Math.pow(2, Math.min(reconnectAttempt, 5)))
      latestState = { ...latestState, status: 'connecting' }
      ceruden.panels.post('slack.updated', latestState)
      void updateStatusBar()
      reconnectTimer = setTimeout(() => {
        if (shouldBeConnected) {
          void connect().catch(() => undefined)
        }
      }, delayMs)
    })
  }

  async function connect() {
    clearConnectionHandles()
    shouldBeConnected = true
    const [{ botToken, appToken }, settings] = await Promise.all([
      readTokens(ceruden),
      ceruden.settings.get().catch(() => ({}))
    ])
    const transport = VALID_TRANSPORTS.has(settings?.transport) ? settings.transport : 'socket'
    const { gitProjects, selected } = await listGitProjects(String(settings?.defaultProjectId ?? ''))

    latestState = {
      ...latestState,
      status: 'connecting',
      transport,
      hasBotToken: Boolean(botToken),
      hasAppToken: Boolean(appToken),
      projects: gitProjects,
      selectedProjectId: selected,
      error: null
    }
    ceruden.panels.post('slack.updated', latestState)
    await updateStatusBar()

    try {
      if (!botToken) {
        throw new Error('Add your Slack bot token (xoxb-...) in Setup first.')
      }
      const auth = await slackApi('auth.test', botToken)
      latestState = {
        ...latestState,
        teamName: auth.team || null,
        botUserId: auth.user_id || null,
        botName: auth.user || null
      }

      if (transport === 'socket') {
        if (!appToken) {
          throw new Error(
            'Socket Mode requires an app-level token (xapp-...) with connections:write scope, or switch to Channel Polling.'
          )
        }
        await openSocketMode(appToken)
      } else {
        await pollChannelsOnce()
        const seconds = Number(settings?.pollSeconds ?? 15)
        const intervalMs = Math.max(5, Math.min(300, Number.isFinite(seconds) ? seconds : 15)) * 1000
        pollTimer = setInterval(() => {
          void pollChannelsOnce().catch((err) => {
            latestState = { ...latestState, error: err.message }
            ceruden.panels.post('slack.updated', latestState)
          })
        }, intervalMs)
        latestState = { ...latestState, status: 'connected', error: null }
        ceruden.panels.post('slack.updated', latestState)
        await updateStatusBar()
      }
      return latestState
    } catch (error) {
      shouldBeConnected = false
      clearConnectionHandles()
      const message = error instanceof Error ? error.message : String(error)
      latestState = { ...latestState, status: 'error', error: message }
      ceruden.panels.post('slack.updated', latestState)
      await updateStatusBar()
      throw error
    }
  }

  async function disconnect() {
    shouldBeConnected = false
    clearConnectionHandles()
    latestState = { ...latestState, status: 'disconnected', error: null }
    ceruden.panels.post('slack.updated', latestState)
    await updateStatusBar()
    return latestState
  }

  async function postRunSummary(runId) {
    const run = latestState.runs.find((item) => item.id === runId)
    if (!run) {
      throw new Error('Run not found.')
    }
    const settings = (await ceruden.settings.get().catch(() => ({}))) ?? {}
    const diffSummary = await readWorkspaceDiffSummary(run.workspacePath, run.hostId)
    const shareLink = buildShareLink(settings.shareUrlBase, run.workspaceId)
    const parts = [
      `Ceruden update for \`${run.workspaceName}\` (*${run.status}*):`,
      diffSummary ? `\`\`\`\n${diffSummary}\n\`\`\`` : 'No local diff output available.',
      shareLink ? `Workspace: ${shareLink}` : ''
    ].filter(Boolean)
    await postSlackReply(run.channel, run.threadTs, parts.join('\n'))
    const updated = latestState.runs.map((item) =>
      item.id === runId ? { ...item, diffSummary } : item
    )
    await persistRuns(updated)
    return { ok: true, diffSummary }
  }

  async function hydrateState() {
    const [{ botToken, appToken }, settings, storedRuns] = await Promise.all([
      readTokens(ceruden),
      ceruden.settings.get().catch(() => ({})),
      ceruden.storage.get(STORAGE_RUNS_KEY).catch(() => [])
    ])
    const { gitProjects, selected } = await listGitProjects(String(settings?.defaultProjectId ?? ''))
    latestState = {
      ...latestState,
      transport: VALID_TRANSPORTS.has(settings?.transport) ? settings.transport : 'socket',
      hasBotToken: Boolean(botToken),
      hasAppToken: Boolean(appToken),
      projects: gitProjects,
      selectedProjectId: selected,
      runs: Array.isArray(storedRuns) ? storedRuns : []
    }
    await updateStatusBar()
    return latestState
  }

  cleanupFns = [
    ceruden.panels.handle('slack.read', async () => hydrateState()),
    ceruden.panels.handle('slack.connect', async () => connect()),
    ceruden.panels.handle('slack.disconnect', async () => disconnect()),
    ceruden.panels.handle('slack.pollNow', async () => {
      await pollChannelsOnce()
      return latestState
    }),
    ceruden.panels.handle('slack.postUpdate', async (input) =>
      postRunSummary(String(input?.runId ?? ''))
    ),
    ceruden.panels.handle('slack.openWorkspace', async (input) => {
      if (input?.workspaceId) {
        await ceruden.host.call('workspace.open', { workspaceId: String(input.workspaceId) })
      }
      return { ok: true }
    }),
    ceruden.panels.handle('slack.readConfig', async () => {
      const settings = (await ceruden.settings.get().catch(() => ({}))) ?? {}
      const { botToken, appToken } = await readTokens(ceruden)
      return {
        transport: VALID_TRANSPORTS.has(settings.transport) ? settings.transport : 'socket',
        channelIds: String(settings.channelIds ?? ''),
        allowedUsers: String(settings.allowedUsers ?? ''),
        agent: VALID_AGENTS.has(settings.agent) ? settings.agent : 'claude',
        defaultProjectId: String(settings.defaultProjectId ?? ''),
        pollSeconds: Number(settings.pollSeconds ?? 15),
        shareUrlBase: String(settings.shareUrlBase ?? ''),
        autoConnect: Boolean(settings.autoConnect),
        hasBotToken: Boolean(botToken),
        hasAppToken: Boolean(appToken)
      }
    }),
    ceruden.panels.handle('slack.saveConfig', async (input) => {
      if (typeof input?.transport === 'string' && VALID_TRANSPORTS.has(input.transport)) {
        await ceruden.settings.set('transport', input.transport)
      }
      if (typeof input?.channelIds === 'string') {
        await ceruden.settings.set('channelIds', input.channelIds.trim())
      }
      if (typeof input?.allowedUsers === 'string') {
        await ceruden.settings.set('allowedUsers', input.allowedUsers.trim())
      }
      if (typeof input?.agent === 'string' && VALID_AGENTS.has(input.agent)) {
        await ceruden.settings.set('agent', input.agent)
      }
      if (typeof input?.defaultProjectId === 'string') {
        await ceruden.settings.set('defaultProjectId', input.defaultProjectId.trim())
      }
      if (typeof input?.shareUrlBase === 'string') {
        await ceruden.settings.set('shareUrlBase', input.shareUrlBase.trim())
      }
      if (typeof input?.autoConnect === 'boolean') {
        await ceruden.settings.set('autoConnect', input.autoConnect)
      }
      if (typeof input?.botToken === 'string') {
        const trimmed = input.botToken.trim()
        if (trimmed) {
          await ceruden.secrets.set(SECRET_BOT_TOKEN, trimmed)
        } else if (input.clearTokens) {
          await ceruden.secrets.delete(SECRET_BOT_TOKEN)
        }
      }
      if (typeof input?.appToken === 'string') {
        const trimmed = input.appToken.trim()
        if (trimmed) {
          await ceruden.secrets.set(SECRET_APP_TOKEN, trimmed)
        } else if (input.clearTokens) {
          await ceruden.secrets.delete(SECRET_APP_TOKEN)
        }
      }
      return hydrateState()
    }),
    ceruden.commands.register('slackBridge.toggle', async () => {
      if (shouldBeConnected) {
        return disconnect()
      }
      return connect()
    }),
    ceruden.commands.register('slackBridge.pollNow', async () => {
      await pollChannelsOnce()
      return { ok: true }
    }),
    ceruden.events.on('agent.status.changed', async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return
      }
      const match = latestState.runs.find(
        (run) =>
          run.status === 'running' &&
          ((payload.terminalId && run.terminalId === payload.terminalId) ||
            (payload.workspaceListId && run.workspaceId === payload.workspaceListId) ||
            (payload.workspaceId && run.workspaceId === payload.workspaceId))
      )
      if (!match) {
        return
      }
      const settings = (await ceruden.settings.get().catch(() => ({}))) ?? {}
      const shareLink = buildShareLink(settings.shareUrlBase, match.workspaceId)

      if (payload.state === 'blocked' || payload.state === 'waiting') {
        const updated = latestState.runs.map((item) =>
          item.id === match.id ? { ...item, status: 'needs-input' } : item
        )
        await persistRuns(updated)
        await postSlackReply(
          match.channel,
          match.threadTs,
          `Agent *${match.agent}* in \`${match.workspaceName}\` is waiting for input in Ceruden.${shareLink ? `\n${shareLink}` : ''}`
        )
        return
      }

      if (payload.state === 'done') {
        const diffSummary = await readWorkspaceDiffSummary(match.workspacePath, match.hostId)
        const updated = latestState.runs.map((item) =>
          item.id === match.id
            ? { ...item, status: 'done', diffSummary, completedAt: Date.now() }
            : item
        )
        await persistRuns(updated)
        await updateStatusBar()
        const lines = [
          `Finished *${match.agent}* run in *${match.projectName}* (\`${match.workspaceName}\`).`,
          diffSummary ? `\`\`\`\n${diffSummary}\n\`\`\`` : '',
          shareLink ? `Workspace: ${shareLink}` : ''
        ].filter(Boolean)
        await postSlackReply(match.channel, match.threadTs, lines.join('\n'))
      }
    }),
    {
      dispose: () => {
        shouldBeConnected = false
        clearConnectionHandles()
      }
    }
  ]

  await hydrateState()
  const autoConnect = await ceruden.settings.get('autoConnect').catch(() => false)
  if (autoConnect === true && latestState.hasBotToken) {
    void connect().catch((err) => ceruden.log(`auto-connect failed: ${err.message}`))
  }
}

export async function deactivate() {
  for (const item of cleanupFns) {
    try {
      item.dispose()
    } catch {
      // Ignore disposal errors on shutdown.
    }
  }
  cleanupFns = []
}
