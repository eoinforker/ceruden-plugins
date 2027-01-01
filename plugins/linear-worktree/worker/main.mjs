const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql'
const SECRET_API_KEY = 'linearApiKey'
const STORAGE_WORKSPACES_KEY = 'issueWorkspaces'
const MAX_PROMPT_CHARS = 3900
const VALID_AGENTS = new Set(['claude', 'codex', 'gemini', 'opencode', 'cursor'])
const VALID_SCOPES = new Set(['assigned', 'ready', 'team'])

const ISSUES_QUERY = `
  query CerudenLinearQueue($filter: IssueFilter) {
    viewer {
      id
      name
      email
    }
    issues(first: 40, filter: $filter, orderBy: updatedAt) {
      nodes {
        id
        identifier
        title
        description
        branchName
        url
        priority
        priorityLabel
        updatedAt
        state {
          id
          name
          type
        }
        team {
          id
          key
          name
          states {
            nodes {
              id
              name
              type
            }
          }
        }
        assignee {
          name
        }
        labels {
          nodes {
            name
          }
        }
      }
    }
  }
`

const MOVE_ISSUE_MUTATION = `
  mutation CerudenLinearStartIssue($id: String!, $stateId: String!) {
    issueUpdate(id: $id, input: { stateId: $stateId }) {
      success
    }
  }
`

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
  return (cleaned || 'linear-task').slice(0, 80)
}

function sanitizeBranch(raw) {
  const branch = String(raw ?? '').trim()
  if (!branch || branch.startsWith('-') || /\s/.test(branch) || /[\x00-\x1f\x7f]/.test(branch)) {
    return null
  }
  return branch.slice(0, 255)
}

function slugify(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

function extractAcceptanceCriteria(description) {
  const text = String(description ?? '')
  if (!text.trim()) {
    return []
  }
  const checklist = []
  for (const line of text.split('\n')) {
    const match = /^\s*[-*]\s+\[[ xX]\]\s+(.+)$/.exec(line)
    if (match) {
      checklist.push(match[1].trim())
    }
  }
  if (checklist.length > 0) {
    return checklist.slice(0, 12)
  }
  const headingMatch = /#{1,4}\s*acceptance criteria\s*\n([\s\S]*?)(?:\n#{1,4}\s|$)/i.exec(text)
  if (headingMatch) {
    return headingMatch[1]
      .split('\n')
      .map((line) => line.replace(/^\s*[-*\d.)]+\s*/, '').trim())
      .filter(Boolean)
      .slice(0, 12)
  }
  return []
}

async function readApiKey(ceruden) {
  try {
    const saved = await ceruden.secrets.get(SECRET_API_KEY)
    if (saved && saved.trim()) {
      return { apiKey: saved.trim(), source: 'secrets' }
    }
  } catch {
    // Keyring may be unavailable on headless Linux; fall back to env.
  }
  const envKey = String(process.env.LINEAR_API_KEY ?? '').trim()
  if (envKey) {
    return { apiKey: envKey, source: 'env' }
  }
  return { apiKey: null, source: 'none' }
}

async function linearGraphql(apiKey, query, variables, signal) {
  const response = await fetch(LINEAR_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      Authorization: apiKey,
      'Content-Type': 'application/json',
      'User-Agent': 'ceruden-linear-worktree'
    },
    body: JSON.stringify({ query, variables }),
    signal
  })
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 240)
    throw new Error(`Linear API ${response.status}: ${detail || response.statusText}`)
  }
  const payload = await response.json()
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    throw new Error(payload.errors.map((err) => err.message).join('; '))
  }
  return payload.data
}

function buildFilter(scope, teamKey) {
  const filter = {
    state: {
      type: {
        nin: ['completed', 'canceled']
      }
    }
  }
  if (scope === 'assigned') {
    filter.assignee = { isMe: { eq: true } }
  } else if (scope === 'ready') {
    filter.state = { type: { in: ['unstarted', 'backlog'] } }
  }
  if (teamKey) {
    filter.team = { key: { eq: teamKey.toUpperCase() } }
  }
  return filter
}

function buildIssuePrompt(issue, branchName) {
  const lines = [
    `Implement Linear issue ${issue.identifier}: ${issue.title}`,
    `Issue URL: ${issue.url}`,
    `Suggested branch: ${branchName}`,
    `Priority: ${issue.priorityLabel || 'None'} | State: ${issue.stateName} | Team: ${issue.teamKey}`
  ]
  if (issue.labels.length > 0) {
    lines.push(`Labels: ${issue.labels.join(', ')}`)
  }
  if (issue.description) {
    lines.push('', 'Description:', truncate(issue.description.trim(), 1900))
  }
  if (issue.acceptanceCriteria.length > 0) {
    lines.push('', 'Acceptance criteria:')
    for (const item of issue.acceptanceCriteria) {
      lines.push(`- ${item}`)
    }
  }
  lines.push(
    '',
    'Instructions:',
    '1. Explore the relevant code before making edits.',
    '2. Implement the requested change cleanly and add or update tests covering the acceptance criteria.',
    '3. Run the project checks and report a concise summary of changes and verification.'
  )
  return truncate(lines.join('\n'), MAX_PROMPT_CHARS)
}

/** @type {import('ceruden/worker').Activate} */
export default async function activate(ceruden) {
  let latestState = {
    connected: false,
    viewerName: null,
    keySource: 'none',
    issues: [],
    projects: [],
    selectedProjectId: null,
    lastSyncedAt: null,
    error: null
  }
  let rawIssueStates = new Map()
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

  async function updateStatusBar(issues, connected) {
    const text = !connected
      ? 'Linear: setup'
      : `${issues.length} issue${issues.length === 1 ? '' : 's'}`
    await ceruden.host
      .call('statusBar.update', {
        id: 'linear-queue',
        text,
        tone: connected ? (issues.length > 0 ? 'accent' : 'success') : 'neutral',
        tooltip: connected
          ? `Linear Worktree: ${issues.length} active issue(s)`
          : 'Linear Worktree: add LINEAR_API_KEY in Setup'
      })
      .catch(() => undefined)
  }

  async function refresh() {
    activeController?.abort()
    activeController = new AbortController()
    try {
      const [settings, { apiKey, source }, savedMap] = await Promise.all([
        ceruden.settings.get().catch(() => ({})),
        readApiKey(ceruden),
        ceruden.storage.get(STORAGE_WORKSPACES_KEY).catch(() => ({}))
      ])
      const { gitProjects, selected, workspaces } = await listGitProjects(
        String(settings?.defaultProjectId ?? '')
      )
      const liveWorkspaceIds = new Set(workspaces.map((ws) => ws.id))
      const workspaceMap = typeof savedMap === 'object' && savedMap !== null ? savedMap : {}

      if (!apiKey) {
        latestState = {
          connected: false,
          viewerName: null,
          keySource: source,
          issues: [],
          projects: gitProjects,
          selectedProjectId: selected,
          lastSyncedAt: Date.now(),
          error: null
        }
        await updateStatusBar([], false)
        ceruden.panels.post('linear.updated', latestState)
        return latestState
      }

      const scope = VALID_SCOPES.has(settings?.scope) ? settings.scope : 'assigned'
      const teamKey = String(settings?.teamKey ?? '').trim()
      const data = await linearGraphql(
        apiKey,
        ISSUES_QUERY,
        { filter: buildFilter(scope, teamKey) },
        activeController.signal
      )

      const nextTeamStates = new Map()
      const issues = (data?.issues?.nodes ?? []).map((node) => {
        const teamStates = node.team?.states?.nodes ?? []
        const startedState = teamStates.find((st) => st.type === 'started') ?? null
        nextTeamStates.set(node.id, startedState?.id ?? null)

        const branchName =
          sanitizeBranch(node.branchName) ||
          sanitizeBranch(`${node.identifier.toLowerCase()}-${slugify(node.title)}`) ||
          node.identifier.toLowerCase()
        const mappedWorkspaceId = workspaceMap[node.id]?.workspaceId ?? null
        const existingWorkspaceId =
          mappedWorkspaceId && liveWorkspaceIds.has(mappedWorkspaceId) ? mappedWorkspaceId : null

        return {
          id: node.id,
          identifier: node.identifier,
          title: node.title,
          description: truncate(node.description ?? '', 2400),
          acceptanceCriteria: extractAcceptanceCriteria(node.description ?? ''),
          branchName,
          url: node.url,
          priority: Number(node.priority ?? 0),
          priorityLabel: node.priorityLabel || 'No priority',
          stateName: node.state?.name || 'Open',
          stateType: node.state?.type || 'unstarted',
          teamKey: node.team?.key || '',
          assigneeName: node.assignee?.name ?? null,
          labels: (node.labels?.nodes ?? []).map((label) => label.name),
          updatedAt: Date.parse(node.updatedAt) || Date.now(),
          workspaceId: existingWorkspaceId
        }
      })

      rawIssueStates = nextTeamStates
      latestState = {
        connected: true,
        viewerName: data?.viewer?.name ?? data?.viewer?.email ?? 'Connected',
        keySource: source,
        issues,
        projects: gitProjects,
        selectedProjectId: selected,
        lastSyncedAt: Date.now(),
        error: null
      }
      await updateStatusBar(issues, true)
      ceruden.panels.post('linear.updated', latestState)
      return latestState
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      latestState = {
        ...latestState,
        lastSyncedAt: Date.now(),
        error: message
      }
      ceruden.panels.post('linear.updated', latestState)
      return latestState
    }
  }

  async function startWorktree(issueId, requestedProjectId) {
    const issue = latestState.issues.find((item) => item.id === issueId)
    if (!issue) {
      throw new Error('Issue not found in the current list. Refresh and try again.')
    }
    const settings = (await ceruden.settings.get().catch(() => ({}))) ?? {}
    const { gitProjects, selected } = await listGitProjects(
      requestedProjectId || String(settings.defaultProjectId ?? '')
    )
    const targetProject = gitProjects.find((proj) => proj.id === (requestedProjectId || selected))
    if (!targetProject) {
      throw new Error('No Git project is open in Ceruden. Open a Git repository first.')
    }

    const agent = VALID_AGENTS.has(settings.agent) ? settings.agent : 'claude'
    const baseBranch = sanitizeBranch(settings.baseBranch)
    const workspaceName = sanitizeWorkspaceName(issue.branchName || issue.identifier)
    const prompt = buildIssuePrompt(issue, issue.branchName)

    const created = await ceruden.host.call('workspace.create', {
      projectId: targetProject.id,
      ...(targetProject.hostId ? { hostId: targetProject.hostId } : {}),
      name: workspaceName,
      ...(baseBranch ? { baseBranch } : {}),
      agent,
      prompt,
      open: true
    })

    const savedMap = (await ceruden.storage.get(STORAGE_WORKSPACES_KEY).catch(() => ({}))) ?? {}
    const nextMap = {
      ...(typeof savedMap === 'object' && savedMap !== null ? savedMap : {}),
      [issue.id]: {
        identifier: issue.identifier,
        workspaceId: created.workspaceId,
        branchName: issue.branchName,
        createdAt: Date.now()
      }
    }
    await ceruden.storage.set(STORAGE_WORKSPACES_KEY, nextMap).catch(() => undefined)

    if (settings.moveToInProgress !== false && issue.stateType !== 'started') {
      const startedStateId = rawIssueStates.get(issue.id)
      const { apiKey } = await readApiKey(ceruden)
      if (apiKey && startedStateId) {
        await linearGraphql(apiKey, MOVE_ISSUE_MUTATION, {
          id: issue.id,
          stateId: startedStateId
        }).catch((err) => ceruden.log(`could not move ${issue.identifier}: ${err.message}`))
      }
    }

    await ceruden.host
      .call('notifications.show', {
        title: `Worktree ready for ${issue.identifier}`,
        body: `Started ${agent} in ${workspaceName}`
      })
      .catch(() => undefined)

    latestState = {
      ...latestState,
      issues: latestState.issues.map((item) =>
        item.id === issue.id
          ? {
              ...item,
              workspaceId: created.workspaceId,
              stateName:
                settings.moveToInProgress !== false && item.stateType !== 'started'
                  ? 'In Progress'
                  : item.stateName,
              stateType:
                settings.moveToInProgress !== false && item.stateType !== 'started'
                  ? 'started'
                  : item.stateType
            }
          : item
      )
    }
    ceruden.panels.post('linear.updated', latestState)
    return { workspaceId: created.workspaceId, identifier: issue.identifier, agent }
  }

  cleanupFns = [
    ceruden.panels.handle('linear.read', async () => {
      if (!latestState.lastSyncedAt) {
        return refresh()
      }
      return latestState
    }),
    ceruden.panels.handle('linear.refresh', async () => refresh()),
    ceruden.panels.handle('linear.startWorktree', async (input) =>
      startWorktree(String(input?.issueId ?? ''), input?.projectId ? String(input.projectId) : '')
    ),
    ceruden.panels.handle('linear.openWorkspace', async (input) => {
      if (input?.workspaceId) {
        await ceruden.host.call('workspace.open', { workspaceId: String(input.workspaceId) })
      }
      return { ok: true }
    }),
    ceruden.panels.handle('linear.readConfig', async () => {
      const settings = (await ceruden.settings.get().catch(() => ({}))) ?? {}
      const { apiKey, source } = await readApiKey(ceruden)
      return {
        teamKey: String(settings.teamKey ?? ''),
        scope: VALID_SCOPES.has(settings.scope) ? settings.scope : 'assigned',
        agent: VALID_AGENTS.has(settings.agent) ? settings.agent : 'claude',
        baseBranch: String(settings.baseBranch ?? ''),
        defaultProjectId: String(settings.defaultProjectId ?? ''),
        moveToInProgress: settings.moveToInProgress !== false,
        hasApiKey: Boolean(apiKey),
        keySource: source
      }
    }),
    ceruden.panels.handle('linear.saveConfig', async (input) => {
      if (typeof input?.teamKey === 'string') {
        await ceruden.settings.set('teamKey', input.teamKey.trim().toUpperCase())
      }
      if (typeof input?.scope === 'string' && VALID_SCOPES.has(input.scope)) {
        await ceruden.settings.set('scope', input.scope)
      }
      if (typeof input?.agent === 'string' && VALID_AGENTS.has(input.agent)) {
        await ceruden.settings.set('agent', input.agent)
      }
      if (typeof input?.baseBranch === 'string') {
        await ceruden.settings.set('baseBranch', input.baseBranch.trim())
      }
      if (typeof input?.defaultProjectId === 'string') {
        await ceruden.settings.set('defaultProjectId', input.defaultProjectId.trim())
      }
      if (typeof input?.moveToInProgress === 'boolean') {
        await ceruden.settings.set('moveToInProgress', input.moveToInProgress)
      }
      if (typeof input?.apiKey === 'string') {
        const trimmed = input.apiKey.trim()
        if (trimmed) {
          await ceruden.secrets.set(SECRET_API_KEY, trimmed)
        } else if (input.clearApiKey) {
          await ceruden.secrets.delete(SECRET_API_KEY)
        }
      }
      return refresh()
    }),
    ceruden.commands.register('linearWorktree.refresh', async () => {
      const next = await refresh()
      return { count: next.issues.length, connected: next.connected }
    }),
    ceruden.settings.onDidChange(() => {
      void refresh()
    }),
    {
      dispose: () => {
        activeController?.abort()
        activeController = null
      }
    }
  ]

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
