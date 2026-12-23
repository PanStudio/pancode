---
name: backlog
description: Turns a finished PRD or architecture doc into a ticket backlog of small stories with verifiable acceptance criteria, confirmed, then created as GitHub issues or in another configured tracker. Not for local sprint slicing into a SPRINT.md; use sprint-plan.
license: LicenseRef-PanCode-1.0
allowed-tools: read grep ls git bash tasks ask_user
metadata:
  pancode-triggers: "create the stories; turn this PRD into issues; build the backlog; decompose this plan into tickets; create GitHub issues from this architecture"
  pancode-model-size: "any"
  pancode-agents: "main"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/planning/backlog"
  pancode-audit: "pass"
---

# Backlog

Turn a finished planning doc into small, engineer-ready tickets on a real
tracker. Decomposition is tracker-agnostic; creation branches on the target.
When vetting a ticket list or final report, read references/red-flags.md.

```text
/skill backlog <path to the finished PRD or planning doc>
```

- The doc is required: named inline or clearly the file just discussed, never
  one invented from memory. With none, say so at Step 1 and stop.
- Target platform and an optional milestone or epic are inferred, not asked
  for by default.

With no operator (a headless run; in PanCode, no `ask_user`), read
references/headless.md before Step 1: Step 3's gate stops the run, because
an unanswered confirmation is never a yes. The steps are the plan; do not
track them on the `tasks` board. Keep each shell call one plain command, with
no `$(...)`, backticks or redirection into `/tmp`; they need approvals a
headless run cannot give.

## Step 1. Inputs

Required: the path to the PRD or planning doc. Target
platform: GitHub issues via `gh` when a git remote exists and the `gh`
binary is present. Check both with plain `bash` calls (`git remote -v` and
`command -v gh`, one command per call) and trust the result; empty output from
`git remote -v` is a definitive "no remote", not an inconclusive check that
needs a second or third method (`git config`, reading `.git/config` directly;
the latter is a hard-blocked path regardless of this skill). Fall back to local tracking
automatically (see Step 4) when there is no remote, `gh` is unavailable, or
the user asked for local tracking, and say which was detected and why. A
platform the user names with no integration available is genuinely
ambiguous → ask, never guess, and never silently substitute a different
platform than the one requested (references/headless.md has the headless case).
Optional: a milestone or epic to attach tickets to.

## Step 2. Decompose

Read the doc in full. Each implementation phase becomes a ticket group;
each user story becomes one or more tickets. Per ticket, draft:

- **Title**: imperative and specific ("Add token refresh endpoint", never
  "Auth").
- **Description**: what and why, linked back to the source doc's phase.
- **Acceptance criteria**: a checklist a reviewer can verify: observable
  behavior, not "works correctly".
- **Phase label**: `phase-N` from the source doc.

Sizing rules: a ticket is at most about a day of work; a ticket that needs
more than one screen to describe is two tickets. A phase too vague to
decompose is a gap in the source doc; stop and flag it rather than
inventing tickets. Flag it by name (which phase, what is missing) in the
Step 3 list and again in the Step 5 report; do not paper over it with a
plausible-sounding ticket the source doc never actually specified.

## Step 3. Confirm before creating

Print the full proposed list, grouped by phase (title *and* acceptance
criteria per ticket, not titles alone, plus any flagged gaps from Step 2)
and the target platform, and get explicit confirmation. Ticket creation is
outward-facing and not one-click reversible; in PanCode, ask with `ask_user`
and `exposure: "outward"`, which holds the action for the operator. Nothing is
created before the yes. When that confirmation cannot be obtained, stop here and
do not proceed to Step 4.

## Step 4. Create

Runs only after Step 3's explicit yes.

GitHub: when that is the target, read references/gh-commands.md for the calls.
Acceptance criteria go in the body as a markdown checklist. Capture every
created issue number and URL. A failed create is reported per ticket, not
papered over.

Local fallback: when the workspace has no GitHub remote, `gh` is unavailable,
or the user asks for local tracking, in PanCode create each confirmed ticket
with the `tasks` tool (`action="plan"` or `action="add"`, one entry per ticket
in `tasks` carrying its title and acceptance criteria) and capture the task
ids; elsewhere return the confirmed checklist in chat. Say which target was
used and why.

Every report in this skill, created or stopped before confirmation, is a
chat message, never a file. A user who wants the backlog as a document wants
`prd` or `sprint-plan`.

## Step 5. Report

Confirmed-and-created run: a table of title → phase → issue number/URL,
plus the source doc path and any failures. Done when every proposed ticket
is either created with its URL captured or listed as failed with the
error.

Stopped-before-confirmation run: read references/headless.md for what the final
message has to carry.
