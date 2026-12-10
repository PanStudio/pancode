# Capture a workflow that just ran

Turn a workflow that actually ran into a reusable skill. The session record is
the source, not anyone's memory of it. With no prior workflow, skip this file
and write the skill directly.

The request text, if any, names the workflow to distill; without it, distill
the workflow that just ran. The phases are the plan; do not open a task board.

## 1. Reconstruct from evidence

Before asking anything, list the steps that visibly executed in this session,
in order: tools called, commands run, files touched, dispatches made, skills
activated, each cited to the record. A step the user describes that did not
visibly run is tagged `assumption` and becomes an interview question. When
the reconstruction and the user's memory disagree, the reconstruction wins
and the disagreement is worth a question. Done when every step is cited or
tagged.

## 2. Interview

One question per turn, recommended answer first when options are natural,
stop signals ("stop", "enough", "later", cancel) honored at once. In PanCode,
use `ask_user` with `mode: "single_question"` and `max_rounds` 8 (at most
12). Roots before leaves:

1. Confirm the reconstruction and resolve each `assumption`.
2. Inputs and outputs: what varies between runs, what is fixed.
3. Recurrence: how often has this happened? A workflow that ran once is
   usually not worth a skill; ask early and offer to stop.
4. Per step, rigidity: must match exactly, or any reasonable approach.
5. Per step, failure: ask the user, try an alternative, or fail loudly.
6. Scope cuts: what the skill refuses to do.
7. Name, lowercase with hyphens.

No operator: answer each question yourself from the record, mark it
`assumed`, and continue.

## 3. Overlap

List installed skills (in PanCode, `context(scope="skills")` with no name).
Judge per step, not per workflow: a step an installed skill covers is
referenced by name in the new body, never reimplemented, and recorded as a
dependency in the frontmatter (references/frontmatter.md).

## 4. Design gate

Present the design and wait for approval:

```markdown
## Skill design: <name>
Description: <what, when, not-for>
Steps: <step, rigidity, on failure> one per line
References: <skill name and why>, or none
Scope: project, or user when the workflow crosses repositories
Validation scenario: <prompt, expected observable behavior>
```

"Looks fine, but change X" means revise and present again. No operator:
approve it once it is consistent with the interview, mark it `assumed`, and
continue; a draft skill file is reversible.

## 5. Create

Write `draft-skills/<name>/SKILL.md` following the main skill's rules.
Placeholders replace every session-specific path, name and value: distill the
pattern, not the incident. If the session dispatched the same worker pattern
repeatedly, offer a recipe sketch in the reply; do not write recipe files.

## 6. Validate

In PanCode, run `pancode hub validate draft-skills/<name>`. Without a shell,
read the file back, check the frontmatter by eye and say the validation pass
is still owed. Record one red-green scenario, the prompt and the observable
behavior that separates a run with the skill from one without, in the skill's
example section. Never commit or push the draft; the user does.

## Example

The user fetched a CSV export, normalized its columns with a small script and
checked row counts against the source, three sessions running. Reconstruct:
fetch (ran), `normalize.py` written and run (ran), a `wc -l` comparison (ran),
"I always spot-check five rows" (tagged `assumption`). Interview: the
spot-check is real, recurrence is weekly, normalization must match exactly,
a row-count mismatch fails loudly, name `csv-ingest`. Overlap: no installed
fetch or CSV skill. Gate approved after a tighter description. Create with
placeholders for the export URL and column map. Scenario: "ingest this
month's export" shows fetch, normalize, count check and spot-check in order.

## Red flags

- A skill file written before the gate is approved, or, with no operator,
  before the design is marked `assumed`.
- Stopping at the gate with a presented but unwritten design when no operator
  is present.
- A reconstructed step nothing in the session shows.
- Reimplementing an installed skill's job instead of referencing it.
- Session-specific paths or values surviving into the skill.
- Several questions in one turn, or a stop signal ignored.
- Distilling a one-off without asking about recurrence.
