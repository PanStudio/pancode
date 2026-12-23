## Check a constraint after compaction

Give Panos a constraint you can test, such as keeping a command's output byte for byte compatible with an existing fixture. Save the expected output before the first edit. Once the conversation has enough history, wait for the turn to finish and run:

```text
/context compact Keep the output format, changed files and last test result.
```

PanCode 0.9.14 adds [file hashes and line counts](../../../src/domains/session/compaction/exact-facts.ts) to the checkpoint. Those facts help identify a file. They don't say whether the summary kept your instruction about its contents.

Ask Panos to continue without repeating the constraint. Compare the output with the fixture. If it differs, inspect the summary before blaming the edit. We don't know how often a summary loses an instruction.

## Separate recall from search

Use `/context recall <ref>` to recover a saved tool result. To look for the rule in project material instead, [configure semantic search](/docs/guide/semantic-context.html), then run `pancode semantic search "output format"`. Finding the rule again doesn't mean it survived compaction.

[Report a missing constraint](https://github.com/panmorphic/pancode/issues) with a public fixture or [contribute a test](../../../CONTRIBUTING.md) that checks the output.
