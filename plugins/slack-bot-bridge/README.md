# Slack Bot Bridge

Connects your Slack workspace directly to Ceruden using Socket Mode or local channel polling so it works behind corporate NAT and firewalls without exposing any public webhook endpoint. Teammates mention the bot to queue isolated Ceruden agent runs, and the plugin replies in the Slack thread with live status updates and the git diff summary.

## Setup

1. Create a Slack app at api.slack.com/apps for your workspace.
2. Add Bot Token Scopes under **OAuth & Permissions**: `app_mentions:read`, `channels:history`, `groups:history`, and `chat:write`. Install the app to your workspace and copy the Bot Token (`xoxb-...`).
3. For real-time **Socket Mode** (recommended): enable **Socket Mode**, generate an App-Level Token (`xapp-...`) with `connections:write`, and subscribe to the `app_mention` bot event under **Event Subscriptions**.
4. Install and enable **Slack Bot Bridge** in Ceruden under **Settings -> Plugins**, open the **Slack Bridge** panel, enter your token(s) in **Setup** (stored locally in your OS keyring via `secrets:own`), and click **Connect**.

## Usage

- Invite the bot to one or more channels and optionally list their channel IDs and allowed user IDs in **Setup**.
- Mention the bot in Slack:
  - `@ceruden-bot fix the flaky checkout test` (uses your default repository)
  - `@ceruden-bot repo:api add rate limiting to /v1/login` (targets a specific open Ceruden project)
- The plugin spins up an isolated git worktree and coding agent, replies in the thread when started, notifies if the agent waits for input, and posts the `git diff --stat` summary (plus an optional workspace share link) when finished.

## License

MIT. See [LICENSE](./LICENSE).
