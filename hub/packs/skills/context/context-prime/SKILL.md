---
name: context-prime
description: Orients a fresh session in a repository by loading the last handoff, git state, the project constitution, and active-work signals before acting. Not for writing the handoff; use context-handoff.
license: LicenseRef-PanCode-1.0
allowed-tools: read grep ls find git context code_nav ask_user tasks monitor agents memory_recall
metadata:
  pancode-triggers: "prime this repository; catch me up; where were we; get up to speed; resume repository work after a break"
  pancode-model-size: "any"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/context/context-prime"
  pancode-audit: "pass"
---

# Context Prime

Rebuild the state a previous session left behind, in one bounded pass, before
any non-trivial action. A fresh agent has the code but not the intent; this
recovers the intent. It is the read side of `context-handoff`, and it is not
`/resume`, which restores a transcript.

Use it on the first substantive request of a new session, when resuming after
time away or picking up another agent's work, or on "catch me up", "where
were we", "get up to speed". Skip it for a one-line question in a repository
you already know.

```text
/skill context-prime [<focus hint>]
```

A focus hint is a candidate for the orientation's `Next` line, confirmed or
contradicted by the evidence like any other suggestion. The steps are the
plan; do not open a task board.

## Procedure

Work top to bottom and stop as soon as you can say where things stand.

1. **Constitution.** Read exactly one: the first that exists of `PANCODE.md`,
   `AGENTS.md`, `CLAUDE.md`, `README.md`. Note hard invariants and workflow
   rules, then stop; a fallback is read only when every file before it is
   absent. In PanCode, `PANCODE.md` is preloaded into the prompt, so read the
   file only for a rule the prompt does not carry.
2. **Last handoff.** Read the newest `.pancode/handoffs/handoff-*.md`, else
   `NEXT-SESSION.md` at the repository root: focus, work in progress,
   blockers, suggested skills.
3. **Live work.** In PanCode, ask the harness instead of guessing:
   - `tasks` with `action="list"` and `scope="thread"`: this session's goal.
   - `code_nav` with `mode="project"`: orientation, git and operator tasks
     (recorded status is not verification).
   - `monitor` with `mode="list"`: dispatched runs, including detached work
     nobody collected.
   - `gateway(op="call", capability="agents", args={action:"status"})`: tasks
     this session assigned or holds, with their latest receipts.
   - `gateway(op="call", capability="memory_recall", args={query:"<focus>"})`:
     lessons and notes earlier sessions kept for this repository. A recalled
     note is a lead, not a fact.

   Elsewhere, skip this step.
4. **Git state.** In PanCode, `context(scope="workspace")` carries a snapshot
   and the `git` tool (`op="status"`, `op="log"` with `limit: 10`) fills gaps;
   outside PanCode, run `git status -sb` and `git log --oneline -10`. Reconcile
   with the handoff and flag drift: work committed since it was written, work
   reverted, a work-in-progress item now finished, a "done" claim the code
   does not back.
5. **Skills.** In PanCode, list ready skills with `context(scope="skills")` and
   note the ones the handoff suggested; do not scan the filesystem for them.
   Elsewhere, note any installed skills the handoff suggested.
6. **Orient and confirm.** Write the orientation below, ending on the focus to
   confirm. With an operator present (in PanCode, `ask_user`), offer the
   handoff's focus as the first option. With none, state the focus as the
   `Next` line and stop. When the handoff, the thread goal and git disagree,
   surface the conflict instead of picking silently.

## Orientation

```markdown
## Session orientation, [YYYY-MM-DD]

- **Project**: [name], branch `[branch]`, [N] uncommitted file(s)
- **Goal**: [thread goal, or the handoff's focus, or "none recorded"]
- **Last session**: [from the handoff, or "no handoff found"]
- **State**: [1 or 2 lines: done, mid-flight, uncollected runs, held tasks]
- **Next**: [the focus to confirm]
- **Blockers and open questions**: [if any]
- **Suggested skills**: [from the handoff, or omit]
```

## Boundaries

- Bounded: summarize and point at paths; never dump a file tree or copy a
  long document into context. Read only what the steps name. A source file,
  script or doc none of them named stays unread.
- Read-only: orient, do not start editing. The user confirms the focus first.
- Degrade: no `PANCODE.md` means the next constitution file; no PanCode
  tools means plain `git`; no handoff means say so and orient from git and
  the constitution.
