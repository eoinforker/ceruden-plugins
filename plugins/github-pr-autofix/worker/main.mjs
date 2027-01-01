import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const GITHUB_API = 'https://api.github.com'
const TOKEN_SECRET_KEY = 'githubToken'
const STORAGE_RUNS_KEY = 'recentRuns'
const STORAGE_AUTOFIXED_KEY = 'autoFixedShas'
const MAX_PROMPT_CHARS = 3900
const MAX_LOG_SNIPPET = 1800
const MAX_RECENT_RUNS = 25
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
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
  return (cleaned || 'pr-autofix').slice(0, 80)
}

function sanitizeBranch(raw) {
  const branch = String(raw ?? '').trim()
  if (!branch || branch.startsWith('-') || /\s/.test(branch) || /[\x00-\x1f\x7f]/.test(branch)) {
    return null
  }
  return branch.slice(0, 255)
}

function parseGitHubRemote(remoteUrl) {
  const trimmed = String(remoteUrl ?? '').trim()
  const ssh = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(trimmed)
  if (ssh) {
    return `${ssh[1]}/${ssh[2]}`
  }
  const https = /^https?:\/\/(?:[^@\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
    trimmed
  )
  if (https) {
    return `${https[1]}/${https[2]}`
  }
  return null
}

async function runBinary(program, args, options = {}) {
  const { stdout } = await execFileAsync(program, args, {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 20_000,
    maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
    cwd: options.cwd,
    windowsHide: true
  })
  return stdout
}

async function detectRepoFromPath(workspacePath) {
  if (!workspacePath) {
    return null
  }
  try {
    const remote = await runBinary('git', ['-C', workspacePath, 'remote', 'get-url', 'origin'], {
      timeoutMs: 8000
    })
    return parseGitHubRemote(remote)
  } catch {
    return null
  }
}

async function readToken(ceruden) {
  try {
    const saved = await ceruden.secrets.get(TOKEN_SECRET_KEY)
    if (saved && saved.trim()) {
      return { token: saved.trim(), source: 'secrets' }
    }
  } catch {
    // Keyring may be unavailable on headless Linux; fall back to env or gh CLI.
  }
  const envToken = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim()
  if (envToken) {
    return { token: envToken, source: 'env' }
  }
  return { token: null, source: 'gh' }
}

async function githubFetch(path, token, signal, accept = 'application/vnd.github+json') {
  const response = await fetch(`${GITHUB_API}${path}`, {
    headers: {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      'User-Agent': 'ceruden-github-pr-autofix',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    signal
  })
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 240)
    throw new Error(`GitHub API ${response.status}: ${detail || response.statusText}`)
  }
  if (accept.includes('json')) {
    return response.json()
  }
  return response.text()
}

function isFailingConclusion(conclusion) {
  const normalized = String(conclusion ?? '').toLowerCase()
  return (
    normalized === 'failure' ||
    normalized === 'timed_out' ||
    normalized === 'startup_failure' ||
    normalized === 'action_required'
  )
}

async function fetchPrsViaRest(repo, token, includeComments, signal) {
  const [owner, name] = repo.split('/')
  const encOwner = encodeURIComponent(owner)
  const encName = encodeURIComponent(name)
  const pulls = await githubFetch(
    `/repos/${encOwner}/${encName}/pulls?state=open&sort=updated&direction=desc&per_page=15`,
    token,
    signal
  )
  const results = []
  for (const pr of pulls) {
    const sha = pr.head?.sha ?? ''
    let failingChecks = []
    let passingCount = 0
    let pendingCount = 0
    if (sha) {
      const checkData = await githubFetch(
        `/repos/${encOwner}/${encName}/commits/${encodeURIComponent(sha)}/check-runs?per_page=50`,
        token,
        signal
      ).catch(() => ({ check_runs: [] }))
      for (const run of checkData.check_runs ?? []) {
        if (run.status !== 'completed') {
          pendingCount += 1
        } else if (isFailingConclusion(run.conclusion)) {
          failingChecks.push({
            id: String(run.id),
            name: run.name || 'Unnamed check',
            conclusion: run.conclusion || 'failure',
            detailsUrl: run.html_url || run.details_url || pr.html_url,
            summary: run.output?.title || run.output?.summary || ''
          })
        } else {
          passingCount += 1
        }
      }
    }

    let reviewComments = []
    if (includeComments) {
      const comments = await githubFetch(
        `/repos/${encOwner}/${encName}/pulls/${pr.number}/comments?sort=updated&direction=desc&per_page=10`,
        token,
        signal
      ).catch(() => [])
      reviewComments = comments.slice(0, 6).map((comment) => ({
        id: String(comment.id),
        author: comment.user?.login || 'reviewer',
        path: comment.path || '',
        line: typeof comment.line === 'number' ? comment.line : comment.original_line ?? null,
        body: truncate(comment.body || '', 320),
        createdAt: Date.parse(comment.updated_at || comment.created_at) || Date.now(),
        url: comment.html_url || pr.html_url
      }))
    }

    const status =
      failingChecks.length > 0 ? 'failing' : reviewComments.length > 0 ? 'comments' : 'passing'
    results.push({
      number: pr.number,
      title: pr.title || `PR #${pr.number}`,
      url: pr.html_url,
      branch: pr.head?.ref || '',
      baseBranch: pr.base?.ref || 'main',
      headSha: sha,
      author: pr.user?.login || 'unknown',
      updatedAt: Date.parse(pr.updated_at) || Date.now(),
      status,
      passingCount,
      pendingCount,
      failingChecks,
      reviewComments
    })
  }
  return results
}

async function fetchPrsViaGh(repo, includeComments) {
  const fields = 'number,title,url,headRefName,baseRefName,headRefOid,author,updatedAt,statusCheckRollup,comments,reviews'
  const raw = await runBinary('gh', [
    'pr',
    'list',
    '--repo',
    repo,
    '--state',
    'open',
    '--limit',
    '15',
    '--json',
    fields
  ])
  const pulls = JSON.parse(raw || '[]')
  const results = []
  for (const pr of pulls) {
    const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : []
    const failingChecks = []
    let passingCount = 0
    let pendingCount = 0
    for (const check of checks) {
      const state = String(check.conclusion || check.state || '').toLowerCase()
      const status = String(check.status || '').toLowerCase()
      if (status && status !== 'completed' && !state) {
        pendingCount += 1
      } else if (
        isFailingConclusion(state) ||
        state === 'error' ||
        state === 'failed'
      ) {
        const detailsUrl = check.detailsUrl || check.targetUrl || pr.url
        const jobMatch = /\/jobs\/(\d+)/.exec(detailsUrl || '')
        failingChecks.push({
          id: jobMatch ? jobMatch[1] : check.name || check.context || 'check',
          name: check.name || check.context || 'Unnamed check',
          conclusion: state || 'failure',
          detailsUrl,
          summary: ''
        })
      } else if (state === 'pending' || state === 'in_progress' || state === 'queued') {
        pendingCount += 1
      } else {
        passingCount += 1
      }
    }

    const reviewComments = []
    if (includeComments) {
      const reviews = Array.isArray(pr.reviews) ? pr.reviews : []
      for (const review of reviews) {
        if (review.body && review.body.trim()) {
          reviewComments.push({
            id: String(review.id || review.submittedAt || reviewComments.length),
            author: review.author?.login || 'reviewer',
            path: '',
            line: null,
            body: truncate(review.body.trim(), 320),
            createdAt: Date.parse(review.submittedAt) || Date.now(),
            url: pr.url
          })
        }
      }
      const issueComments = Array.isArray(pr.comments) ? pr.comments : []
      for (const comment of issueComments.slice(-5)) {
        if (comment.body && comment.body.trim()) {
          reviewComments.push({
            id: String(comment.id || comment.createdAt || reviewComments.length),
            author: comment.author?.login || 'reviewer',
            path: '',
            line: null,
            body: truncate(comment.body.trim(), 320),
            createdAt: Date.parse(comment.updatedAt || comment.createdAt) || Date.now(),
            url: comment.url || pr.url
          })
        }
      }
    }

    const status =
      failingChecks.length > 0 ? 'failing' : reviewComments.length > 0 ? 'comments' : 'passing'
    results.push({
      number: pr.number,
      title: pr.title || `PR #${pr.number}`,
      url: pr.url,
      branch: pr.headRefName || '',
      baseBranch: pr.baseRefName || 'main',
      headSha: pr.headRefOid || '',
      author: pr.author?.login || 'unknown',
      updatedAt: Date.parse(pr.updatedAt) || Date.now(),
      status,
      passingCount,
      pendingCount,
      failingChecks,
      reviewComments: reviewComments.slice(0, 6)
    })
  }
  return results
}

async function fetchFailureLogSnippet(repo, check, token, signal) {
  if (!check) {
    return ''
  }
  if (token && /^\d+$/.test(String(check.id))) {
    const [owner, name] = repo.split('/')
    try {
      const text = await githubFetch(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/jobs/${check.id}/logs`,
        token,
        signal,
        'text/plain'
      )
      const tail = String(text).split('\n').slice(-60).join('\n')
      return truncate(tail, MAX_LOG_SNIPPET)
    } catch {
      return check.summary ? truncate(check.summary, MAX_LOG_SNIPPET) : ''
    }
  }
  const runMatch = /\/actions\/runs\/(\d+)/.exec(check.detailsUrl || '')
  if (runMatch) {
    try {
      const output = await runBinary(
        'gh',
        ['run', 'view', runMatch[1], '--repo', repo, '--log-failed'],
        { timeoutMs: 15_000 }
      )
      const tail = output.split('\n').slice(-60).join('\n')
      return truncate(tail, MAX_LOG_SNIPPET)
    } catch {
      return check.summary ? truncate(check.summary, MAX_LOG_SNIPPET) : ''
    }
  }
  return check.summary ? truncate(check.summary, MAX_LOG_SNIPPET) : ''
}

function buildFixPrompt(pr, repo, mode, logSnippet) {
  const lines = [
    `Inspect and fix pull request #${pr.number} in ${repo}: "${pr.title}".`,
    `PR branch: ${pr.branch} (base: ${pr.baseBranch}).`,
    `PR URL: ${pr.url}`
  ]
  if (mode === 'checks' || pr.failingChecks.length > 0) {
    lines.push('', 'Failing CI checks:')
    for (const check of pr.failingChecks.slice(0, 6)) {
      lines.push(`- ${check.name} (${check.conclusion}): ${check.detailsUrl}`)
    }
    if (logSnippet) {
      lines.push('', 'Failure log excerpt:', '```', logSnippet, '```')
    }
  }
  if ((mode === 'comments' || mode === 'all') && pr.reviewComments.length > 0) {
    lines.push('', 'Recent review comments to address:')
    for (const comment of pr.reviewComments.slice(0, 5)) {
      const loc = comment.path
        ? ` (${comment.path}${comment.line ? `:${comment.line}` : ''})`
        : ''
      lines.push(`- @${comment.author}${loc}: ${comment.body}`)
    }
  }
  lines.push(
    '',
    'Instructions:',
    '1. Verify you are on the PR branch or fetch and check out the latest PR commits.',
    '2. Reproduce the failure locally and inspect the root cause.',
    '3. Apply a clean, minimal fix and run the relevant test suite and type checks.',
    '4. Summarize the root cause, changes made, and verification output clearly.'
  )
  return truncate(lines.join('\n'), MAX_PROMPT_CHARS)
}

/** @type {import('ceruden/worker').Activate} */
export default async function activate(ceruden) {
  let latestState = {
    repo: null,
    authMode: 'gh',
    hasToken: false,
    projectId: null,
    hostId: null,
    pullRequests: [],
    recentRuns: [],
    lastCheckedAt: null,
    error: null
  }
  let pollTimer = null
  let activeController = null
  let inFlightRefresh = null

  async function resolveRepoAndProject() {
    const allSettings = (await ceruden.settings.get()) ?? {}
    const override = String(allSettings.repo ?? '').trim()
    const [ctx, wsResult, projResult] = await Promise.all([
      ceruden.host.call('workspace.readContext').catch(() => null),
      ceruden.host.call('workspace.list', {}).catch(() => ({ workspaces: [] })),
      ceruden.host.call('project.list', {}).catch(() => ({ projects: [] }))
    ])
    const workspaces = wsResult?.workspaces ?? []
    const projects = projResult?.projects ?? []
    const focused = ctx?.workspaceId
      ? workspaces.find((ws) => ws.id === ctx.workspaceId)
      : workspaces[0]
    const project = focused?.projectId
      ? projects.find((proj) => proj.id === focused.projectId)
      : projects.find((proj) => proj.kind === 'git')

    let repo = REPO_PATTERN.test(override) ? override : null
    if (!repo && focused?.path && (!focused.hostId || focused.hostId === 'local')) {
      repo = await detectRepoFromPath(focused.path)
    }
    if (!repo && project?.path && (!project.hostId || project.hostId === 'local')) {
      repo = await detectRepoFromPath(project.path)
    }
    return {
      repo,
      settings: allSettings,
      workspaces,
      projectId: project?.id ?? null,
      hostId: project?.hostId ?? null
    }
  }

  async function updateStatusBar(pullRequests, repo) {
    const failing = pullRequests.filter((pr) => pr.failingChecks.length > 0).length
    const comments = pullRequests.filter(
      (pr) => pr.failingChecks.length === 0 && pr.reviewComments.length > 0
    ).length
    const text = !repo
      ? 'PRs: setup'
      : failing > 0
        ? `${failing} failing PR${failing === 1 ? '' : 's'}`
        : comments > 0
          ? `${comments} PR comment${comments === 1 ? '' : 's'}`
          : `${pullRequests.length} PRs ok`
    const tone = !repo ? 'neutral' : failing > 0 ? 'danger' : comments > 0 ? 'warning' : 'success'
    await ceruden.host
      .call('statusBar.update', {
        id: 'failing-prs',
        text,
        tone,
        tooltip: repo ? `GitHub PR Autofix (${repo})` : 'GitHub PR Autofix: configure a repository'
      })
      .catch(() => undefined)
  }

  async function launchFix(prNumber, mode = 'all', isAuto = false) {
    const pr = latestState.pullRequests.find((item) => item.number === Number(prNumber))
    if (!pr) {
      throw new Error(`Pull request #${prNumber} is not in the current list. Refresh first.`)
    }
    const { repo, settings, workspaces, projectId, hostId } = await resolveRepoAndProject()
    const targetRepo = repo || latestState.repo
    if (!targetRepo) {
      throw new Error('No GitHub repository detected. Set owner/repo in Setup.')
    }
    const { token } = await readToken(ceruden)
    const firstFailure = pr.failingChecks[0] ?? null
    const logSnippet = await fetchFailureLogSnippet(targetRepo, firstFailure, token)
    const prompt = buildFixPrompt(pr, targetRepo, mode, logSnippet)
    const agent = VALID_AGENTS.has(settings.agent) ? settings.agent : 'claude'

    const matchingWorkspace = workspaces.find(
      (ws) => ws.branch === pr.branch && (!projectId || ws.projectId === projectId)
    )
    let workspaceId
    let terminalId
    if (matchingWorkspace) {
      const launched = await ceruden.host.call('agent.launch', {
        workspaceId: matchingWorkspace.id,
        agent,
        prompt
      })
      workspaceId = matchingWorkspace.id
      terminalId = launched.terminalId
      if (!isAuto) {
        await ceruden.host.call('workspace.open', { workspaceId }).catch(() => undefined)
      }
    } else {
      if (!projectId) {
        throw new Error('No Git project is open in Ceruden to create a PR autofix worktree.')
      }
      const baseBranch = sanitizeBranch(pr.branch) || sanitizeBranch(pr.baseBranch)
      const created = await ceruden.host.call('workspace.create', {
        projectId,
        ...(hostId ? { hostId } : {}),
        name: sanitizeWorkspaceName(`pr-${pr.number}-fix`),
        ...(baseBranch ? { baseBranch } : {}),
        agent,
        prompt,
        open: !isAuto
      })
      workspaceId = created.workspaceId
      terminalId = created.terminalId ?? null
    }

    const storedRuns = await ceruden.storage.get(STORAGE_RUNS_KEY).catch(() => [])
    const runEntry = {
      id: `${pr.number}:${Date.now()}`,
      prNumber: pr.number,
      title: pr.title,
      branch: pr.branch,
      agent,
      mode,
      workspaceId,
      terminalId,
      startedAt: Date.now()
    }
    const nextRuns = [runEntry, ...(Array.isArray(storedRuns) ? storedRuns : [])].slice(
      0,
      MAX_RECENT_RUNS
    )
    await ceruden.storage.set(STORAGE_RUNS_KEY, nextRuns).catch(() => undefined)
    latestState = { ...latestState, recentRuns: nextRuns }
    ceruden.panels.post('prs.updated', latestState)
    await ceruden.host
      .call('notifications.show', {
        title: `PR #${pr.number} autofix started`,
        body: `Launched ${agent} on ${pr.branch}`
      })
      .catch(() => undefined)
    return runEntry
  }

  async function refresh(triggerAuto = false) {
    if (inFlightRefresh) {
      return inFlightRefresh
    }
    inFlightRefresh = (async () => {
      activeController?.abort()
      activeController = new AbortController()
      try {
        const [{ repo, settings, projectId, hostId }, { token, source }, storedRuns] =
          await Promise.all([
            resolveRepoAndProject(),
            readToken(ceruden),
            ceruden.storage.get(STORAGE_RUNS_KEY).catch(() => [])
          ])
        const recentRuns = Array.isArray(storedRuns) ? storedRuns : []
        if (!repo) {
          latestState = {
            repo: null,
            authMode: source,
            hasToken: Boolean(token),
            projectId,
            hostId,
            pullRequests: [],
            recentRuns,
            lastCheckedAt: Date.now(),
            error: null
          }
          await updateStatusBar([], null)
          ceruden.panels.post('prs.updated', latestState)
          return latestState
        }

        const includeComments = settings.includeReviewComments !== false
        const pullRequests = token
          ? await fetchPrsViaRest(repo, token, includeComments, activeController.signal)
          : await fetchPrsViaGh(repo, includeComments)

        latestState = {
          repo,
          authMode: source,
          hasToken: Boolean(token),
          projectId,
          hostId,
          pullRequests,
          recentRuns,
          lastCheckedAt: Date.now(),
          error: null
        }
        await updateStatusBar(pullRequests, repo)
        ceruden.panels.post('prs.updated', latestState)

        if (triggerAuto && settings.autoFixFailures === true) {
          const seen = (await ceruden.storage.get(STORAGE_AUTOFIXED_KEY).catch(() => ({}))) ?? {}
          const updatedSeen = { ...seen }
          let changed = false
          for (const pr of pullRequests) {
            if (pr.failingChecks.length > 0 && pr.headSha) {
              const key = `${repo}#${pr.number}`
              if (updatedSeen[key] !== pr.headSha) {
                updatedSeen[key] = pr.headSha
                changed = true
                await launchFix(pr.number, 'checks', true).catch((err) =>
                  ceruden.log(`auto-fix failed for PR #${pr.number}: ${err.message}`)
                )
              }
            }
          }
          if (changed) {
            await ceruden.storage.set(STORAGE_AUTOFIXED_KEY, updatedSeen).catch(() => undefined)
          }
        }
        return latestState
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        latestState = {
          ...latestState,
          lastCheckedAt: Date.now(),
          error: message
        }
        ceruden.panels.post('prs.updated', latestState)
        return latestState
      } finally {
        inFlightRefresh = null
      }
    })()
    return inFlightRefresh
  }

  async function schedulePoll() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    const seconds = Number((await ceruden.settings.get('pollSeconds').catch(() => 60)) ?? 60)
    const intervalMs = Math.max(15, Math.min(900, Number.isFinite(seconds) ? seconds : 60)) * 1000
    pollTimer = setInterval(() => {
      void refresh(true)
    }, intervalMs)
  }

  cleanupFns = [
    ceruden.panels.handle('prs.read', async () => {
      if (!latestState.lastCheckedAt) {
        return refresh(false)
      }
      return latestState
    }),
    ceruden.panels.handle('prs.refresh', async () => refresh(false)),
    ceruden.panels.handle('prs.fix', async (input) => {
      const prNumber = Number(input?.prNumber)
      const mode = input?.mode === 'checks' || input?.mode === 'comments' ? input.mode : 'all'
      return launchFix(prNumber, mode, false)
    }),
    ceruden.panels.handle('prs.openWorkspace', async (input) => {
      if (input?.workspaceId) {
        await ceruden.host.call('workspace.open', { workspaceId: String(input.workspaceId) })
      }
      return { ok: true }
    }),
    ceruden.panels.handle('prs.saveConfig', async (input) => {
      if (typeof input?.repo === 'string') {
        const repo = input.repo.trim()
        if (repo && !REPO_PATTERN.test(repo)) {
          throw new Error('Repository must be in owner/repo format.')
        }
        await ceruden.settings.set('repo', repo)
      }
      if (typeof input?.agent === 'string' && VALID_AGENTS.has(input.agent)) {
        await ceruden.settings.set('agent', input.agent)
      }
      if (typeof input?.autoFixFailures === 'boolean') {
        await ceruden.settings.set('autoFixFailures', input.autoFixFailures)
      }
      if (typeof input?.includeReviewComments === 'boolean') {
        await ceruden.settings.set('includeReviewComments', input.includeReviewComments)
      }
      if (typeof input?.token === 'string') {
        const trimmed = input.token.trim()
        if (trimmed) {
          await ceruden.secrets.set(TOKEN_SECRET_KEY, trimmed)
        } else if (input.clearToken) {
          await ceruden.secrets.delete(TOKEN_SECRET_KEY)
        }
      }
      await schedulePoll()
      return refresh(false)
    }),
    ceruden.panels.handle('prs.readConfig', async () => {
      const settings = (await ceruden.settings.get()) ?? {}
      const { token, source } = await readToken(ceruden)
      return {
        repo: String(settings.repo ?? ''),
        agent: String(settings.agent ?? 'claude'),
        pollSeconds: Number(settings.pollSeconds ?? 60),
        autoFixFailures: Boolean(settings.autoFixFailures),
        includeReviewComments: settings.includeReviewComments !== false,
        hasToken: Boolean(token),
        authMode: source
      }
    }),
    ceruden.commands.register('prAutofix.refresh', async () => {
      const state = await refresh(false)
      return { repo: state.repo, count: state.pullRequests.length }
    }),
    ceruden.events.on('workspace.changed', () => {
      void refresh(false)
    }),
    ceruden.settings.onDidChange(({ key }) => {
      if (key === 'pollSeconds') {
        void schedulePoll()
      } else {
        void refresh(false)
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
  void refresh(false)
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
