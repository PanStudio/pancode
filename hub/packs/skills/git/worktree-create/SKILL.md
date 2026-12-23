---
name: worktree-create
description: Stands up one or more git worktrees for parallel work, each on its own branch with gitignored config copied in, dependencies installed, and a verified health check. Not for merging finished worktrees; use team-lead. Not for closeout; use branch-closeout.
license: LicenseRef-PanCode-1.0
compatibility: git >=2.30.0, POSIX-compatible shell
allowed-tools: read grep find ls git bash write tasks ask_user verify
metadata:
  pancode-triggers: "create a git worktree; set up worktrees for these branches; spin up parallel branches; prepare parallel worktrees"
  pancode-model-size: "any"
  pancode-agents: "main git-master"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/git/worktree-create"
  pancode-audit: "pass"
---

# Worktree Create

Stand up isolated git worktrees, each on its own branch, ready for work:
gitignored configuration copied in, dependencies installed and a health check
passed. Everything is detected from the repository; nothing about the stack is
assumed. Detection details are in references/worktree-setup.md.

In PanCode, a dispatched worker gets its own worktree without this skill:
`dispatch` with `worktree: true` creates it, and the host merges it back
(`apply: "merge"`) or keeps the branch for review (`apply: "preserve"`). Use
this skill for worktrees a person or a separate session works in.

```text
/skill worktree-create [--base <ref>] [--root <path>] [--setup auto|none] <branch...>
```

- Branches are required; ask for them, never invent names. Each must pass
  `git check-ref-format --branch <branch>`.
- `--base` defaults to the detected default branch, or `HEAD` when the user
  wants to carry current commits; it must resolve with `git rev-parse --verify`.
- `--root` defaults to `worktrees/` at the repository root and must stay
  inside the repository (no `..`).
- `--setup auto` (default) copies config, installs dependencies and runs the
  health check; `none` only checks out.

Reject unknown options. Run git commands one at a time, without `$(...)`.

## 1. Validate and ignore the root

1. Validate every branch and the base.
2. Make sure the root is gitignored; if not, add it to `.gitignore` and tell
   the user.
3. Map each branch to a safe directory under the root (`feat/auth` becomes
   `<root>/feat-auth`), never escaping it.

## 2. Detect the setup once

With `--setup auto` (references/worktree-setup.md):

- **Install command** from manifests and lock files, after checking the
  repository handbook (`PANCODE.md`, `PANCODE-DEV.md`, `CLAUDE.md`) for
  shared-`node_modules` or linked-worktree rules. When a repository shares
  `node_modules` from the main checkout (such as pnpm workspaces where
  `pnpm install` in a linked worktree repoints shared links and breaks other
  lanes on removal), plan to symlink the shared `node_modules` directories
  instead of running install, and pass the repo's skip-verify flag (such as
  `--config.verify-deps-before-run=false`).
- **Gitignored config** (`.env*`, local config), each confirmed with
  `git check-ignore`; never copy a tracked file. A `.worktreeinclude` file, if
  present, is the list. For gitignored PanCode config (such as
  `.pancode/settings.local.yaml`), PanCode pins project trust by exact content
  hash per workspace: copy only byte-identical config from an already-trusted
  main checkout, or leave `.pancode/` config out if an unattended or peer
  session would otherwise pause on a trust prompt.
- **Health check**: in PanCode, the declared checks `verify({})` lists; else
  the CI workflow, Makefile targets or manifest scripts.
- **Ports**: `base_port + index` when the check starts a server.

## 3. Stand up each worktree in order

1. `git worktree add <path> -b <branch> <base>`.
2. With `--setup auto`: copy the confirmed config (omitting `.pancode/` config
   if it would pause an unattended or peer session on a trust prompt), symlink
   shared `node_modules` or run the install inside the worktree (passing any
   repo skip-verify flag), run any build or codegen, run the health check, and
   stop every server it started.
3. Record path, branch, install result, health PASS or FAIL with its error,
   and port.

A failure in one worktree does not stop the others; report it.

## 4. Report

A table of branch, path, install, health and port. Then: work in the ready
worktrees; integrate with `team-lead`; clean up with `branch-closeout`.
Remove a worktree only with `git worktree remove`, never `rm -rf`. In a
canonical-main-only repository, maintainer branches stay local.

## Red flags

- An assumed package manager or test runner.
- Running install in a linked worktree when the repository handbook requires shared `node_modules` symlinks.
- A file copied without `git check-ignore`, or a tracked file duplicated.
- A branch name that escapes the root.
- A worktree reported ready with a failed health check.
- `rm -rf` on a registered worktree.
