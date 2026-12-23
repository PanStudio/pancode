---
name: architecture
description: "Decides the engineering approach for an intent in an interactive session: investigates, proposes two or three genuinely different approaches with trade-offs, recommends, lets the user decide, and writes the decision doc. Not a task-by-task plan; use sprint-plan. Not a multi-perspective debate; use design-council. Not product requirements; use prd. Not a typed implementation handoff; use tech-spec."
license: LicenseRef-PanCode-1.0
allowed-tools: read grep find ls git context code_nav web_fetch write ask_user decide
metadata:
  pancode-triggers: "how should we build this; pick the stack; architecture for this feature; decide the engineering approach; compare architecture options"
  pancode-model-size: "large"
  pancode-agents: "main"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/planning/architecture"
  pancode-audit: "pass"
---

# Architecture

The intent says what and why; this session decides how: approach, stack,
data shape, boundaries, and what to de-risk first. The deliverable is a
high-level decision doc. The moment you start listing file edits or task
steps, you have gone too deep; pull back up to the decisions.

This is interactive. Run the loop out loud with the user, via `ask_user`:

```
investigate → 2-3 options with trade-offs → recommend + reasoning →
ask → wait for their call → go deeper
```

Never converge silently. Optimize for the user's goals, familiarity (a
stack they know beats a "better" one they don't), leanness (decide only
what is needed to move), and reversibility (spend deliberation on the
expensive calls only).

```text
/skill architecture <the intent: a PRD path, a brief, or a few sentences>
```

A PRD, brief or reference doc named in the request is Step 0's grounding to
read first. A blank invocation goes straight to Step 0's question.

With no operator (a headless run; in PanCode, no `ask_user`), still
investigate and run the loop out loud: at each gate state the options, your
recommendation and why, adopt it, mark it `assumed`, and carry on through Step
3. Never invent a fact or codebase detail to back an assumption; real
uncertainty becomes an open question or a spike. The steps are the plan; do
not open a task board. Explore with `read`, `grep`, `find`, `ls`, `git` and
`code_nav`, not the shell.

## Step 0. Ground

Read the intent (PRD path, brief, or the user's words). Read any reference
docs passed alongside; if none were passed, ask whether any exist, since the
context needed is usually already written down. To see what exists in the
repository before reading it, use `find` or `ls`.

## Step 1. Greenfield or brownfield

Infer from the input and workspace; genuinely unclear → ask. It changes the
exploration:

- **Greenfield**: explore the solution space: approaches, current best
  practice (web_fetch when it materially helps), first principles.
- **Brownfield**: read the relevant existing surfaces first: where this
  plugs in, what it reuses, what it must not break. High-level read, not a
  file audit.

## Step 2. Explore, decision by decision

For each area, surface options, recommend with reasoning, ask, and record the
decision (in PanCode, record your own trade-off calls with `decide`, or pass
`operator_words` verbatim when relaying a choice the user stated in chat, so
later commits and receipts can cite it).
Skip what does not apply and say that you skipped it:

- **Approaches**: 2-3 genuinely different directions with trade-offs.
- **Stack & libraries**: what and why (fit, maturity, familiarity), with
  alternatives named.
- **Data model**: main entities, relationships, storage; shape level, not
  columns and migrations.
- **Boundaries & contracts**: auth posture, secrets, external services,
  the API/integration boundaries crossed. Flag, never gloss.
- **Missing pieces**: what has to exist that does not yet.
- **Spikes**: any uncertain or one-way-door call gets a spike, not a guess.
  When writing one, read references/spike-format.md.
  Reversible cheap calls: just decide and move on.

## Step 3. Write the decision doc

Only after the calls are made. There are exactly three valid locations, in
order of default preference. Pick one, never a fourth:

1. `docs/architecture-<slug>.md`: the default, no exceptions needed.
2. An `## Architecture` section folded into the named PRD, only when the
   user said they prefer one document.
3. A tracker page, only when the user names one and an integration exists.

No other filename or location is ever correct. `final_report.md`,
`REPORT.md`, `summary.md`, and anything similar are hard misses, not
stylistic variants. If none of the three above fit, use option 1. When
writing the doc, read references/decision-doc-outline.md for its shape.

## Done when

The doc exists at a confirmed location, every section is either filled or
explicitly marked skipped, every one-way-door call has a spike or a user
decision, and the user has been offered the next moves without a forced
pipeline: slice into tickets (`backlog`), slice into a local
sprint (`sprint-plan`), spike a flagged risk now, or keep refining here.

## Red flags

Before calling the doc done, read references/red-flags.md.
