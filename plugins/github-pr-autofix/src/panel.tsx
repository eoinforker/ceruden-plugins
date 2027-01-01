import {
  Badge,
  Button,
  Callout,
  Card,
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
  on,
  plugin,
  read,
  set,
  type PanelContext
} from 'ceruden'
import type { PrAutofixConfig, PrAutofixState, PullRequestSummary } from './protocol'

const activeTab = atom('tab', 'prs', { persist: 'plugin' })
const state = atom<PrAutofixState | null>(null)
const config = atom<PrAutofixConfig | null>(null)
const loading = atom(false)
const busyPr = atom<number | null>(null)
const actionError = atom<string | null>(null)
const actionNotice = atom<string | null>(null)

const repoDraft = atom('')
const tokenDraft = atom('')
const agentDraft = atom('claude')
const autoFixDraft = atom(false)
const commentsDraft = atom(true)

const AGENT_OPTIONS = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'gemini', label: 'Gemini CLI' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'cursor', label: 'Cursor' }
]

async function loadState(force = false): Promise<void> {
  set(loading, true)
  try {
    const next = await plugin.request(force ? 'prs.refresh' : 'prs.read', null)
    set(state, next)
    set(actionError, null)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(loading, false)
  }
}

async function loadConfig(): Promise<void> {
  try {
    const next = await plugin.request('prs.readConfig', null)
    set(config, next)
    set(repoDraft, next.repo)
    set(agentDraft, next.agent)
    set(autoFixDraft, next.autoFixFailures)
    set(commentsDraft, next.includeReviewComments)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  }
}

async function triggerFix(prNumber: number, mode: 'checks' | 'comments' | 'all'): Promise<void> {
  set(busyPr, prNumber)
  set(actionError, null)
  set(actionNotice, null)
  try {
    const run = await plugin.request('prs.fix', { prNumber, mode })
    set(actionNotice, `Started ${run.agent} on PR #${run.prNumber} (${run.branch}).`)
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(busyPr, null)
  }
}

async function saveSetup(clearToken = false): Promise<void> {
  set(loading, true)
  set(actionError, null)
  set(actionNotice, null)
  try {
    const next = await plugin.request('prs.saveConfig', {
      repo: read(repoDraft),
      agent: read(agentDraft),
      autoFixFailures: read(autoFixDraft),
      includeReviewComments: read(commentsDraft),
      ...(clearToken
        ? { token: '', clearToken: true }
        : read(tokenDraft).trim()
          ? { token: read(tokenDraft).trim() }
          : {})
    })
    set(state, next)
    set(tokenDraft, '')
    await loadConfig()
    set(actionNotice, clearToken ? 'Removed saved GitHub token.' : 'Saved PR Autofix settings.')
  } catch (error) {
    set(actionError, error instanceof Error ? error.message : String(error))
  } finally {
    set(loading, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('prs.updated', (next) => set(state, next)),
    on('workspace.changed', () => {
      void loadState(false)
    })
  )
  void loadState(false)
  void loadConfig()
}

function PrCard({ pr }: { pr: PullRequestSummary }) {
  const isBusy = read(busyPr) === pr.number
  const badgeTone =
    pr.status === 'failing' ? 'danger' : pr.status === 'comments' ? 'warning' : 'success'
  const badgeLabel =
    pr.failingChecks.length > 0
      ? `${pr.failingChecks.length} failed`
      : pr.reviewComments.length > 0
        ? `${pr.reviewComments.length} comments`
        : 'Passing'

  return (
    <Card title={`#${pr.number} ${pr.title}`} description={`${pr.branch} by @${pr.author}`}>
      <Stack gap="sm">
        <Row justify="between" wrap>
          <Row gap="xs" wrap>
            <Badge tone={badgeTone}>{badgeLabel}</Badge>
            {pr.pendingCount > 0 ? <Badge tone="neutral">{pr.pendingCount} pending</Badge> : null}
          </Row>
          <RelativeTime at={pr.updatedAt} format="short" muted />
        </Row>

        {pr.failingChecks.length > 0 ? (
          <Stack gap="xs">
            {pr.failingChecks.slice(0, 4).map((check) => (
              <Row key={check.id} justify="between">
                <Text size="xs" tone="danger" truncate>
                  {check.name}
                </Text>
                <Badge tone="danger">{check.conclusion}</Badge>
              </Row>
            ))}
          </Stack>
        ) : null}

        {pr.reviewComments.length > 0 ? (
          <Collapsible
            title={`Review comments (${pr.reviewComments.length})`}
            defaultOpen={pr.failingChecks.length === 0}
          >
            <Stack gap="xs">
              {pr.reviewComments.slice(0, 3).map((comment) => (
                <Stack key={comment.id} gap="none">
                  <Text size="xs" weight="medium">
                    @{comment.author}
                    {comment.path ? ` in ${comment.path}` : ''}
                  </Text>
                  <Text size="xs" muted>
                    {comment.body}
                  </Text>
                </Stack>
              ))}
            </Stack>
          </Collapsible>
        ) : null}

        <Row gap="xs" wrap>
          {pr.failingChecks.length > 0 ? (
            <Button
              size="sm"
              tone="accent"
              icon="zap"
              disabled={isBusy}
              onPress={() => void triggerFix(pr.number, 'checks')}
            >
              {isBusy ? 'Starting...' : 'Fix CI'}
            </Button>
          ) : null}
          {pr.reviewComments.length > 0 ? (
            <Button
              size="sm"
              variant={pr.failingChecks.length > 0 ? 'outline' : 'solid'}
              tone="accent"
              icon="agent"
              disabled={isBusy}
              onPress={() => void triggerFix(pr.number, 'comments')}
            >
              {isBusy ? 'Starting...' : 'Address Comments'}
            </Button>
          ) : null}
          {pr.failingChecks.length === 0 && pr.reviewComments.length === 0 ? (
            <Button
              size="sm"
              variant="outline"
              icon="agent"
              disabled={isBusy}
              onPress={() => void triggerFix(pr.number, 'all')}
            >
              Open with Agent
            </Button>
          ) : null}
          <Link href={pr.url}>Open PR</Link>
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

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>PR Autofix</Heading>
        <IconButton
          icon="refresh"
          label="Refresh pull requests"
          disabled={isLoading}
          onPress={() => void loadState(true)}
        />
      </Row>

      {error ? (
        <Callout tone="danger" title="GitHub sync error" icon="error">
          {error}
        </Callout>
      ) : null}
      {notice ? (
        <Callout tone="success" title="Updated" icon="check">
          {notice}
        </Callout>
      ) : null}

      <Tabs label="PR Autofix views" value={read(activeTab)} onChange={(val) => set(activeTab, val)}>
        <Tab value="prs" label="Pull Requests">
          <Stack gap="sm">
            {!current ? (
              <Skeleton lines={5} />
            ) : !current.repo ? (
              <EmptyState
                icon="branch"
                title="No GitHub repository detected"
                description="Open a workspace with a GitHub origin remote, or set owner/repo in Setup."
              >
                <Button onPress={() => set(activeTab, 'setup')}>Open Setup</Button>
              </EmptyState>
            ) : current.pullRequests.length === 0 ? (
              <EmptyState
                icon="check"
                title={`No open pull requests in ${current.repo}`}
                description="Open pull requests with failing checks or review comments will appear here."
              />
            ) : (
              <Stack gap="sm">
                <Row justify="between">
                  <Text size="xs" muted>
                    {current.repo}
                  </Text>
                  <Badge tone="neutral">
                    {current.authMode === 'gh' ? 'gh CLI' : 'GitHub token'}
                  </Badge>
                </Row>
                {current.pullRequests.map((pr) => (
                  <PrCard key={String(pr.number)} pr={pr} />
                ))}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="runs" label="Runs">
          <Stack gap="sm">
            {!current || current.recentRuns.length === 0 ? (
              <EmptyState
                icon="activity"
                title="No autofix runs yet"
                description="Trigger Fix CI or Address Comments on any pull request to track runs here."
              />
            ) : (
              current.recentRuns.map((run) => (
                <Card
                  key={run.id}
                  title={`PR #${run.prNumber} (${run.branch})`}
                  description={run.title}
                >
                  <Row justify="between" wrap>
                    <Row gap="xs">
                      <Badge tone="accent">{run.agent}</Badge>
                      <Badge tone="neutral">{run.mode}</Badge>
                    </Row>
                    <Row gap="xs">
                      <RelativeTime at={run.startedAt} format="short" muted />
                      <Button
                        size="sm"
                        variant="ghost"
                        onPress={() =>
                          void plugin.request('prs.openWorkspace', {
                            workspaceId: run.workspaceId
                          })
                        }
                      >
                        Open
                      </Button>
                    </Row>
                  </Row>
                </Card>
              ))
            )}
          </Stack>
        </Tab>

        <Tab value="setup" label="Setup">
          <Stack gap="md">
            <KeyValue
              label="Connection"
              items={[
                { label: 'Detected repo', value: current?.repo ?? 'Not set' },
                {
                  label: 'Authentication',
                  value: cfg?.hasToken
                    ? `Personal token (${cfg.authMode})`
                    : 'Local gh CLI (default)'
                }
              ]}
            />
            <Field
              label="Repository override"
              description="Leave blank to auto-detect from the active workspace origin remote."
            >
              <Input
                label="Repository override"
                labelHidden
                placeholder="owner/repo"
                value={read(repoDraft)}
                onChange={(val) => set(repoDraft, val)}
              />
            </Field>
            <Field
              label="GitHub token (optional)"
              description="Stored in your OS keyring. Leave empty to use local gh CLI authentication."
            >
              <Input
                label="GitHub token"
                labelHidden
                type="password"
                placeholder={cfg?.hasToken ? 'Token saved (enter new value to replace)' : 'ghp_...'}
                value={read(tokenDraft)}
                onChange={(val) => set(tokenDraft, val)}
              />
            </Field>
            <Select
              label="Coding agent"
              value={read(agentDraft)}
              options={AGENT_OPTIONS}
              onChange={(val) => set(agentDraft, val)}
            />
            <Switch
              label="Auto-fix new CI failures"
              checked={read(autoFixDraft)}
              onChange={(val) => set(autoFixDraft, val)}
            />
            <Switch
              label="Include review comments"
              checked={read(commentsDraft)}
              onChange={(val) => set(commentsDraft, val)}
            />
            <Row gap="xs">
              <Button tone="accent" disabled={isLoading} onPress={() => void saveSetup(false)}>
                Save Settings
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
