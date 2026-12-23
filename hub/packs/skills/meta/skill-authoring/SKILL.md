---
name: skill-authoring
description: "Writes, reviews or prunes a SKILL.md, or captures a workflow that just ran in this session as a new skill, judging whether its description, body and length earn their cost and keeping it portable across agents. Not for building a PanCode extension; use extension-authoring."
license: LicenseRef-PanCode-1.0
allowed-tools: read grep find ls context write edit bash ask_user
metadata:
  pancode-triggers: "write a SKILL.md; create a new skill; improve this skill; why isn't this skill firing; prune a skill body; make this workflow a skill; package what we just did"
  pancode-model-size: "large"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/meta/skill-authoring"
  pancode-audit: "pass"
---

# Skill Authoring

A skill exists to wrangle predictability out of a stochastic system: the same
process every run, not the same output. Every rule below is a lever on that
one virtue. A disputed line is settled by running the skill on a real task,
not by debate.

## Pick the job

- **Write** a skill for a need nobody has packaged: the sections below.
- **Capture** a workflow that just ran in this session: read
  references/capture.md first. It reconstructs the steps from the session
  record, interviews, checks overlap and gates on approval before any file is
  written.
- **Review or prune** an existing skill: the Pruning pass and the Done when
  line at the end.

## Format and location

A skill is a folder holding a `SKILL.md`, with optional `references/`,
`scripts/` and `assets/` one level deep. Draft in `draft-skills/<name>/`;
PanCode refuses model writes into active skill roots and installed package
stores, and installing is the operator's call through the hub. Curated
sources in this repository live under `hub/packs/skills/<category>/<name>/`,
and the portable package envelope is in `hub/_authoring/templates/skill/`.
Validate a draft with `pancode hub validate <dir>`.

Frontmatter carries the Agent Skills fields (`name`, `description`,
`license`, `compatibility`, `allowed-tools` as one space-separated string,
`metadata`), plus top-level `disable-model-invocation: true` as PanCode's
single deliberate extension (honored by Claude Code and Copilot CLI too);
PanCode's other keys live under `metadata` as `pancode-*` strings, and the
version lives only in `plugin.json`. Before writing or changing frontmatter,
read references/frontmatter.md for every key and its rule.

## Write for every agent

A hub skill loads unchanged in PanCode, Claude Code, Codex and Copilot CLI.

- Steps any agent can follow come first. A step only PanCode can run says so,
  "In PanCode, ...", and leaves a sensible path for the others: `code_nav`
  falls back to search, `ask_user` to a plain question, `dispatch` to doing
  the work in sequence.
- Name only tools and flags that exist. Check them against the host (in
  PanCode, `gateway(op="find")` and the tool list), never from memory.
- Every interactive step carries its no-operator rule in one line: state the
  question, recommend an answer, mark it `assumed`, continue.

## Invocation: choose which load you pay

A model-invoked skill's description sits in the agent's context every turn:
that is context load, paid forever. A hidden skill costs nothing in context
but the user must remember it exists: cognitive load. Keep a description only
when the agent must reach the skill on its own or another skill requires it;
if it only ever fires by hand, set top-level `disable-model-invocation: true`.

## Description and triggers

Every word competes with every other skill's for the agent's attention.

- The description says what the skill does, when to reach for it, and one
  "Not for X; use <other-skill>" clause per real boundary. It is what the
  agent reads in `context(scope="skills")` on every skill-shaped turn, so no
  trigger list and no identity the body already states.
- Triggers (`metadata.pancode-triggers`, separated by `; `) are the phrases a
  user actually types, one per distinct branch. Synonyms restating one branch
  ("API key", "credential", "token") are duplication; keep the strongest.

## Body: steps and reference

Two content types, mixing freely. Steps are ordered actions; reference is
material consulted on demand. Rank by how immediately the agent needs each
piece: steps first, in-file reference second, sibling-file reference behind a
pointer last.

- End every step on a checkable, exhaustive completion criterion: "every
  modified file accounted for", never "understanding reached". A vague bound
  invites the agent to declare done early.
- Keep one concept's definition, rules and caveats under one heading.
- Push material only some runs need into `references/<topic>.md`. The
  pointer's wording decides whether the agent follows it: state the condition
  ("when the tests use the mock provider, read references/<topic>.md"), not
  just the link.
- Prefer one pretrained word over a restated sentence: "fast, deterministic,
  low-overhead" collapses to "tight". A weak word ("be thorough") changes
  nothing; delete it or strengthen it ("relentless").
- One voice: plain imperative sentences, no filler, no dash interjections.

## Pruning

Before finishing any skill, pass the body line by line:

- Relevance: does the line still bear on what the skill does? Stale layers
  accumulate because adding feels safe and removing feels risky; remove.
- Duplication: each meaning lives in exactly one place. A repeated meaning
  also inflates its apparent importance.
- No-op: would the agent do this by default? Then the line buys nothing;
  delete the whole sentence, not words within it.
- Sprawl: past 120 body lines, move reference into sibling files or split the
  skill; a split description must earn its permanent context load.
  `pancode hub validate` warns, and the catalog pin refuses a hub skill over
  it.

Done when: the description says what, when and not-for; the triggers carry
the phrases; every step has a checkable completion criterion; PanCode-only
steps are marked and degrade; and no line fails the relevance, duplication
or no-op pass.
