export {}

export type LinearIssueItem = {
  id: string
  identifier: string
  title: string
  description: string
  acceptanceCriteria: string[]
  branchName: string
  url: string
  priority: number
  priorityLabel: string
  stateName: string
  stateType: string
  teamKey: string
  assigneeName: string | null
  labels: string[]
  updatedAt: number
  workspaceId: string | null
}

export type LinearProjectOption = {
  id: string
  name: string
  hostId: string | null
}

export type LinearWorktreeState = {
  connected: boolean
  viewerName: string | null
  keySource: 'secrets' | 'env' | 'none'
  issues: LinearIssueItem[]
  projects: LinearProjectOption[]
  selectedProjectId: string | null
  lastSyncedAt: number | null
  error: string | null
}

export type LinearWorktreeConfig = {
  teamKey: string
  scope: 'assigned' | 'ready' | 'team'
  agent: string
  baseBranch: string
  defaultProjectId: string
  moveToInProgress: boolean
  hasApiKey: boolean
  keySource: 'secrets' | 'env' | 'none'
}

declare module 'ceruden' {
  interface PluginRequests {
    'linear.read': { input: null; output: LinearWorktreeState }
    'linear.refresh': { input: null; output: LinearWorktreeState }
    'linear.startWorktree': {
      input: { issueId: string; projectId?: string }
      output: { workspaceId: string; identifier: string; agent: string }
    }
    'linear.openWorkspace': { input: { workspaceId: string }; output: { ok: boolean } }
    'linear.readConfig': { input: null; output: LinearWorktreeConfig }
    'linear.saveConfig': {
      input: {
        teamKey?: string
        scope?: 'assigned' | 'ready' | 'team'
        agent?: string
        baseBranch?: string
        defaultProjectId?: string
        moveToInProgress?: boolean
        apiKey?: string
        clearApiKey?: boolean
      }
      output: LinearWorktreeState
    }
  }

  interface PluginPanelEvents {
    'linear.updated': LinearWorktreeState
  }
}
