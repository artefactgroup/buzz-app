# Instructions for agents

[CONTRIBUTING.md](CONTRIBUTING.md) has setup, commands and the source layout.
These rules add what agents need on top of it.

## How to work

- Every PR must leave a functioning main, we can release at any time. So make
  PRs the smallest complete change that solves the task.
- Run focused tests for what you changed. The git hooks own formatting, lint,
  type checks and related tests, and CI runs everything. Run a full suite
  locally only when asked or to reproduce a CI failure.
- To reproduce or record UI behavior, use the headless browser fixture in
  `tests/browser/` with video on. Don't launch native desktop builds unless the
  human asks.

## Worktrees

Create every worktree from a freshly fetched main, then bootstrap it before
doing anything else:

```sh
git fetch origin main
git worktree add <path> -b <branch> origin/main
<path>/scripts/bootstrap-worktree.sh <absolute path of the checkout you came from>
```

Never use `git stash`; worktrees share one stash list.

## Product rules

- **Plugins first.** A new public feature that fits the plugin API starts as a
  plugin in [buzz-plugins](https://github.com/block/buzz-plugins). Bundling a
  plugin here needs a core maintainer's agreement each time. When changing a
  shipped plugin's default, follow [plugin defaults](docs/plugin-defaults.md).
  [Plugin API design](docs/plugin-api-design.md) says what belongs in core.
- **Plugin API.** When a plugin needs something the API can't do, add the
  smallest generic host capability in its own PR, and keep the feature in the
  plugin. Name and document it by what the host does (a row control, a message
  action, a slot), never by one plugin's concept, unless the host already has
  it. The plugin owns wording, policy and when things show. Make a slot that
  several plugins could want a keyed list, ship a capability marker and a guide
  entry, and name a second plausible consumer in the PR. Reviewers treat a
  plugin-specific host API as a blocking finding.
- **Help guide.** When a change makes a significant product change, update
  [the help guide](docs/buzz-help.md). Agents answer product questions from it,
  so keep it short.
- **Beta → Stable.** A change shipped to Beta must let the current Stable build
  open, read, and safely use the same persisted app data. For each affected
  store and migration, verify that Beta can use data written by Stable and that
  Stable can use data written by Beta. Include ordinary writes and, where
  relevant, offline use and restart. Keep schemas and writes compatible, or
  wait for Stable to ship the required reader or migration before Beta writes
  the new format.
- **UI.** Read the [design guide](src/shared/design-system/DESIGN.md) before
  any UI change. Use shared components, tokens and Tabler icons from
  `src/shared/design-system/icons`; don't restyle shared controls locally.
  For panels opened from conversations, see
  [Inline panel sheets](src/shared/design-system/DESIGN.md#inline-panel-sheets).
- **Hosts.** Product logic lives once in `src/features/`. The desktop and
  browser hosts own only I/O and secrets.
- **Relay load.** Every client reconnects at once after a relay restart, so
  design relay paths for the whole fleet.
- **Agent tools.** The tools in `src/buzz-mcp/` are the reference interface for
  every Buzz agent, local and remote, so change them deliberately. Prefer many
  small tools with real schemas to one tool with an action argument, and put
  guidance that spans tools in the server instructions, not tool descriptions.
- **Information flow.** Before planning a change to who can add an agent to a
  channel, an agent's channel role, DMs that include an agent, what an agent
  publishes, channel visibility or admission rules, or tools that let an agent
  act with its owner's authority, read block/buzz's [`VISION_INFORMATION_FLOW.md`](https://github.com/block/buzz/blob/main/VISION_INFORMATION_FLOW.md) and follow it.

## Tests

Tests cost time on every push, in CI and in every agent's context. Keep a test
only if it would pass after a clean rewrite with the same behavior, and its
failure would mean a real break: a broken contract (wire formats, saved data
and migrations, permissions, data loss) or something a user would see.

Don't write these, and delete them when you find them:

- How the UI looks: colors, sizes, spacing, classes, computed styles. Test what
  the user can do and see.
- Which internal functions ran, with what arguments, or in what order. Check
  calls only at real boundaries (relay, network, OS, storage).
- Source text, imports, structure or exact copy.
- Tests that mostly check their own mocks.
- Near-identical cases, or a behavior already tested elsewhere. Keep the
  cheapest one.
- Edge cases no user has hit.
- Private helpers that the public behavior already covers.

When you fix a bug, extend an existing test before adding one. When behavior
changes, delete the old behavior's tests; don't bend them to fit.

How to write them:

- Use the cheapest layer that can see the failure. Default to a Vitest test
  next to the code, with React Testing Library for components. Don't mock React
  hooks. Use a browser journey only for what needs a real browser.
- Never hide a flake with retries, longer timeouts or looser assertions. Find
  whether the product, the fixture or the test is wrong, and fix that.

## Open-source boundary

This repository is public. Never commit values that only make sense inside Block: the employee-only bb-block community and its hosts (`block.builderlab.xyz`, `buzz.block.builderlab.xyz`, `*.communities.block.xyz`), private GitHub organizations or repositories, organization-specific SSH users, internal hosts, cloud accounts, IAM roles or buckets, internal ticket keys, `go/` links, internal Slack channels, or real employees' names and personal setups. Public Builderlab (`app.builderlab.xyz`, `*.communities.builderlab.xyz`) is supported and fine.

Distributor-specific values belong in the relevant release configuration: build-time settings for clients and deployment configuration for the relay. If a setting is missing, add a generic one; never hardcode a Block-only value or special-case a host or organization.

The rule covers functionality, not only identifiers. Every feature here must be generic: useful to any operator or distributor, with no knowledge of one company's internal services, workflows or identity setup. Functionality that only serves Block lives in Block's private repositories (release builds, deployment configuration, private plugins) and reaches this code only through generic settings or documented extension points that never name, detect or special-case a specific organization, plugin or service. Review judges a change's purpose and approach, not just its strings.

Tests, fixtures, docs, and examples use example values (`example.org`, `example-org`, fictional names).

The same goes for issues, PR text, commit messages and reviews: no quotes, links or attributions from internal discussions. The one exception is a Buzz agent's commit attribution: its address names the relay it runs on, bb-block hosts included (see [Commits and PRs](#commits-and-prs)).

This covers a commit's changes and message text, not its identity metadata: the author and committer fields and the `Co-authored-by` and `Signed-off-by` trailers may carry an internal address, such as an agent's `<pubkey>@<relay host>`. See [Commits and PRs](#commits-and-prs).

Reviewers treat a violation as a blocking finding.

## Where Buzz lives

This repository (`block/buzz-app`) holds the Buzz desktop and web app. Buzz's open-source code is split across these repositories:

| Repo | Holds |
|------|-------|
| [block/buzz](https://github.com/block/buzz) | Relay and the web pages it serves (invite links, repositories, admin), NIP specifications, shared Rust crates and the `buzz` CLI |
| [block/buzz-app](https://github.com/block/buzz-app) | Desktop and web app |
| [block/buzz-mobile](https://github.com/block/buzz-mobile) | iOS and Android app |
| [block/buzz-plugins](https://github.com/block/buzz-plugins) | Directory of publicly installable Buzz plugins |

Protocol changes (event kinds, NIPs) start in block/buzz; the apps follow its specs. Every NIP spec lives in block/buzz `docs/nips/`, and its formal models in `docs/formal/nip-<name>/`; never in block/buzz-app or block/buzz-mobile. File issues in the repo that holds the code.

## Commits and PRs

Sign off every commit with `git commit --signoff`. An agent committing as its
human adds a `Co-authored-by` trailer for itself, and an agent committing as
itself credits its human. A Buzz agent's trailer uses its Buzz identity:
`Co-authored-by: <agent name> <<pubkey hex>@<relay host>>`. Other agents use
their tool's usual co-author line.

## Inspect a live agent session

To debug an agent conversation, open its live viewer for the human and leave it
running:

```sh
bin/node scripts/session-debug.mjs '<Buzz thread ID or link>'
```
