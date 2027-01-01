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
  Link,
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
import type { LinearIssueItem, LinearWorktreeConfig, LinearWorktreeState } from './protocol'

const activeTab = atom('tab', 'issues', { persist: 'plugin' })
const state = atom<LinearWorktreeState | null>(null)
const config = atom<LinearWorktreeConfig | null>(null)
const selectedProject = atom('')
const searchQuery = atom('')
const loading = atom(false)
const busyIssueId = atom<string | null>(null)
const actionError = atom<string | null>(null)
const actionNotice = atom<string | null>(null)

const apiKeyDraft = atom('')
const teamKeyDraft = atom('')
const scopeDraft = atom<'assigned' | 'ready' | 'team'>('assigned')
const agentDraft = atom('claude')
const baseBranchDraft = atom('')
const moveDraft = atom(true)

const AGENT_OPTIONS = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'gemini', label: 'Gemini CLI' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'cursor', label: 'Cursor' }
]

const SCOPE_OPTIONS = [
  { value: 'assigned', label: 'Assigned to me' },
  { value: 'ready', label: 'Ready to start' },
  { value: 'team', label: 'All active team issues' }
]

function priorityTone(priority: number): 'danger' | 'warning' | 'accent' | 'neutral' {
  if (priority === 1) return 'danger'
  if (priority === 2) return 'warning'
  if (priority === 3) return 'accent'
  return 'neutral'
}

async function loadState(force = false): Promise<void> {
  set(loading, true)
  try {
    const next = await plugin.request(force ? 'linear.refresh' : 'linear.read', null)
    set(state, next)
    if (!read(selectedProject) && next.selectedProjectId) {
      set(selectedProject, next.selectedProjectId)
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
    const next = await plugin.request('linear.readConfig', null)
    set(config, next)
    set(teamKeyDraft, next.teamKey)
    set(scopeDraft, next.scope)
    set(agentDraft, next.agent)
    set(baseBranchDraft, next.baseBranch)
    set(moveDraft, next.moveToInProgress)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  }
}

async function launchWorktree(issueId: string): Promise<void> {
  set(busyIssueId, issueId)
  set(actionError, null)
  set(actionNotice, null)
  try {
    const projectId = read(selectedProject) || read(state)?.selectedProjectId || ''
    const result = await plugin.request('linear.startWorktree', { issueId, projectId })
    set(actionNotice, `Created worktree and launched ${result.agent} for ${result.identifier}.`)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(busyIssueId, null)
  }
}

async function saveSetup(clearApiKey = false): Promise<void> {
  set(loading, true)
  set(actionError, null)
  set(actionNotice, null)
  try {
    const next = await plugin.request('linear.saveConfig', {
      teamKey: read(teamKeyDraft),
      scope: read(scopeDraft),
      agent: read(agentDraft),
      baseBranch: read(baseBranchDraft),
      defaultProjectId: read(selectedProject),
      moveToInProgress: read(moveDraft),
      ...(clearApiKey
        ? { apiKey: '', clearApiKey: true }
        : read(apiKeyDraft).trim()
          ? { apiKey: read(apiKeyDraft).trim() }
          : {})
    })
    set(state, next)
    set(apiKeyDraft, '')
    await loadConfig()
    set(actionNotice, clearApiKey ? 'Removed saved Linear API key.' : 'Saved Linear settings.')
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(loading, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('linear.updated', (next) => {
      set(state, next)
      if (!read(selectedProject) && next.selectedProjectId) {
        set(selectedProject, next.selectedProjectId)
      }
    })
  )
  void loadState(false)
  void loadConfig()
}

function IssueCard({ issue }: { issue: LinearIssueItem }) {
  const isBusy = read(busyIssueId) === issue.id
  return (
    <Card title={`${issue.identifier} ${issue.title}`} description={issue.stateName}>
      <Stack gap="sm">
        <Row justify="between" wrap>
          <Row gap="xs" wrap>
            <Badge tone={priorityTone(issue.priority)}>{issue.priorityLabel}</Badge>
            {issue.labels.slice(0, 3).map((label) => (
              <Badge key={label} tone="neutral">
                {label}
              </Badge>
            ))}
          </Row>
          <RelativeTime at={issue.updatedAt} format="short" muted />
        </Row>

        <Text size="xs" muted>
          Branch: <Code>{issue.branchName}</Code>
        </Text>

        {issue.description || issue.acceptanceCriteria.length > 0 ? (
          <Collapsible title="Details and acceptance criteria">
            <Stack gap="xs">
              {issue.acceptanceCriteria.length > 0 ? (
                <Stack gap="none">
                  <Text size="xs" weight="semibold">
                    Acceptance criteria
                  </Text>
                  {issue.acceptanceCriteria.slice(0, 6).map((item, idx) => (
                    <Text key={`${issue.id}:ac:${idx}`} size="xs" muted>
                      - {item}
                    </Text>
                  ))}
                </Stack>
              ) : null}
              {issue.description ? (
                <Text size="xs" muted>
                  {issue.description.slice(0, 480)}
                </Text>
              ) : null}
            </Stack>
          </Collapsible>
        ) : null}

        <Row gap="xs" wrap>
          {issue.workspaceId ? (
            <Button
              size="sm"
              tone="success"
              icon="folder"
              onPress={() =>
                void plugin.request('linear.openWorkspace', { workspaceId: issue.workspaceId! })
              }
            >
              Open Worktree
            </Button>
          ) : (
            <Button
              size="sm"
              tone="accent"
              icon="branch"
              disabled={isBusy}
              onPress={() => void launchWorktree(issue.id)}
            >
              {isBusy ? 'Creating...' : 'Start Worktree'}
            </Button>
          )}
          <Link href={issue.url}>Linear</Link>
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
  const query = read(searchQuery).trim().toLowerCase()

  const filtered = (current?.issues ?? []).filter((issue) => {
    if (!query) return true
    return (
      issue.identifier.toLowerCase().includes(query) ||
      issue.title.toLowerCase().includes(query) ||
      issue.labels.some((label) => label.toLowerCase().includes(query))
    )
  })

  const projectOptions = (current?.projects ?? []).map((proj) => ({
    value: proj.id,
    label: proj.name
  }))

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Linear Worktree</Heading>
        <IconButton
          icon="refresh"
          label="Refresh Linear issues"
          disabled={isLoading}
          onPress={() => void loadState(true)}
        />
      </Row>

      {error ? (
        <Callout tone="danger" title="Linear error" icon="error">
          {error}
        </Callout>
      ) : null}
      {notice ? (
        <Callout tone="success" title="Done" icon="check">
          {notice}
        </Callout>
      ) : null}

      <Tabs
        label="Linear Worktree views"
        value={read(activeTab)}
        onChange={(val) => set(activeTab, val)}
      >
        <Tab value="issues" label="Issues">
          <Stack gap="sm">
            {!current ? (
              <Skeleton lines={5} />
            ) : !current.connected ? (
              <EmptyState
                icon="layers"
                title="Connect your Linear API key"
                description="Add a personal Linear API key in Setup to browse issues and launch isolated worktrees."
              >
                <Button tone="accent" onPress={() => set(activeTab, 'setup')}>
                  Open Setup
                </Button>
              </EmptyState>
            ) : (
              <Stack gap="sm">
                {projectOptions.length > 0 ? (
                  <Select
                    label="Target repository"
                    value={read(selectedProject) || current.selectedProjectId || ''}
                    options={projectOptions}
                    onChange={(val) => set(selectedProject, val)}
                  />
                ) : null}
                <Input
                  label="Filter issues"
                  labelHidden
                  type="search"
                  placeholder="Filter by key, title, or label"
                  value={read(searchQuery)}
                  onChange={(val) => set(searchQuery, val)}
                />
                {filtered.length === 0 ? (
                  <EmptyState
                    icon="check"
                    title="No matching issues"
                    description="Adjust your queue filter or search text, then refresh."
                  />
                ) : (
                  filtered.map((issue) => <IssueCard key={issue.id} issue={issue} />)
                )}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="setup" label="Setup">
          <Stack gap="md">
            <KeyValue
              label="Account"
              items={[
                { label: 'Status', value: current?.connected ? 'Connected' : 'Not configured' },
                { label: 'Viewer', value: current?.viewerName ?? 'None' }
              ]}
            />
            <Field
              label="Linear API key"
              description="Generate a personal API key in Linear Settings -> Account -> Security & Access. Stored in your OS keyring."
            >
              <Input
                label="Linear API key"
                labelHidden
                type="password"
                placeholder={cfg?.hasApiKey ? 'Key saved (enter new key to replace)' : 'lin_api_...'}
                value={read(apiKeyDraft)}
                onChange={(val) => set(apiKeyDraft, val)}
              />
            </Field>
            <Select
              label="Issue queue"
              value={read(scopeDraft)}
              options={SCOPE_OPTIONS}
              onChange={(val) => set(scopeDraft, val as 'assigned' | 'ready' | 'team')}
            />
            <Field label="Team key filter" description="Optional Linear team prefix such as ENG.">
              <Input
                label="Team key"
                labelHidden
                placeholder="ENG"
                value={read(teamKeyDraft)}
                onChange={(val) => set(teamKeyDraft, val)}
              />
            </Field>
            <Select
              label="Coding agent"
              value={read(agentDraft)}
              options={AGENT_OPTIONS}
              onChange={(val) => set(agentDraft, val)}
            />
            <Field
              label="Base branch"
              description="Optional base branch for new worktrees. Leave empty for the repository default."
            >
              <Input
                label="Base branch"
                labelHidden
                placeholder="main"
                value={read(baseBranchDraft)}
                onChange={(val) => set(baseBranchDraft, val)}
              />
            </Field>
            <Switch
              label="Move issue to In Progress on launch"
              checked={read(moveDraft)}
              onChange={(val) => set(moveDraft, val)}
            />
            <Row gap="xs">
              <Button tone="accent" disabled={isLoading} onPress={() => void saveSetup(false)}>
                Save and Sync
              </Button>
              {cfg?.hasApiKey ? (
                <Button variant="outline" disabled={isLoading} onPress={() => void saveSetup(true)}>
                  Clear Key
                </Button>
              ) : null}
            </Row>
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
