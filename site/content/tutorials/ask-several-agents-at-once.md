Use `/poll` for independent votes from two to five agents. Use `/council` when you want members to discuss the task and a judge to combine their answers. Neither mode edits files.

::: needs
- PanCode connected to at least one model. Every participant can run on the same one.
- For `/council`, a roster in your settings (shown below).
- An interactive session: at the default autonomy level, a poll or a council waits for your approval.
:::

## Ask a quick question with /poll

`/poll` takes the number of participants, then the question. `--options` limits each vote to one of the listed answers, and `--rationale` asks for a short reason with each vote:

```text
/poll --options node:test|vitest|jest --rationale --models anthropic-max/claude-haiku-5-5,openai-codex/gpt-6-luna 3 Which test runner should a small dependency-free ES module package like this one use?
```

Without `--models`, every participant runs on your chat model. `--models` takes a comma-separated list of `connection` or `connection/model` routes and seats participants on them in turn, so here p1 and p3 ran on Claude Haiku 5.5 and p2 on GPT-6 Luna. Each participant answers alone: no one sees another's answer.

## Approve the plan

A poll is a small fleet, so at the default autonomy level PanCode shows the plan before anything starts. It names each participant, its agent and its model:

```text
Plan ────────────────────────────── Alt+V shows every field
p1    scout on anthropic-max · claude-haiku-5-5
p2    scout on openai-codex · gpt-6-luna
p3    scout on anthropic-max · claude-haiku-5-5
cost  counts against this session's $5.00 limit
```

The card also states each run's bounds: the cost per model call at its output bound, or that the route is unpriced.

Enter allows it, and Esc denies it without starting anyone. At `yolo` the plan runs without this stop. Participants run as the `scout` agent, and every member of a poll or council gets only read-only tools: `read`, `grep`, `find`, `ls`, `git`, `code_nav` and `context`.

## Read the vote

Each participant appears with its elapsed time and the start of its answer. When all participants have voted, PanCode prints a summary line naming the tally outcome (`majority`, `plurality`, or `tie`) followed by one bar row per chosen option showing its vote count and share.

`majority` means an answer has more than half the votes, `plurality` means it leads without a majority, and `tie` means the top two are level. The terminal image in Guide details shows a separate poll using one model for all three seats.

In this run, every seat picked `node:test` across both models and cited the same reason: it ships with Node and adds no dependency. `/views` opens each full answer. A participant whose vote names none of the options is asked again, with the options quoted.

## Declare a council roster

A council needs a roster. Without one, `/council` stops and says where to add it:

```text
/council needs a roster. Declare one under fleet.rosters in settings.yaml, for example fleet.rosters.default with two to five members, each with a label and a connection, then run /council <task> or name another roster with --roster <name>.
```

Each member has a label and a connection, and can name a model and an agent. This roster seats one plain reader and one `tester`:

```yaml title=settings.yaml
fleet:
  rosters:
    default:
      members:
        - { label: reader, connection: anthropic-max, model: claude-haiku-5-5 }
        - { label: tester, connection: openai-codex, model: gpt-6-luna, agent: tester }
```

The roster is read on the next command, without a restart. `--roster <name>` picks another roster. A member whose connection runs on an SSH fleet host, or on an agent runtime that cannot enforce read-only tools, such as an ACP peer, is refused before you approve anything.

## Ask the council, with a judge

```text
/council --synthesis judge Is add() in index.js covered by a test, and what is the smallest test that would cover it?
```

The plan card listed `reader` as `scout` on Claude Haiku 5.5, `tester` as `tester` on GPT-6 Luna, and a synthesis run as `oracle` on the fleet's default route, here GPT-6 Luna. The `tester` member kept its own way of working, but the council's read-only tools still applied, so it answered without writing a test. It answered:

```text
Yes. `index.test.js` directly tests `add(2, 2) === 4`, which covers the function’s basic behavior. The smallest test is that existing assertion; no additional test is needed for basic coverage.
```

The `reader` member finished without answering the question. Its whole answer was one pending finding: `read index.js and index.test.js to determine coverage of add()`. The judge read both answers and wrote one, with the verdict `covered`:

```text
Yes. `index.test.js` tests `add(2, 2) === 4`. The smallest test is a single assertion that calls `add` with two inputs and checks the expected result; the existing test already does this.
```

A council does not hide a weak member. `/views` shows each member's answer beside the synthesis, so you can see that this verdict rests on one member's reading.

`--synthesis vote` tallies the members' votes instead, and `none`, the default, returns each answer as it is. `--rounds 2` or `3` shows each member the others' previous answers before it answers again. `--deadline 90s` stops a member that runs too long, and the council returns the rest marked partial.

A member whose connection is down is reported as not run while the others deliberate, and a council with fewer than two live members is refused.

## Smart routing, workspace sharing and live checks

When a worker route lists multiple targets, PanCode orders them after measured history by live endpoint load, fresh credential-matched quota warnings or denials, and known cost headroom, using deterministic cross-process reservations. Plan cards and `pancode routes --why` report any `Live` promotion.

Across a trusted workspace, sessions and workers share findings, claims, releases, reviews, messages, previews, and submissions through workspace ledgers. Coord-only entries, claim ownership, blinded competition slots, and one-hop task control or urgent interrupts stay isolated.

When you dispatch parallel `architect` workers instead of a read-only poll, PanCode resolves distinct plan paths strictly under `.pancode/artifacts/` from `intent.expected_outputs` or `intent.write_roots`, preventing false writer conflicts while preserving overlap checks.

For direct child sessions running long shell commands, explicit urgent mail from the direct creator or operator rail aborts foreground `bash` or `run_script` with partial output (`abortCause: "urgent-mail"`) without cancelling the turn.

Metadata-only `active-tool.json` snapshots let `agents` `list` and `status` show elapsed time, bytes, silence age, and a check-progress cue after 120 seconds of silence.

::: result What you have
A spread of independent answers to one question, and for a council either a tally or one written answer with every member's answer behind it. Each member's run has its own sealed run record, and no file in the project changed.
:::

The answers stay out of your main conversation. `/fleet share <runId>` brings one member's answer into it; shared from the synthesis run, it brings the synthesis with every member's labelled answer.

::: limits
- Members on one model are not fully independent. They share its habits, so a unanimous vote from one model is weaker evidence than a split across several. Use `--models` or a mixed roster to spread the question.
- Every member is a model run and counts against your spending limit.
- Members run on this machine only. A council never writes files or makes a worktree.
:::

::: next
- [Workers and fleets](/docs/guide/fleet-dispatch.html)
- [Commands and shortcuts](/docs/guide/commands-and-modes.html)
- [Coordinate the coding agents you already use](/tutorials/coordinate-your-coding-agents.html)
- [How scheduling works](/research/scheduling.html)
:::
