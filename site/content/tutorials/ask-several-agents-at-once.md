Use `/poll` to ask two to five agents for a vote without showing them each other’s answers. Use `/council` when you want members to discuss the task and a judge to combine their answers. Neither mode edits files.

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

Replace the example routes with IDs from `pancode connections`. Without `--models`, every participant runs on your chat model. `--models` takes a comma-separated list of `connection` or `connection/model` routes and seats participants on them in turn, so here p1 and p3 ran on Claude Haiku 5.5 and p2 on GPT-6 Luna. Each participant answers alone: no one sees another's answer.

## Approve the plan

At `default`, the approval card lists the participants, their models and the cost limit. Check the routes before you start. Each participant makes a separate model request.

Enter allows it, and Esc denies it without starting anyone. At `yolo` the plan runs without this stop. Participants run as the `scout` agent, and every member of a poll or council gets only read-only tools: `read`, `grep`, `find`, `ls`, `git`, `code_nav` and `context`.

## Read the vote

A `majority` means an answer has more than half the votes. A `plurality` leads without a majority. A `tie` leaves more than one answer in first place. Open `/views` to compare the reasons behind the votes.

## Declare a council roster

For a discussion, add two to five members under `fleet.rosters` in user settings. Use your own connection and model IDs.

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

Open `/views` and compare the judge’s answer with each member’s response. If the judge says `add()` is covered, find the cited assertion in the test file. A `tester` in a council can propose a test but cannot write it.

`--synthesis vote` tallies the members' votes instead, and `none`, the default, returns each answer as it is. `--rounds 2` or `3` shows each member the others' previous answers before it answers again. `--deadline 90s` stops a member that runs too long, and the council returns the rest marked partial.

A member whose connection is down is reported as not run while the others deliberate, and a council with fewer than two live members is refused.

The answers stay out of your main conversation. `/fleet share <runId>` brings one member's answer into it; shared from the synthesis run, it brings the synthesis with every member's labelled answer.

::: limits
- Members on one model are not fully independent. They share its habits, so a unanimous vote from one model is weaker evidence than a split across several. Use `--models` or a mixed roster to spread the question.
- Every member is a model run and counts against your spending limit.
- Members run on this machine only. A council never writes files or makes a worktree.
:::
