import {
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  KeyValue,
  RelativeTime,
  Row,
  Select,
  Skeleton,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  atom,
  plugin,
  read,
  set,
  type PanelContext
} from 'ceruden'
import type { SlackBridgeConfig, SlackBridgeState, SlackQueuedRun } from './protocol'

const activeTab = atom('tab', 'queue', { persist: 'plugin' })
const state = atom<SlackBridgeState | null>(null)
const config = atom<SlackBridgeConfig | null>(null)
const loading = atom(false)
const busyRunId = atom<string | null>(null)
const actionError = atom<string | null>(null)
const actionNotice = atom<string | null>(null)

const transportDraft = atom<'socket' | 'poll'>('socket')
const channelIdsDraft = atom('')
const allowedUsersDraft = atom('')
const agentDraft = atom('claude')
const projectDraft = atom('')
const shareUrlDraft = atom('')
const autoConnectDraft = atom(false)
const botTokenDraft = atom('')
const appTokenDraft = atom('')

const AGENT_OPTIONS = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'gemini', label: 'Gemini CLI' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'cursor', label: 'Cursor' }
]

const TRANSPORT_OPTIONS = [
  { value: 'socket', label: 'Socket Mode (real-time, no webhooks)' },
  { value: 'poll', label: 'Channel Polling (bot token only)' }
]

function statusTone(
  status: SlackBridgeState['status']
): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'connected') return 'success'
  if (status === 'connecting') return 'warning'
  if (status === 'error') return 'danger'
  return 'neutral'
}

function runTone(status: SlackQueuedRun['status']): 'accent' | 'warning' | 'success' {
  if (status === 'done') return 'success'
  if (status === 'needs-input') return 'warning'
  return 'accent'
}

async function loadState(): Promise<void> {
  set(loading, true)
  try {
    const next = await plugin.request('slack.read', null)
    set(state, next)
    if (!read(projectDraft) && next.selectedProjectId) {
      set(projectDraft, next.selectedProjectId)
    }
    set(actionError, null)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(loading, false)
  }
}

async function loadConfig(): Promise<void> {
  try {
    const next = await plugin.request('slack.readConfig', null)
    set(config, next)
    set(transportDraft, next.transport)
    set(channelIdsDraft, next.channelIds)
    set(allowedUsersDraft, next.allowedUsers)
    set(agentDraft, next.agent)
    set(projectDraft, next.defaultProjectId)
    set(shareUrlDraft, next.shareUrlBase)
    set(autoConnectDraft, next.autoConnect)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  }
}

async function toggleConnection(): Promise<void> {
  const current = read(state)
  set(loading, true)
  set(actionError, null)
  set(actionNotice, null)
  try {
    const next =
      current?.status === 'connected' || current?.status === 'connecting'
        ? await plugin.request('slack.disconnect', null)
        : await plugin.request('slack.connect', null)
    set(state, next)
    set(
      actionNotice,
      next.status === 'connected' ? 'Slack Bot Bridge connected.' : 'Slack Bot Bridge disconnected.'
    )
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(loading, false)
  }
}

async function pollNow(): Promise<void> {
  set(loading, true)
  set(actionError, null)
  try {
    const next = await plugin.request('slack.pollNow', null)
    set(state, next)
    set(actionNotice, 'Polled configured Slack channels.')
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(loading, false)
  }
}

async function postUpdate(runId: string): Promise<void> {
  set(busyRunId, runId)
  set(actionError, null)
  set(actionNotice, null)
  try {
    await plugin.request('slack.postUpdate', { runId })
    set(actionNotice, 'Posted diff summary to the Slack thread.')
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(busyRunId, null)
  }
}

async function saveSetup(clearTokens = false): Promise<void> {
  set(loading, true)
  set(actionError, null)
  set(actionNotice, null)
  try {
    const next = await plugin.request('slack.saveConfig', {
      transport: read(transportDraft),
      channelIds: read(channelIdsDraft),
      allowedUsers: read(allowedUsersDraft),
      agent: read(agentDraft),
      defaultProjectId: read(projectDraft),
      shareUrlBase: read(shareUrlDraft),
      autoConnect: read(autoConnectDraft),
      ...(clearTokens
        ? { botToken: '', appToken: '', clearTokens: true }
        : {
            ...(read(botTokenDraft).trim() ? { botToken: read(botTokenDraft).trim() } : {}),
            ...(read(appTokenDraft).trim() ? { appToken: read(appTokenDraft).trim() } : {})
          })
    })
    set(state, next)
    set(botTokenDraft, '')
    set(appTokenDraft, '')
    await loadConfig()
    set(actionNotice, clearTokens ? 'Cleared saved Slack tokens.' : 'Saved Slack Bridge settings.')
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(loading, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('slack.updated', (next) => set(state, next)))
  void loadState()
  void loadConfig()
}

function RunCard({ run }: { run: SlackQueuedRun }) {
  const isBusy = read(busyRunId) === run.id
  return (
    <Card title={run.workspaceName} description={`${run.projectName} (${run.channel})`}>
      <Stack gap="sm">
        <Row justify="between" wrap>
          <Row gap="xs">
            <Badge tone={runTone(run.status)}>{run.status}</Badge>
            <Badge tone="neutral">{run.agent}</Badge>
          </Row>
          <RelativeTime at={run.startedAt} format="short" muted />
        </Row>

        <Text size="xs" muted>
          {run.prompt}
        </Text>

        {run.diffSummary ? (
          <Collapsible title="Diff summary">
            <Code block>{run.diffSummary}</Code>
          </Collapsible>
        ) : null}

        <Row gap="xs" wrap>
          <Button
            size="sm"
            tone="accent"
            icon="folder"
            onPress={() =>
              void plugin.request('slack.openWorkspace', { workspaceId: run.workspaceId })
            }
          >
            Open Worktree
          </Button>
          <Button
            size="sm"
            variant="outline"
            icon="upload"
            disabled={isBusy}
            onPress={() => void postUpdate(run.id)}
          >
            {isBusy ? 'Posting...' : 'Post Diff to Slack'}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const current = read(state)
  const cfg = read(config)
  const isLoading = read(loading)
  const error = read(actionError) ?? current?.error ?? null
  const notice = read(actionNotice)
  const isLive = current?.status === 'connected' || current?.status === 'connecting'

  const projectOptions = (current?.projects ?? []).map((proj) => ({
    value: proj.id,
    label: proj.name
  }))

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Slack Bridge</Heading>
        <Row gap="xs">
          {current ? <Badge tone={statusTone(current.status)}>{current.status}</Badge> : null}
          <IconButton
            icon="refresh"
            label="Refresh Slack Bridge"
            disabled={isLoading}
            onPress={() => void loadState()}
          />
        </Row>
      </Row>

      {error ? (
        <Callout tone="danger" title="Slack Bridge error" icon="error">
          {error}
        </Callout>
      ) : null}
      {notice ? (
        <Callout tone="success" title="Updated" icon="check">
          {notice}
        </Callout>
      ) : null}

      <Tabs
        label="Slack Bridge views"
        value={read(activeTab)}
        onChange={(val) => set(activeTab, val)}
      >
        <Tab value="queue" label="Queue">
          <Stack gap="sm">
            {!current ? (
              <Skeleton lines={5} />
            ) : !current.hasBotToken ? (
              <EmptyState
                icon="bot"
                title="Connect your Slack bot"
                description="Add your Slack Bot Token (and App Token for Socket Mode) in Setup. Works behind NAT with no public webhook."
              >
                <Button tone="accent" onPress={() => set(activeTab, 'setup')}>
                  Open Setup
                </Button>
              </EmptyState>
            ) : (
              <Stack gap="sm">
                <KeyValue
                  label="Bridge status"
                  items={[
                    { label: 'Workspace', value: current.teamName ?? 'Not connected yet' },
                    {
                      label: 'Mode',
                      value: current.transport === 'socket' ? 'Socket Mode' : 'Channel Polling'
                    }
                  ]}
                />
                <Row gap="xs" wrap>
                  <Button
                    tone={isLive ? 'danger' : 'accent'}
                    variant={isLive ? 'outline' : 'solid'}
                    icon={isLive ? 'stop' : 'play'}
                    disabled={isLoading}
                    onPress={() => void toggleConnection()}
                  >
                    {isLive ? 'Disconnect' : 'Connect'}
                  </Button>
                  {current.transport === 'poll' ? (
                    <Button
                      variant="outline"
                      icon="refresh"
                      disabled={isLoading}
                      onPress={() => void pollNow()}
                    >
                      Poll Now
                    </Button>
                  ) : null}
                </Row>

                {current.runs.length === 0 ? (
                  <EmptyState
                    icon="activity"
                    title="Waiting for @mentions"
                    description="Mention your bot in an allowed Slack channel with a prompt (or repo:<name> prompt) to spin up a Ceruden agent."
                  />
                ) : (
                  current.runs.map((run) => <RunCard key={run.id} run={run} />)
                )}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="setup" label="Setup">
          <Stack gap="md">
            <Select
              label="Connection mode"
              value={read(transportDraft)}
              options={TRANSPORT_OPTIONS}
              onChange={(val) => set(transportDraft, val as 'socket' | 'poll')}
            />
            <Field
              label="Slack bot token (xoxb-...)"
              description="Needs app_mentions:read, channels:history, and chat:write scopes. Stored in your OS keyring."
            >
              <Input
                label="Slack bot token"
                labelHidden
                type="password"
                placeholder={cfg?.hasBotToken ? 'Bot token saved (enter new to replace)' : 'xoxb-...'}
                value={read(botTokenDraft)}
                onChange={(val) => set(botTokenDraft, val)}
              />
            </Field>
            {read(transportDraft) === 'socket' ? (
              <Field
                label="Slack app-level token (xapp-...)"
                description="Required for real-time Socket Mode (connections:write scope). Works behind NAT with no public URL."
              >
                <Input
                  label="Slack app token"
                  labelHidden
                  type="password"
                  placeholder={
                    cfg?.hasAppToken ? 'App token saved (enter new to replace)' : 'xapp-...'
                  }
                  value={read(appTokenDraft)}
                  onChange={(val) => set(appTokenDraft, val)}
                />
              </Field>
            ) : null}
            <Field
              label="Allowed channel IDs"
              description="Comma-separated Slack channel IDs. Required for Channel Polling; optional allowlist for Socket Mode."
            >
              <Input
                label="Allowed channel IDs"
                labelHidden
                placeholder="C01234567, C07654321"
                value={read(channelIdsDraft)}
                onChange={(val) => set(channelIdsDraft, val)}
              />
            </Field>
            <Field
              label="Allowed user IDs (optional)"
              description="Restrict which teammates can trigger runs. Leave blank to allow anyone in allowed channels."
            >
              <Input
                label="Allowed user IDs"
                labelHidden
                placeholder="U01234567"
                value={read(allowedUsersDraft)}
                onChange={(val) => set(allowedUsersDraft, val)}
              />
            </Field>
            {projectOptions.length > 0 ? (
              <Select
                label="Default repository"
                value={read(projectDraft) || current?.selectedProjectId || ''}
                options={projectOptions}
                onChange={(val) => set(projectDraft, val)}
              />
            ) : null}
            <Select
              label="Coding agent"
              value={read(agentDraft)}
              options={AGENT_OPTIONS}
              onChange={(val) => set(agentDraft, val)}
            />
            <Field
              label="Share URL base (optional)"
              description="Optional URL prefix to link workspaces in Slack thread replies."
            >
              <Input
                label="Share URL base"
                labelHidden
                placeholder="https://ceruden.example.com/w/"
                value={read(shareUrlDraft)}
                onChange={(val) => set(shareUrlDraft, val)}
              />
            </Field>
            <Switch
              label="Connect automatically on startup"
              checked={read(autoConnectDraft)}
              onChange={(val) => set(autoConnectDraft, val)}
            />
            <Row gap="xs">
              <Button tone="accent" disabled={isLoading} onPress={() => void saveSetup(false)}>
                Save Settings
              </Button>
              {cfg?.hasBotToken || cfg?.hasAppToken ? (
                <Button variant="outline" disabled={isLoading} onPress={() => void saveSetup(true)}>
                  Clear Tokens
                </Button>
              ) : null}
            </Row>
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
