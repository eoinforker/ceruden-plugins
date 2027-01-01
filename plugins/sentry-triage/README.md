# Sentry Triage

Connects directly to the Sentry REST API (Sentry.io or self-hosted) using your own `SENTRY_AUTH_TOKEN`, displays unresolved issues with event counts and stack trace previews in Ceruden, and launches a reproduction and root-cause fix agent in an isolated git worktree in one click.

## Setup

1. Create a Sentry Auth Token with `project:read` and `event:read` scopes (in Sentry under **Settings -> Auth Tokens** or Organization Auth Tokens).
2. Install and enable **Sentry Triage** in Ceruden under **Settings -> Plugins**.
3. Open the **Sentry Triage** panel in the right sidebar, switch to **Setup**, and enter your auth token, organization slug, and project slug (plus a custom URL if you run self-hosted Sentry). Your token is stored in your OS keyring via `secrets:own`.

## Usage

- Browse unresolved issues sorted by frequency, showing severity, event count, affected user count, and last-seen time.
- Expand **Stack trace preview** and click **Load full stack trace** to fetch the latest event's in-app frames directly from Sentry.
- Click **Reproduce & Fix** to create an isolated worktree and start your selected coding agent with the exception summary, tags, and stack frames so it can write a failing reproduction test and fix the root cause.

## License

MIT. See [LICENSE](./LICENSE).
