Start with `/usage` for the current session. To investigate a stopped worker, use its run ID to read the local journal and inspect its final result.

::: note Version scope
Costs are shown with their provenance: a measured figure, an estimate, and an unknown value stay separate. An unknown stays unknown rather than becoming zero.
:::

::: needs
- PanCode installed, and at least one finished session in a repository.
- The session id, which the exit summary prints. `/resume` also lists them.
:::

::: steps Read the cost and the record
### Read it in the session

```text
/usage
/usage session
/context
/usage health
```

`/usage` covers session usage and supported subscription quotas, and its **Session** tab (or `/usage session`) shows the priced spend breakdown against `safety.limits.sessionCostUsd`. `/context` shows context use and the newest call's cache evidence, and `/usage health` shows process health and route state.

By default, PanCode refreshes a hosted provider's prompt cache while a turn waits on its own tools, such as an attached worker, so the cache does not expire mid-turn. Each refresh is itself a request to the provider. Set `chat.cacheKeepalive: false` to turn it off.

### Read it from the shell

```sh
pancode telemetry inspect <session>
pancode telemetry cost <session> --by model
pancode telemetry calls <session> --limit 20
pancode telemetry cache <session>
```

Each takes `--json` and returns the same data the terminal, editors, and desktop app read. For a repository over time, use `pancode telemetry cost --repo . --days 30 --by model`.

### Ask why it stopped

```sh
pancode telemetry why-stopped <session>
pancode telemetry timeline <session>
pancode telemetry explain <ref>
```

`explain` shows how a figure was derived. `--run <run-id>` points `inspect` and `cost` at one worker run instead of a session.

### Check a record

```sh
pancode telemetry verify <session>
pancode telemetry verify --run <run-id>
```

A sealed scope directory is self-contained, so you can copy it and verify it on another machine. `verify` checks journal segments, objects, and seals.

### Share it deliberately

```sh
pancode telemetry share --session <id> --profile content-free --dry-run
pancode telemetry share --session <id> --profile content-free --out report.tar.gz
```

Without `--send`, `share` writes an archive and uploads nothing. `content-free` is the default profile, with structural records and no objects or content. `structural` adds objects that hold structure, such as prompt manifests. Read the dry run before you send anything.
:::

::: capture cli-telemetry-session
:::

::: result What you should see
Figures labelled by provenance, and a `verify` result that names any gap. A clean verify shows the journals are internally consistent. The chain is unsigned, so it does not show who wrote them, and it says nothing about whether the work was correct.
:::

## Guard pay-per-token spend

`safety.meteredCalls` guards pay-per-token routes (default `ask`, user settings only; project layers are ignored), even under `yolo`. In an attended session, **Allow once** covers one request or worker attempt and prompts again next time, while **Allow for this session** approves that connection for the rest of the session.

Subscription seats are not metered, and local-native runtimes or declared free routes are exempt unless the connection declares positive pricing rates. Headless `pancode run` denies metered calls by default unless user settings set `safety.meteredCalls: allow`; setting `deny` refuses metered calls even after an earlier session approval.

## Control what is kept

`telemetry.mode` defaults to `standard`, which keeps accountability and operational records without prompt content. `research` mode, `telemetry.research.content: true`, and `pancode telemetry consent` for the workspace are all required before prompts and request bodies are kept. Consent is stored in your own state directory, keyed by the workspace's real path, so a file committed to a repository cannot grant it.

`pancode telemetry prune` is a dry run unless you pass `--apply`.

::: limits Boundaries
- Figures depend on what the provider reports. Calls with unknown usage are counted separately.
- Quota rows are what a provider account reports, shared across sessions, and are separate from session spend.
- `pancode usage report` is experimental.
:::

::: next
- [Keep a long coding task on track](/tutorials/keep-long-coding-tasks-on-track.html)
- [Run it unattended within limits](/tutorials/run-it-unattended-within-limits.html)
- [Check your installation](/docs/guide/doctor.html)
- [How accounting works](/research/accounting.html)
:::
