export {}

export type SentryIssueSummary = {
  id: string
  shortId: string
  title: string
  culprit: string
  level: string
  count: number
  userCount: number
  firstSeen: number
  lastSeen: number
  permalink: string
  stackPreview: string
  hasFullTrace: boolean
  workspaceId: string | null
}

export type SentryProjectOption = {
  id: string
  name: string
  hostId: string | null
}

export type SentryTriageState = {
  configured: boolean
  baseUrl: string
  organization: string
  project: string
  query: string
  issues: SentryIssueSummary[]
  projects: SentryProjectOption[]
  selectedProjectId: string | null
  lastSyncedAt: number | null
  error: string | null
}

export type SentryTriageConfig = {
  baseUrl: string
  organization: string
  project: string
  query: string
  agent: string
  pollSeconds: number
  defaultProjectId: string
  hasToken: boolean
  tokenSource: 'secrets' | 'env' | 'none'
}

declare module 'ceruden' {
  interface PluginRequests {
    'sentry.read': { input: null; output: SentryTriageState }
    'sentry.refresh': { input: null; output: SentryTriageState }
    'sentry.loadTrace': {
      input: { issueId: string }
      output: { stackTrace: string; tags: Record<string, string> }
    }
    'sentry.triage': {
      input: { issueId: string; projectId?: string }
      output: { workspaceId: string; shortId: string; agent: string }
    }
    'sentry.openWorkspace': { input: { workspaceId: string }; output: { ok: boolean } }
    'sentry.readConfig': { input: null; output: SentryTriageConfig }
    'sentry.saveConfig': {
      input: {
        baseUrl?: string
        organization?: string
        project?: string
        query?: string
        agent?: string
        defaultProjectId?: string
        token?: string
        clearToken?: boolean
      }
      output: SentryTriageState
    }
  }

  interface PluginPanelEvents {
    'sentry.updated': SentryTriageState
  }
}
