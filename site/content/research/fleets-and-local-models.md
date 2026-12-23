## Start with a single local coder

Use `pancode configure` to [connect a local model](/tutorials/run-on-a-local-model.html) that can call tools. If you name the connection `local`, you can send the coder a task without changing the route for future runs:

```sh
pancode run --agent coder --route coder=local "Fix the failing parser test"
```

Keep the patch and run a regression test the coder hasn't seen. Use `pancode evidence inspect <run-id>` to find out which checks the coder ran.

## Give the same bug to competing workers

Start from the original commit. With `mode: "compete"` in a [dispatch](/docs/guide/fleet-dispatch.html), PanCode 0.9.14 gives each candidate its own worktree. PanCode runs any checks you declare in each worktree before a read-only judge ranks the candidates.

Run your independent test on the selected patch. Compare the time and work across all candidates with the single run. An unpriced local route still uses your machine, and a winning patch can still fail the test.

[Suggest a bug](https://github.com/panmorphic/pancode/issues) with several plausible fixes or [contribute a test](../../../CONTRIBUTING.md) that distinguishes them.
