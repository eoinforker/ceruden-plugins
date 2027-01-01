# GitHub PR Autofix

Watches open pull requests on your active repository for failing CI checks and new review comments, then launches a Ceruden coding agent to inspect the failure logs, patch the branch, and run tests.

## Setup

1. Install and enable **GitHub PR Autofix** in Ceruden under **Settings -> Plugins**.
2. Open any Git workspace whose `origin` remote points to GitHub, or set an explicit `owner/repo` override in the **Setup** tab.
3. Choose how to authenticate:
   - **Local `gh` CLI (zero config):** If you have already run `gh auth login`, the plugin reads open PRs and failed run logs directly through `gh`.
   - **Personal Access Token:** Paste a GitHub token with `repo` and `actions:read` scopes into the **Setup** tab. It is stored in your OS keyring via Ceruden's `secrets:own` store.

## Usage

- Open the **PR Autofix** panel in the right sidebar to see open pull requests grouped with their failing checks and review comments.
- Click **Fix CI** or **Address Comments** to launch your chosen agent in the matching branch workspace (or automatically create a dedicated git worktree if none exists yet).
- Enable **Auto-fix new CI failures** to automatically kick off one agent run per failing commit SHA without looping on the same commit.
- Track all launched runs in the **Runs** tab and jump back to any workspace in one click.

## License

MIT. See [LICENSE](./LICENSE).
