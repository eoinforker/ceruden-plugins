export {}

export type SlackQueuedRun = {
  id: string
  channel: string
  threadTs: string
  requestedBy: string
  projectName: string
  workspaceName: string
  workspaceId: string
  workspacePath: string | null
  hostId: string | null
  terminalId: string | null
  agent: string
  prompt: string
  status: 'running' | 'needs-input' | 'done'
  diffSummary: string
  startedAt: number
  completedAt: number | null
}

export type SlackProjectOption = {
  id: string
  name: string
  hostId: string | null
}

export type SlackBridgeState = {
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  transport: 'socket' | 'poll'
  teamName: string | null
  botUserId: string | null
  botName: string | null
  hasBotToken: boolean
  hasAppToken: boolean
  projects: SlackProjectOption[]
  selectedProjectId: string | null
  runs: SlackQueuedRun[]
  lastEventAt: number | null
  error: string | null
}

export type SlackBridgeConfig = {
  transport: 'socket' | 'poll'
  channelIds: string
  allowedUsers: string
  agent: string
  defaultProjectId: string
  pollSeconds: number
  shareUrlBase: string
  autoConnect: boolean
  hasBotToken: boolean
  hasAppToken: boolean
}

declare module 'ceruden' {
  interface PluginRequests {
    'slack.read': { input: null; output: SlackBridgeState }
    'slack.connect': { input: null; output: SlackBridgeState }
    'slack.disconnect': { input: null; output: SlackBridgeState }
    'slack.pollNow': { input: null; output: SlackBridgeState }
    'slack.postUpdate': { input: { runId: string }; output: { ok: boolean; diffSummary: string } }
    'slack.openWorkspace': { input: { workspaceId: string }; output: { ok: boolean } }
    'slack.readConfig': { input: null; output: SlackBridgeConfig }
    'slack.saveConfig': {
      input: {
        transport?: 'socket' | 'poll'
        channelIds?: string
        allowedUsers?: string
        agent?: string
        defaultProjectId?: string
        shareUrlBase?: string
        autoConnect?: boolean
        botToken?: string
        appToken?: string
        clearTokens?: boolean
      }
      output: SlackBridgeState
    }
  }

  interface PluginPanelEvents {
    'slack.updated': SlackBridgeState
  }
}
