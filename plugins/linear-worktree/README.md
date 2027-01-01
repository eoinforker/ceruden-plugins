# Linear Worktree

Connects directly to the Linear GraphQL API using your own `LINEAR_API_KEY`, lists assigned and ready issues in a Ceruden sidebar panel, and creates an isolated git worktree plus coding agent task in one click.

## Setup

1. In Linear, go to **Settings -> Account -> Security & Access** and create a Personal API key.
2. Install and enable **Linear Worktree** in Ceruden under **Settings -> Plugins**.
3. Open the **Linear** panel in the right sidebar, switch to **Setup**, paste your API key, and click **Save and Sync**. Your key is stored locally in your OS keyring via Ceruden's encrypted `secrets:own` store.

## Usage

- Filter between **Assigned to me**, **Ready to start**, or **All active team issues**, and optionally restrict to a single team key such as `ENG`.
- Pick the target Git repository in the dropdown and click **Start Worktree** on any issue.
- Ceruden creates a dedicated branch and worktree using Linear's suggested branch name, starts your selected coding agent with the issue title, description, and extracted acceptance criteria, and optionally transitions the issue to **In Progress**.
- Once created, the card switches to **Open Worktree** so you can jump back to it anytime.

## License

MIT. See [LICENSE](./LICENSE).
