---
name: prd
description: "Takes an idea to a product requirements document through a phase-gated interview: the problem, its evidence and a falsifiable hypothesis first (intent depth, with zero engineering decisions), then features, stack, data model and milestone prompt files a coding agent can run cold (build depth). Not for engineering decisions; use architecture. Not for slicing a milestone into a sprint; use sprint-plan."
license: LicenseRef-PanCode-1.0
allowed-tools: read grep ls find git context code_nav write edit ask_user
metadata:
  pancode-triggers: "write a PRD; spec this product out; why are we building this; define a falsifiable product hypothesis; structure this product brain dump; create milestone prompts"
  pancode-model-size: "large"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/planning/prd"
  pancode-audit: "pass"
---

# PRD

Take an idea to a product document a team can challenge before building and
judge after shipping. The problem comes first, stated as a falsifiable bet;
the build plan comes only if the operator wants to build now. Each phase locks
a small decision the next one builds on, and no phase reopens unless the user
says so.

```text
/skill prd <idea, problem or brain dump; paths to evidence to read first>
```

## Choose the depth

- **Intent**: phases 0 to 5. The problem, its evidence, the users, a
  falsifiable hypothesis and the thinnest test of it, with zero engineering
  decisions. Pick it for a greenfield idea, a "why are we building this", or
  when the stack is not this team's call yet.
- **Build**: all phases. Intent plus features, stack, data model and
  dependency-ordered milestone prompts a coding agent can run cold.

Ask which depth when the request does not say; default to build when the
repository already has code this product extends.

## Interview mechanics

- Read before asking. Named evidence (interviews, tickets, analytics,
  competitor notes) and repository facts (manifests, lock files, existing
  entities) are discovered and confirmed, never asked cold. An entity that
  already exists is reused and marked as such.
- One gate per phase: post the question with your recommendation as the first
  option (in PanCode, one `ask_user` round), then stop and wait. Thin answers
  get reflected back and dug into. Never answer your own question.
- When the user says "just write it", ask only the two or three
  highest-leverage questions and mark everything else `TBD: needs validation`.
- No operator (a headless run; in PanCode, no `ask_user`): run each phase as a
  monologue (the question, your grounded recommendation, why), adopt it, mark
  it `assumed`, and continue through every phase of the chosen depth.
- Never invent a requirement or evidence. Unknowns ship as
  `TBD: needs validation`. The phases are the plan; do not open a task board.

## Phases

0. **Evidence.** Read what the request names; if nothing, ask whether any
   exists.
1. **Brain dump.** Capture the idea raw. Blank invocation: "What do you want
   to build? A few sentences."
2. **Problem.** Who has it (a role, not "users"), the observable pain, how
   they cope today, why now, and the switch test: does this beat their cope
   enough that they leave it? No switch case means no product yet; say so.
3. **Users.** One-sentence vision, primary user (role, context, trigger), the
   job to be done ("When [situation], I want [motivation], so I can
   [outcome]"), explicit non-users, constraints.
4. **Hypothesis.** Co-write the bet. No hypothesis ships without its WRONG
   line, a real counter-signal, not the RIGHT line negated:

   ```text
   We believe [change] will cause [users] to [do Y], resulting in [outcome].
   RIGHT if [leading signal] within [timeframe].
   WRONG if [counter-signal, or a guardrail moves].
   ```

5. **MVP and doors.** The thinnest end-to-end line that proves the hypothesis
   right or wrong, not "the product, smaller". Mark each major call a two-way
   door (reversible, just build) or a one-way door (flag for a spike in
   `architecture`). Intent depth writes the document here.
6. **Features and cuts.** 4 to 8 in-scope features from the dump, and real v1
   cuts. An empty or generic cut list ("no mobile app") is not a cut list.
7. **Stack and foundation.** Detect from the repository and confirm; list
   what foundation already exists.
8. **Integrations and credentials.** External services and the keys each
   needs; which exist and which the user must provision.
9. **Data model.** Entities, fields and relationships in plain language,
   reusing existing ones.
10. **Per-feature scope.** Granular in and out for each feature.
11. **Milestones.** Dependency-ordered, one line of scope each.

## Write

- `PRD.md` at the repository root; a user-supplied path wins, and a second
  product in the same repository gets `docs/<kebab-slug>.prd.md` instead of
  overwriting the first. Sections are in references/prd-sections.md.
- Build depth also writes `milestones/N-<slug>/prompt.md` per milestone: a
  self-contained prompt with context, scope, constraints from the PRD and
  done-when criteria. A reader must not need the PRD open to act on it.

## Done when

The file exists and passes: an evidence-grounded problem, a hypothesis with
separate RIGHT and WRONG lines, outcome-shaped metrics, explicit non-goals,
and every unknown marked. Intent depth has no stack, library or framework
name anywhere. Build depth has milestone prompts that stand alone. The summary
leads with the thesis and hypothesis, counts evidenced and assumed claims,
and offers the next step: `architecture` for the open engineering calls, or
`sprint-plan` on a milestone prompt. Before that summary, check the document
against references/red-flags.md.
