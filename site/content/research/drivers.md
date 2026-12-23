## What the provider can reuse

Suppose Panos is waiting for your test suite. If the provider drops the prompt from its cache before the tests finish, you may pay to process the same instructions again.

In PanCode 0.9.14, [compiler.ts](../../../src/domains/prompts/compiler.ts) puts changing guidance after stable instructions. On supported routes, [cache-keepalive.ts](../../../src/engine/cache-keepalive.ts) can replay a request during a long wait. PanCode estimates whether the refresh will pay for itself. The provider decides what stays cached.

## Compare the same wait

[Choose a model](/tutorials/choose-model-for-your-project.html) that reports cache reads. Run the same task with the same test suite in fresh sessions. Leave `chat.cacheKeepalive` at its default `true` for one session, set it to `false` in `settings.yaml` for the other, then restore your setting.

Set `SESSION_ID` to each session's ID in turn:

```sh
pancode telemetry tokens --session "$SESSION_ID" --by-source
pancode telemetry cost "$SESSION_ID"
```

Compare total cost, including refreshes. PanCode estimates the split by source. Missing usage is unknown, not free.

If you can reproduce an unexplained cache miss, [report the route and sequence of calls](https://github.com/panmorphic/pancode/issues) without prompt text. [Contribute a test](../../../CONTRIBUTING.md) for the case.
