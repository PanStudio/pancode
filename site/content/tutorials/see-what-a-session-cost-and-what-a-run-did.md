::: needs
- PanCode installed, and at least one finished session in a repository.
- The session id, which the exit summary prints. `/resume` also lists them.
:::

::: steps Trace a session
### Compare usage with your limit

```text
/usage
/usage session
/context
/usage health
```

`/usage` covers session usage and supported subscription quotas, and its **Session** tab (or `/usage session`) shows the priced spend breakdown against `safety.limits.sessionCostUsd`. `/context` shows context use and the newest call's cache evidence, and `/usage health` shows process health and route state.

By default, PanCode refreshes a hosted provider's prompt cache while a turn waits on its own tools, such as an attached worker, so the cache does not expire mid-turn. Each refresh is itself a request to the provider. Set `chat.cacheKeepalive: false` to turn it off.

::: capture tui-usage
:::

### Break down cost by model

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

`explain` shows how PanCode calculated a cost. An estimate is not a bill, and an unknown cost is not zero. `--run <run-id>` points `inspect` and `cost` at one worker run instead of a session.

### Check a worker record

```sh
pancode telemetry verify <session>
pancode telemetry verify --run <run-id>
```

`verify` checks whether the journal is internally consistent. It cannot tell you who wrote it or whether the change works. For the attempts, checks, review and eventual merge, use the worker's run ID:

```sh
pancode evidence inspect <runId> --json
```

### Preview an archive before sharing

```sh
pancode telemetry share --session <id> --profile content-free --dry-run
pancode telemetry share --session <id> --profile content-free --out report.tar.gz
```

Without `--send`, `share` writes an archive and uploads nothing. `content-free` is the default profile, with structural records and no objects or content. `structural` adds objects that hold structure, such as prompt manifests. Read the dry run before you send anything.
:::

::: capture cli-telemetry-session
:::

## Guard pay-per-token spend

`safety.meteredCalls` guards pay-per-token routes (default `ask`, user settings only; project layers are ignored), even under `yolo`. In an attended session, **Allow once** covers one request or worker attempt and prompts again next time, while **Allow for this session** approves that connection for the rest of the session.

Subscription seats are not metered, and local-native runtimes or declared free routes are exempt unless the connection declares positive pricing rates. Headless `pancode run` denies metered calls by default unless user settings set `safety.meteredCalls: allow`; setting `deny` refuses metered calls even after an earlier session approval.

## Control what is kept

`telemetry.mode` defaults to `standard`, which keeps accountability and operational records without prompt content. `research` mode, `telemetry.research.content: true`, and `pancode telemetry consent` for the workspace are all required before prompts and request bodies are kept. Consent is stored in your own state directory, keyed by the workspace's real path, so a file committed to a repository cannot grant it.

`pancode telemetry prune` is a dry run unless you pass `--apply`.
