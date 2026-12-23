## Check what runs inside the sandbox

On Linux or WSL 2, run `pancode doctor` and check `shell sandbox` before asking Panos to run tests. `WARN` means commands can run without containment. PanCode 0.9.14 defaults to `safety.sandbox: auto`.

At default autonomy, [admission.ts](../../../src/domains/safety/admission.ts) applies fixed restrictions before PanCode consults the [safety judge](../../../src/domains/safety/safety-judge.ts). If the sandbox blocks a command, only you can approve a rerun outside it. The judge cannot grant that exception.

## Compare decisions with your intent

Use a disposable checkout. Before asking Panos to fix a test, write down which actions you would allow. For example, you might agree to a local edit but refuse a push. Compare that list with the actions PanCode allowed, refused or brought to you.

Repeat with `safety.judge.enabled` set to `false` in your user `settings.yaml`, then restore the default `true`. Fewer prompts alone cannot tell you whether PanCode made the right calls. [Rewind](/tutorials/let-it-work-with-containment-and-rewind.html) can restore files, but it cannot undo a push.

[Report a mismatch](https://github.com/panmorphic/pancode/issues) with a harmless example or [contribute a test](../../../CONTRIBUTING.md) for the decision you expected.
