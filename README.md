# dsh-pr-panel

A pull request panel for DSH Web. It shows the GitHub pull requests bound to a
Session, with their status, checks, review threads, and diffs, and lets you
review and merge from the same panel.

This is a compatibility bundle, not a fork of the whole upstream feature. It
mounts the upstream `@deepseek-ai/dsh-experimental-client-ui-forge` panel and
Session bindings, and supplies two pieces:

- a GitHub provider that uses the GitHub HTTP API and a token instead of the
  host `gh` CLI. The provider layer is a copy of the upstream
  `@deepseek-ai/dsh-experimental-forge-github` release, with its `gh` process
  boundary replaced. The optional close/reopen/convert-to-draft state changes
  are not wired up, so the panel omits them. `src/github/` carries that copy
  and its provenance.
- an execution-boundary wrapper that runs the panel's per-Session Git work
  under that Session's Agent, so it reaches the sandbox in a remote deployment.

It deliberately does **not** mount the worktree feature. No worktree rows are
active, so the panel hides the worktree controls and nothing creates an extra
checkout.

The upstream forge packages are peer dependencies supplied by the running DSH
installation, so the profile never installs its own copy of a host package.
Only the stateless helpers and third-party libraries are regular dependencies.

## Requirements

- DSH `0.3.0-rc.5` or `0.4.0-alpha.1` (built against `0.3.0-rc.5`; the same bundle runs on both)
- The Web profile
- A GitHub token with repository read access, and `repo` scope for review and
  merge actions

## Install

Install straight from this Git repository:

```sh
# Latest main:
dsh plugin --profile web add github:zhming0/dsh-pr-panel
# Or a pinned release:
dsh plugin --profile web add 'github:zhming0/dsh-pr-panel#v0.4.1'
```

The command installs the package and appends its bundle to the profile. The
Web Plugins page also accepts the same Git spec when it installs an external
bundle. The built `lib/` directory is committed, so a Git install does not need
to run a build script.

Then set the token in the control-plane environment:

```sh
export GITHUB_TOKEN=...
```

The provider resolves the token on every request, in this order:

1. explicit `token` config;
2. an optional `forgeCredentials` host service;
3. DSH's `credentials` service for `tokenEnv`;
4. the process environment.

On dsh-yawn, the control-plane bundle provides `forgeCredentials` backed by the
same credential broker as sandbox Git. So the existing **Settings → Secrets**
`GITHUB_TOKEN`, workspace-scoped overrides, and **Settings → Git credentials**
rows work without a second copy in the environment. Other distributions simply
omit the service and fall through to the remaining sources.

For an older dsh-yawn build without the service, or a distribution that does not
provide one, set `GITHUB_TOKEN` in the control-plane environment. On Kubernetes
that is `controlPlane.extraEnv` with a `secretKeyRef`:

```yaml
controlPlane:
  extraEnv:
    - name: GITHUB_TOKEN
      valueFrom:
        secretKeyRef:
          name: dsh-yawn-github
          key: token
```


To use a GitHub Enterprise host, add the host to the row config:

```yaml
- id: forge-github
  name: '@zhming0/dsh-pr-panel/github'
  config:
    hosts: [github.com, ghe.example.com]
```

## What you get

- A Change requests section in the Session panel, the Code review page's
  Review requested, Created by me, and Involving me lists, and Session-row
  status icons.
- Change request cards with state, checks, review decision, unresolved threads,
  mergeability, auto-merge, and changed lines.
- A diff view with a file tree, search, folded context, one- and two-column
  layouts, line selection, review comments, pending reviews, and
  approve/request-changes.
- Ready for review, merge with the repository's allowed methods, open in
  browser, copy link, and remove/undo.
- Automatic binding from `gh pr create`, `gh pr view/edit/checkout`, and
  `git push` output in the Session, plus explicit tracking from the panel.
- Local changes from the upstream panel (Branch/Committed/Unstaged/Staged).
  Those reads use the Session's sandbox through the wrapper.

The worktree option, worktree creation card, and worktree restoration are not
available in this bundle.

## Configuration

`forge-github`:

| Field | Default | Meaning |
| --- | --- | --- |
| `token` | unset | Token value. Prefer `tokenEnv`. |
| `tokenEnv` | `GITHUB_TOKEN` | Credential or environment name resolved per request. |
| `hosts` | `[github.com]` | GitHub hosts this provider serves. |
| `timeoutMs` | `30000` | Deadline for one HTTP request. |
| `maxOutputBytes` | `8388608` | Maximum response body and combined check, commit, or review payload. |
| `maxReviewThreads` | `1000` | Most review threads counted in one status read and read in one review read. |
| `snapshotBatchSize` | `8` | Most pull requests one status query reads. |
| `briefBatchSize` | `25` | Most pull requests one brief query reads. |
| `maxCommits` | `250` | Most commits one commit listing returns. |
| `maxViewedFiles` | `3000` | Most files whose viewed marks one read lists. |
| `maxViewerItems` | `50` | Most pull requests one viewer list read returns, at most GitHub's search page size of 100. |

## How it works

The upstream panel receives a `Session` and calls `ctx.fs` / `ctx.subprocess`
for Git inspection and local diffs. In a remote-sandbox deployment those
services find their sandbox through the ambient Agent initiator, which a UI
request or background poll does not have. `pr-panel-initiator` wraps the panel
methods with `agents.withInitiator(agent, ...)`, so the existing upstream code
runs against the right sandbox. The bundle itself stays upstream and can be
updated independently.

The GitHub provider implements the `gh` command surface the upstream provider
expects (`auth status`, `api`, `pr diff`, `pr ready`) on top of `fetch`,
including GraphQL variables, mutation bodies on stdin, and compare reads. That
kept the upstream GraphQL queries, status mapping, review threads, viewed
marks, and review writer unchanged. See `src/github-runner.ts`.

Since DSH 0.2.2-rc.3, `forge-session` binds change requests from the commands a
forge provider registers instead of recognizing `gh` itself. This bundle
replaces the upstream GitHub provider, so its row registers the upstream `gh`
command rule (`src/github/commands.ts`) through `ctx.forgeSession`. Without
that rule, `gh pr create`, `gh pr view/edit/checkout`, and `gh api` would no
longer bind pull requests; `git push` discovery and explicit tracking are
unaffected.

The provider also serves the review page's lists of the signed-in user's pull
requests in the state, order, and author the page asks for, the description and
activity reads, and automatic merge; those reads go through the same HTTP
runner. It runs no external command-line tool, so the `tool-missing` failure
code and readiness state added in 0.3 do not apply: a missing token or an
unreachable host stays `unavailable`.

One local behavior stays on top of the copy: `mapHeadResponse` binds a
discovered pull request to the repository name GitHub reports, so a rename or
transfer does not show the same request twice.

## Development

```sh
pnpm install
pnpm check
pnpm test
pnpm build
```

The `lib/` directory is committed because DSH installs bundles from Git without
a build step. Rebuild and commit it when changing `src/`.

## Limitations

- Do not enable the official **Change requests & worktrees** bundle at the same
  time. Both bundles use the same forge row ids; this one is meant to replace
  that composition.
- GitHub only. GitHub Enterprise hosts must be listed in `hosts`; GitLab and
  other code hosts are not supported.
- The panel still includes the upstream local-changes card. It inspects the
  Session's checkout through the wrapper, which can wake a hibernated sandbox.
- The worktree feature is intentionally absent. The upstream worktree rows are
  not mounted, and the panel hides their controls.
- PR creation is not a direct API call: the panel's "Create change request"
  action sends the Agent a message, and the Agent runs `gh` in the sandbox.
- Review and merge need a token with the corresponding repository permissions.
- Native dsh-yawn credentials are reached through the optional
  `forgeCredentials` service in the control-plane bundle. The plugin itself
  still has no dsh-yawn dependency; a host without the service falls back to
  DSH credentials or the process environment.

## License

MIT. The GitHub provider, GraphQL documents, commit/compare/review helpers,
URL parsing, and review writer under `src/github/` are derived from
`deepseek-ai/deepseek-harness` (`packages/experimental/forge-github`, MIT).
See [NOTICE](NOTICE).
