export {}

export type CheckFailure = {
  id: string
  name: string
  conclusion: string
  detailsUrl: string
  summary: string
}

export type PrReviewComment = {
  id: string
  author: string
  path: string
  line: number | null
  body: string
  createdAt: number
  url: string
}

export type PullRequestSummary = {
  number: number
  title: string
  url: string
  branch: string
  baseBranch: string
  headSha: string
  author: string
  updatedAt: number
  status: 'failing' | 'comments' | 'passing'
  passingCount: number
  pendingCount: number
  failingChecks: CheckFailure[]
  reviewComments: PrReviewComment[]
}

export type AutofixRun = {
  id: string
  prNumber: number
  title: string
  branch: string
  agent: string
  mode: 'checks' | 'comments' | 'all'
  workspaceId: string
  terminalId: string | null
  startedAt: number
}

export type PrAutofixState = {
  repo: string | null
  authMode: 'secrets' | 'env' | 'gh'
  hasToken: boolean
  projectId: string | null
  hostId: string | null
  pullRequests: PullRequestSummary[]
  recentRuns: AutofixRun[]
  lastCheckedAt: number | null
  error: string | null
}

export type PrAutofixConfig = {
  repo: string
  agent: string
  pollSeconds: number
  autoFixFailures: boolean
  includeReviewComments: boolean
  hasToken: boolean
  authMode: 'secrets' | 'env' | 'gh'
}

declare module 'ceruden' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    'prs.read': { input: null; output: PrAutofixState }
    'prs.refresh': { input: null; output: PrAutofixState }
    'prs.fix': {
      input: { prNumber: number; mode?: 'checks' | 'comments' | 'all' }
      output: AutofixRun
    }
    'prs.openWorkspace': { input: { workspaceId: string }; output: { ok: boolean } }
    'prs.readConfig': { input: null; output: PrAutofixConfig }
    'prs.saveConfig': {
      input: {
        repo?: string
        agent?: string
        autoFixFailures?: boolean
        includeReviewComments?: boolean
        token?: string
        clearToken?: boolean
      }
      output: PrAutofixState
    }
  }

  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    'prs.updated': PrAutofixState
  }
}
