const SECRET_TOKEN_KEY = 'sentryAuthToken'
const STORAGE_TRIAGED_KEY = 'triagedIssues'
const MAX_PROMPT_CHARS = 3900
const SLUG_PATTERN = /^[a-zA-Z0-9._-]+$/
const VALID_AGENTS = new Set(['claude', 'codex', 'gemini', 'opencode', 'cursor'])

let cleanupFns = []

function truncate(text, limit) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 16))}\n...(truncated)`
}

function sanitizeWorkspaceName(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return (cleaned || 'sentry-triage').slice(0, 80)
}

function slugify(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
}

function normalizeBaseUrl(raw) {
  const text = String(raw ?? '').trim() || 'https://sentry.io'
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('Sentry URL must be a valid https:// address.')
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error('Sentry URL must use https:// (or http://localhost for local instances).')
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

async function readToken(ceruden) {
  try {
    const saved = await ceruden.secrets.get(SECRET_TOKEN_KEY)
    if (saved && saved.trim()) {
      return { token: saved.trim(), source: 'secrets' }
    }
  } catch {
    // Keyring may be unavailable on headless Linux; fall back to env.
  }
  const envToken = String(process.env.SENTRY_AUTH_TOKEN ?? '').trim()
  if (envToken) {
    return { token: envToken, source: 'env' }
  }
  return { token: null, source: 'none' }
}

async function sentryFetch(baseUrl, path, token, signal) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'User-Agent': 'ceruden-sentry-triage'
    },
    signal
  })
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 240)
    throw new Error(`Sentry API ${response.status}: ${detail || response.statusText}`)
  }
  return response.json()
}

function formatStackTraceFromEvent(event) {
  const entries = Array.isArray(event?.entries) ? event.entries : []
  const lines = []
  for (const entry of entries) {
    if (entry.type !== 'exception') {
      continue
    }
    const values = Array.isArray(entry.data?.values) ? entry.data.values : []
    for (const exc of values.slice(-2)) {
      const header = `${exc.type || 'Error'}: ${exc.value || ''}`.trim()
      if (header) {
        lines.push(header)
      }
      const frames = Array.isArray(exc.stacktrace?.frames) ? exc.stacktrace.frames : []
      const inApp = frames.filter((frame) => frame.inApp)
      const picked = (inApp.length > 0 ? inApp : frames).slice(-10).reverse()
      for (const frame of picked) {
        const file = frame.filename || frame.absPath || '<unknown>'
        const lineNo = frame.lineNo ? `:${frame.lineNo}` : ''
        const colNo = frame.colNo ? `:${frame.colNo}` : ''
        const fn = frame.function ? ` in ${frame.function}` : ''
        lines.push(`  at ${file}${lineNo}${colNo}${fn}`)
        if (frame.contextLine && String(frame.contextLine).trim()) {
          lines.push(`    > ${String(frame.contextLine).trim()}`)
        }
      }
    }
  }
  if (lines.length === 0 && event?.message) {
    lines.push(String(event.message))
  }
  return truncate(lines.join('\n'), 2200)
}

function extractEventTags(event) {
  const tags = Array.isArray(event?.tags) ? event.tags : []
  const interesting = ['environment', 'release', 'runtime', 'browser', 'os', 'url']
  const out = {}
  for (const tag of tags) {
    if (tag && interesting.includes(tag.key) && tag.value) {
      out[tag.key] = String(tag.value)
    }
  }
  if (event?.release?.version && !out.release) {
    out.release = String(event.release.version)
  }
  return out
}

function buildTriagePrompt(issue, stackTrace, tags) {
  const lines = [
    `Triage and fix Sentry issue ${issue.shortId}: ${issue.title}`,
    `Level: ${issue.level} | Events: ${issue.count} | Affected users: ${issue.userCount}`,
    `Culprit: ${issue.culprit || 'unknown'}`,
    `Permalink: ${issue.permalink}`
  ]
  const tagEntries = Object.entries(tags)
  if (tagEntries.length > 0) {
    lines.push(`Context: ${tagEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  }
  if (stackTrace) {
    lines.push('', 'Latest event stack trace:', '```', stackTrace, '```')
  }
  lines.push(
    '',
    'Instructions:',
    '1. Locate the exact code path shown in the stack trace and identify the root cause.',
    '2. Write a minimal failing test that reproduces this error condition.',
    '3. Implement a clean fix for the root cause (not just suppressing the exception).',
    '4. Run the reproduction test and relevant test suite, then summarize the root cause and fix.'
  )
  return truncate(lines.join('\n'), MAX_PROMPT_CHARS)
}

/** @type {import('ceruden/worker').Activate} */
export default async function activate(ceruden) {
  let latestState = {
    configured: false,
    baseUrl: 'https://sentry.io',
    organization: '',
    project: '',
    query: 'is:unresolved',
    issues: [],
    projects: [],
    selectedProjectId: null,
    lastSyncedAt: null,
    error: null
  }
  let eventCache = new Map()
  let pollTimer = null
  let activeController = null

  async function listGitProjects(preferredId) {
    const [projRes, ctx, wsRes] = await Promise.all([
      ceruden.host.call('project.list', {}).catch(() => ({ projects: [] })),
      ceruden.host.call('workspace.readContext').catch(() => null),
      ceruden.host.call('workspace.list', {}).catch(() => ({ workspaces: [] }))
    ])
    const gitProjects = (projRes?.projects ?? [])
      .filter((proj) => proj.kind === 'git')
      .map((proj) => ({
        id: proj.id,
        name: proj.name,
        hostId: proj.hostId ?? null
      }))
    const workspaces = wsRes?.workspaces ?? []
    const focused = ctx?.workspaceId
      ? workspaces.find((ws) => ws.id === ctx.workspaceId)
      : null
    const selected =
      gitProjects.find((proj) => proj.id === preferredId)?.id ??
      gitProjects.find((proj) => proj.id === focused?.projectId)?.id ??
      gitProjects[0]?.id ??
      null
    return { gitProjects, selected, workspaces }
  }

  async function updateStatusBar(issues, configured) {
    const fatalOrHigh = issues.some(
      (item) => item.level === 'fatal' || Number(item.count) >= 100
    )
    const text = !configured
      ? 'Sentry: setup'
      : issues.length > 0
        ? `${issues.length} Sentry issue${issues.length === 1 ? '' : 's'}`
        : 'Sentry: clear'
    const tone = !configured
      ? 'neutral'
      : fatalOrHigh
        ? 'danger'
        : issues.length > 0
          ? 'warning'
          : 'success'
    await ceruden.host
      .call('statusBar.update', {
        id: 'sentry-unresolved',
        text,
        tone,
        tooltip: configured
          ? `Sentry Triage: ${issues.length} unresolved issue(s)`
          : 'Sentry Triage: configure token, org, and project'
      })
      .catch(() => undefined)
  }

  async function fetchIssuePreview(issueId, baseUrl, token, signal) {
    if (eventCache.has(issueId)) {
      return eventCache.get(issueId)
    }
    const event = await sentryFetch(
      baseUrl,
      `/api/0/issues/${encodeURIComponent(issueId)}/events/latest/`,
      token,
      signal
    )
    const preview = {
      stackTrace: formatStackTraceFromEvent(event),
      tags: extractEventTags(event)
    }
    eventCache.set(issueId, preview)
    return preview
  }

  async function refresh() {
    activeController?.abort()
    activeController = new AbortController()
    try {
      const [settings, { token }, triagedRaw] = await Promise.all([
        ceruden.settings.get().catch(() => ({})),
        readToken(ceruden),
        ceruden.storage.get(STORAGE_TRIAGED_KEY).catch(() => ({}))
      ])
      const baseUrl = normalizeBaseUrl(settings?.baseUrl)
      const organization = String(settings?.organization ?? '').trim()
      const project = String(settings?.project ?? '').trim()
      const query = String(settings?.query ?? 'is:unresolved').trim() || 'is:unresolved'
      const { gitProjects, selected, workspaces } = await listGitProjects(
        String(settings?.defaultProjectId ?? '')
      )
      const liveWorkspaceIds = new Set(workspaces.map((ws) => ws.id))
      const triagedMap = typeof triagedRaw === 'object' && triagedRaw !== null ? triagedRaw : {}

      const configured = Boolean(token && organization && project)
      if (!configured) {
        latestState = {
          configured: false,
          baseUrl,
          organization,
          project,
          query,
          issues: [],
          projects: gitProjects,
          selectedProjectId: selected,
          lastSyncedAt: Date.now(),
          error: null
        }
        await updateStatusBar([], false)
        ceruden.panels.post('sentry.updated', latestState)
        return latestState
      }

      if (!SLUG_PATTERN.test(organization) || !SLUG_PATTERN.test(project)) {
        throw new Error('Organization and project slugs may only contain letters, digits, ., _, and -.')
      }

      const rawIssues = await sentryFetch(
        baseUrl,
        `/api/0/projects/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/issues/?query=${encodeURIComponent(query)}&sort=freq&limit=20`,
        token,
        activeController.signal
      )

      const issues = (Array.isArray(rawIssues) ? rawIssues : []).map((issue) => {
        const id = String(issue.id)
        const cached = eventCache.get(id)
        const mappedWorkspaceId = triagedMap[id]?.workspaceId ?? null
        const workspaceId =
          mappedWorkspaceId && liveWorkspaceIds.has(mappedWorkspaceId) ? mappedWorkspaceId : null
        const metadataPreview =
          issue.metadata?.type || issue.metadata?.value
            ? `${issue.metadata.type || 'Error'}: ${issue.metadata.value || ''}\n  in ${issue.metadata.filename || issue.culprit || 'unknown'}`
            : ''
        return {
          id,
          shortId: String(issue.shortId || id),
          title: String(issue.title || 'Untitled issue'),
          culprit: String(issue.culprit || ''),
          level: String(issue.level || 'error'),
          count: Number(issue.count ?? 0),
          userCount: Number(issue.userCount ?? 0),
          firstSeen: Date.parse(issue.firstSeen) || Date.now(),
          lastSeen: Date.parse(issue.lastSeen) || Date.now(),
          permalink: String(issue.permalink || `${baseUrl}/organizations/${organization}/issues/${id}/`),
          stackPreview: cached?.stackTrace || metadataPreview,
          hasFullTrace: Boolean(cached),
          workspaceId
        }
      })

      latestState = {
        configured: true,
        baseUrl,
        organization,
        project,
        query,
        issues,
        projects: gitProjects,
        selectedProjectId: selected,
        lastSyncedAt: Date.now(),
        error: null
      }
      await updateStatusBar(issues, true)
      ceruden.panels.post('sentry.updated', latestState)
      return latestState
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      latestState = {
        ...latestState,
        lastSyncedAt: Date.now(),
        error: message
      }
      ceruden.panels.post('sentry.updated', latestState)
      return latestState
    }
  }

  async function loadStackTrace(issueId) {
    const { token } = await readToken(ceruden)
    if (!token) {
      throw new Error('Sentry auth token is not configured.')
    }
    const preview = await fetchIssuePreview(issueId, latestState.baseUrl, token)
    latestState = {
      ...latestState,
      issues: latestState.issues.map((issue) =>
        issue.id === issueId
          ? {
              ...issue,
              stackPreview: preview.stackTrace || issue.stackPreview,
              hasFullTrace: true
            }
          : issue
      )
    }
    ceruden.panels.post('sentry.updated', latestState)
    return preview
  }

  async function startTriage(issueId, requestedProjectId) {
    const issue = latestState.issues.find((item) => item.id === issueId)
    if (!issue) {
      throw new Error('Issue not found in the current list. Refresh first.')
    }
    const [settings, { token }] = await Promise.all([
      ceruden.settings.get().catch(() => ({})),
      readToken(ceruden)
    ])
    const { gitProjects, selected } = await listGitProjects(
      requestedProjectId || String(settings?.defaultProjectId ?? '')
    )
    const targetProject = gitProjects.find((proj) => proj.id === (requestedProjectId || selected))
    if (!targetProject) {
      throw new Error('No Git project is open in Ceruden. Open a repository first.')
    }

    let stackTrace = issue.stackPreview
    let tags = {}
    if (token) {
      const preview = await fetchIssuePreview(issue.id, latestState.baseUrl, token).catch(() => null)
      if (preview) {
        stackTrace = preview.stackTrace || stackTrace
        tags = preview.tags || {}
      }
    }

    const agent = VALID_AGENTS.has(settings?.agent) ? settings.agent : 'claude'
    const workspaceName = sanitizeWorkspaceName(
      `sentry-${issue.shortId.toLowerCase()}-${slugify(issue.title)}`
    )
    const prompt = buildTriagePrompt(issue, stackTrace, tags)

    const created = await ceruden.host.call('workspace.create', {
      projectId: targetProject.id,
      ...(targetProject.hostId ? { hostId: targetProject.hostId } : {}),
      name: workspaceName,
      agent,
      prompt,
      open: true
    })

    const saved = (await ceruden.storage.get(STORAGE_TRIAGED_KEY).catch(() => ({}))) ?? {}
    const nextMap = {
      ...(typeof saved === 'object' && saved !== null ? saved : {}),
      [issue.id]: {
        shortId: issue.shortId,
        workspaceId: created.workspaceId,
        startedAt: Date.now()
      }
    }
    await ceruden.storage.set(STORAGE_TRIAGED_KEY, nextMap).catch(() => undefined)

    latestState = {
      ...latestState,
      issues: latestState.issues.map((item) =>
        item.id === issue.id
          ? { ...item, workspaceId: created.workspaceId, stackPreview: stackTrace, hasFullTrace: true }
          : item
      )
    }
    ceruden.panels.post('sentry.updated', latestState)
    await ceruden.host
      .call('notifications.show', {
        title: `Triage started for ${issue.shortId}`,
        body: `Launched ${agent} in ${workspaceName}`
      })
      .catch(() => undefined)
    return { workspaceId: created.workspaceId, shortId: issue.shortId, agent }
  }

  async function schedulePoll() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    const seconds = Number((await ceruden.settings.get('pollSeconds').catch(() => 120)) ?? 120)
    const intervalMs = Math.max(30, Math.min(1800, Number.isFinite(seconds) ? seconds : 120)) * 1000
    pollTimer = setInterval(() => {
      void refresh()
    }, intervalMs)
  }

  cleanupFns = [
    ceruden.panels.handle('sentry.read', async () => {
      if (!latestState.lastSyncedAt) {
        return refresh()
      }
      return latestState
    }),
    ceruden.panels.handle('sentry.refresh', async () => {
      eventCache = new Map()
      return refresh()
    }),
    ceruden.panels.handle('sentry.loadTrace', async (input) =>
      loadStackTrace(String(input?.issueId ?? ''))
    ),
    ceruden.panels.handle('sentry.triage', async (input) =>
      startTriage(String(input?.issueId ?? ''), input?.projectId ? String(input.projectId) : '')
    ),
    ceruden.panels.handle('sentry.openWorkspace', async (input) => {
      if (input?.workspaceId) {
        await ceruden.host.call('workspace.open', { workspaceId: String(input.workspaceId) })
      }
      return { ok: true }
    }),
    ceruden.panels.handle('sentry.readConfig', async () => {
      const settings = (await ceruden.settings.get().catch(() => ({}))) ?? {}
      const { token, source } = await readToken(ceruden)
      return {
        baseUrl: String(settings.baseUrl ?? 'https://sentry.io'),
        organization: String(settings.organization ?? ''),
        project: String(settings.project ?? ''),
        query: String(settings.query ?? 'is:unresolved'),
        agent: VALID_AGENTS.has(settings.agent) ? settings.agent : 'claude',
        pollSeconds: Number(settings.pollSeconds ?? 120),
        defaultProjectId: String(settings.defaultProjectId ?? ''),
        hasToken: Boolean(token),
        tokenSource: source
      }
    }),
    ceruden.panels.handle('sentry.saveConfig', async (input) => {
      if (typeof input?.baseUrl === 'string') {
        await ceruden.settings.set('baseUrl', normalizeBaseUrl(input.baseUrl))
      }
      if (typeof input?.organization === 'string') {
        await ceruden.settings.set('organization', input.organization.trim())
      }
      if (typeof input?.project === 'string') {
        await ceruden.settings.set('project', input.project.trim())
      }
      if (typeof input?.query === 'string') {
        await ceruden.settings.set('query', input.query.trim() || 'is:unresolved')
      }
      if (typeof input?.agent === 'string' && VALID_AGENTS.has(input.agent)) {
        await ceruden.settings.set('agent', input.agent)
      }
      if (typeof input?.defaultProjectId === 'string') {
        await ceruden.settings.set('defaultProjectId', input.defaultProjectId.trim())
      }
      if (typeof input?.token === 'string') {
        const trimmed = input.token.trim()
        if (trimmed) {
          await ceruden.secrets.set(SECRET_TOKEN_KEY, trimmed)
        } else if (input.clearToken) {
          await ceruden.secrets.delete(SECRET_TOKEN_KEY)
        }
      }
      eventCache = new Map()
      await schedulePoll()
      return refresh()
    }),
    ceruden.commands.register('sentryTriage.refresh', async () => {
      eventCache = new Map()
      const next = await refresh()
      return { count: next.issues.length, configured: next.configured }
    }),
    ceruden.settings.onDidChange(({ key }) => {
      if (key === 'pollSeconds') {
        void schedulePoll()
      } else {
        eventCache = new Map()
        void refresh()
      }
    }),
    {
      dispose: () => {
        if (pollTimer) {
          clearInterval(pollTimer)
          pollTimer = null
        }
        activeController?.abort()
        activeController = null
      }
    }
  ]

  await schedulePoll()
  void refresh()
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
