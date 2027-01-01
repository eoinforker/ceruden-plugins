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
  Tab,
  Tabs,
  Text,
  atom,
  plugin,
  read,
  set,
  type PanelContext
} from 'ceruden'
import type { SentryIssueSummary, SentryTriageConfig, SentryTriageState } from './protocol'

const activeTab = atom('tab', 'issues', { persist: 'plugin' })
const state = atom<SentryTriageState | null>(null)
const config = atom<SentryTriageConfig | null>(null)
const selectedProject = atom('')
const loading = atom(false)
const busyIssueId = atom<string | null>(null)
const loadingTraceId = atom<string | null>(null)
const actionError = atom<string | null>(null)
const actionNotice = atom<string | null>(null)

const baseUrlDraft = atom('https://sentry.io')
const orgDraft = atom('')
const projectDraft = atom('')
const queryDraft = atom('is:unresolved')
const agentDraft = atom('claude')
const tokenDraft = atom('')

const AGENT_OPTIONS = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'gemini', label: 'Gemini CLI' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'cursor', label: 'Cursor' }
]

function levelTone(level: string): 'danger' | 'warning' | 'neutral' {
  if (level === 'fatal' || level === 'error') return 'danger'
  if (level === 'warning') return 'warning'
  return 'neutral'
}

async function loadState(force = false): Promise<void> {
  set(loading, true)
  try {
    const next = await plugin.request(force ? 'sentry.refresh' : 'sentry.read', null)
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
    const next = await plugin.request('sentry.readConfig', null)
    set(config, next)
    set(baseUrlDraft, next.baseUrl)
    set(orgDraft, next.organization)
    set(projectDraft, next.project)
    set(queryDraft, next.query)
    set(agentDraft, next.agent)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  }
}

async function fetchFullTrace(issueId: string): Promise<void> {
  set(loadingTraceId, issueId)
  set(actionError, null)
  try {
    await plugin.request('sentry.loadTrace', { issueId })
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(loadingTraceId, null)
  }
}

async function triggerTriage(issueId: string): Promise<void> {
  set(busyIssueId, issueId)
  set(actionError, null)
  set(actionNotice, null)
  try {
    const projectId = read(selectedProject) || read(state)?.selectedProjectId || ''
    const result = await plugin.request('sentry.triage', { issueId, projectId })
    set(actionNotice, `Started ${result.agent} triage worktree for ${result.shortId}.`)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(busyIssueId, null)
  }
}

async function saveSetup(clearToken = false): Promise<void> {
  set(loading, true)
  set(actionError, null)
  set(actionNotice, null)
  try {
    const next = await plugin.request('sentry.saveConfig', {
      baseUrl: read(baseUrlDraft),
      organization: read(orgDraft),
      project: read(projectDraft),
      query: read(queryDraft),
      agent: read(agentDraft),
      defaultProjectId: read(selectedProject),
      ...(clearToken
        ? { token: '', clearToken: true }
        : read(tokenDraft).trim()
          ? { token: read(tokenDraft).trim() }
          : {})
    })
    set(state, next)
    set(tokenDraft, '')
    await loadConfig()
    set(actionNotice, clearToken ? 'Removed saved Sentry token.' : 'Saved Sentry settings.')
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(loading, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('sentry.updated', (next) => {
      set(state, next)
      if (!read(selectedProject) && next.selectedProjectId) {
        set(selectedProject, next.selectedProjectId)
      }
    })
  )
  void loadState(false)
  void loadConfig()
}

function SentryIssueCard({ issue }: { issue: SentryIssueSummary }) {
  const isBusy = read(busyIssueId) === issue.id
  const isLoadingTrace = read(loadingTraceId) === issue.id
  return (
    <Card title={`${issue.shortId} ${issue.title}`} description={issue.culprit || 'No culprit'}>
      <Stack gap="sm">
        <Row justify="between" wrap>
          <Row gap="xs" wrap>
            <Badge tone={levelTone(issue.level)}>{issue.level}</Badge>
            <Badge tone="neutral">{issue.count} events</Badge>
            <Badge tone="neutral">{issue.userCount} users</Badge>
          </Row>
          <RelativeTime at={issue.lastSeen} format="short" muted />
        </Row>

        <Collapsible title="Stack trace preview">
          <Stack gap="xs">
            {issue.stackPreview ? (
              <Code block>{issue.stackPreview}</Code>
            ) : (
              <Text size="xs" muted>
                No preview loaded yet.
              </Text>
            )}
            {!issue.hasFullTrace ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={isLoadingTrace}
                onPress={() => void fetchFullTrace(issue.id)}
              >
                {isLoadingTrace ? 'Loading frames...' : 'Load full stack trace'}
              </Button>
            ) : null}
          </Stack>
        </Collapsible>

        <Row gap="xs" wrap>
          {issue.workspaceId ? (
            <Button
              size="sm"
              tone="success"
              icon="folder"
              onPress={() =>
                void plugin.request('sentry.openWorkspace', { workspaceId: issue.workspaceId! })
              }
            >
              Open Worktree
            </Button>
          ) : (
            <Button
              size="sm"
              tone="accent"
              icon="bug"
              disabled={isBusy}
              onPress={() => void triggerTriage(issue.id)}
            >
              {isBusy ? 'Starting...' : 'Reproduce & Fix'}
            </Button>
          )}
          <Link href={issue.permalink}>Sentry</Link>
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

  const projectOptions = (current?.projects ?? []).map((proj) => ({
    value: proj.id,
    label: proj.name
  }))

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Sentry Triage</Heading>
        <IconButton
          icon="refresh"
          label="Refresh Sentry issues"
          disabled={isLoading}
          onPress={() => void loadState(true)}
        />
      </Row>

      {error ? (
        <Callout tone="danger" title="Sentry error" icon="error">
          {error}
        </Callout>
      ) : null}
      {notice ? (
        <Callout tone="success" title="Done" icon="check">
          {notice}
        </Callout>
      ) : null}

      <Tabs
        label="Sentry Triage views"
        value={read(activeTab)}
        onChange={(val) => set(activeTab, val)}
      >
        <Tab value="issues" label="Issues">
          <Stack gap="sm">
            {!current ? (
              <Skeleton lines={5} />
            ) : !current.configured ? (
              <EmptyState
                icon="bug"
                title="Connect your Sentry project"
                description="Add your Sentry auth token, organization slug, and project slug in Setup."
              >
                <Button tone="accent" onPress={() => set(activeTab, 'setup')}>
                  Open Setup
                </Button>
              </EmptyState>
            ) : (
              <Stack gap="sm">
                <Row justify="between">
                  <Text size="xs" muted>
                    {current.organization}/{current.project}
                  </Text>
                  <Badge tone="neutral">{current.issues.length} shown</Badge>
                </Row>
                {projectOptions.length > 0 ? (
                  <Select
                    label="Target repository"
                    value={read(selectedProject) || current.selectedProjectId || ''}
                    options={projectOptions}
                    onChange={(val) => set(selectedProject, val)}
                  />
                ) : null}
                {current.issues.length === 0 ? (
                  <EmptyState
                    icon="check"
                    title="No unresolved issues"
                    description="Everything matching your query is clear right now."
                  />
                ) : (
                  current.issues.map((issue) => <SentryIssueCard key={issue.id} issue={issue} />)
                )}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="setup" label="Setup">
          <Stack gap="md">
            <KeyValue
              label="Connection"
              items={[
                { label: 'Status', value: current?.configured ? 'Configured' : 'Needs setup' },
                {
                  label: 'Target',
                  value:
                    current?.organization && current?.project
                      ? `${current.organization}/${current.project}`
                      : 'Not set'
                }
              ]}
            />
            <Field
              label="Sentry auth token"
              description="Create a token with event:read and project:read scopes. Stored in your OS keyring."
            >
              <Input
                label="Sentry auth token"
                labelHidden
                type="password"
                placeholder={cfg?.hasToken ? 'Token saved (enter new token to replace)' : 'sntrys_...'}
                value={read(tokenDraft)}
                onChange={(val) => set(tokenDraft, val)}
              />
            </Field>
            <Field label="Organization slug" description="Your Sentry organization slug.">
              <Input
                label="Organization slug"
                labelHidden
                placeholder="my-org"
                value={read(orgDraft)}
                onChange={(val) => set(orgDraft, val)}
              />
            </Field>
            <Field label="Project slug" description="Your Sentry project slug.">
              <Input
                label="Project slug"
                labelHidden
                placeholder="web-api"
                value={read(projectDraft)}
                onChange={(val) => set(projectDraft, val)}
              />
            </Field>
            <Field label="Sentry URL" description="Use https://sentry.io or your self-hosted URL.">
              <Input
                label="Sentry URL"
                labelHidden
                placeholder="https://sentry.io"
                value={read(baseUrlDraft)}
                onChange={(val) => set(baseUrlDraft, val)}
              />
            </Field>
            <Field label="Issue query" description="Sentry search syntax for filtering issues.">
              <Input
                label="Issue query"
                labelHidden
                placeholder="is:unresolved"
                value={read(queryDraft)}
                onChange={(val) => set(queryDraft, val)}
              />
            </Field>
            <Select
              label="Coding agent"
              value={read(agentDraft)}
              options={AGENT_OPTIONS}
              onChange={(val) => set(agentDraft, val)}
            />
            <Row gap="xs">
              <Button tone="accent" disabled={isLoading} onPress={() => void saveSetup(false)}>
                Save and Sync
              </Button>
              {cfg?.hasToken ? (
                <Button variant="outline" disabled={isLoading} onPress={() => void saveSetup(true)}>
                  Clear Token
                </Button>
              ) : null}
            </Row>
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
