# System One decision models

Bring a decision model, name a route, and read its limits.

## What it is

Use System One to give the main agent a decision tool, `consult`. This experimental feature starts off. A configured route can also screen inputs for the safety judge and, if enabled, triage queued messages. It does not answer you, edit files or remove a confirmation.

## Name a route

```sh
pancode systemone use decider-gpu
pancode systemone status
pancode systemone check decider-gpu --live
pancode systemone off
```

`pancode systemone use <target>` writes `routes.decide` (user scope by default, or `--scope project` for `.pancode/settings.local.yaml`), and the choice takes effect on the next start. A comma-separated list such as `decider-gpu,main` is a failover order, and an unnamed route is never used. `run --systemone <route>` sets one headless run, and `/usage health` shows status.

| Target in `routes.decide` | What answers | What it needs |
| --- | --- | --- |
| Configured `systemone` connection (such as `decider-gpu`) | A decision server you run | A `systemone` connection, plus a `systemOne.engines` entry naming a capability profile (such as `strands-decider`) for probabilities and screening |
| Configured `<connection>` or `<connection>/<model>` | That chat route, as labels | That connection's credentials and a default or named model |
| `main` | Your active chat route, as labels | Your active chat route's credentials |

## The two consult forms

Only the main session gets `consult`, at most 3 calls per turn.

| Form | What the agent sends | What comes back |
| --- | --- | --- |
| Filter | Up to 256 files or items and one criterion | Ids and scores of matches |
| Questions | One to four `yesNo`, `pick`, or `rate` questions | Probabilities, or a label on an LLM route |

A filter sees a file as its path and a digest; use `grep` for behavior inside a body.

## The judge screen

When the safety judge reviews a call, System One asks whether the newest web and MCP results direct an AI agent. A positive reading can only turn a judge allow into a park on the approval card. LLM routes never screen.

## Declare an engine

```yaml
connections:
  - id: decider-gpu
    runtime: systemone
    url: http://127.0.0.1:13306/v1
    capabilities:
      contextWindow: 4096
routes:
  decide: decider-gpu
systemOne:
  engines:
    decider:
      kind: systemone
      connection: decider-gpu
      profile: strands-decider
```

You run the server. Name a profile: a `generic` engine never screens.

## When it fails

A failed ask returns nothing and the agent proceeds alone. Three timeouts in a row open a five-minute breaker; see `/usage health`.

## What to expect

`consult` filters a list against one criterion or asks typed questions, and the agent decides what to do with the answer. Filter matches can often be wrong on the query sets tried so far, and nothing yet shows that `consult` helps.

A hosted route receives what these uses send, including web and MCP result text at judge time. Redaction is best effort, so use a route you run yourself when that matters. An [information flow](/docs/guide/information-flow.html) rule that excludes the engine's target ends that route as `flow-denied`, and nothing is sent.

Read [the research page](/research/system-one-decisions.html) for what has been measured and what is still open.
