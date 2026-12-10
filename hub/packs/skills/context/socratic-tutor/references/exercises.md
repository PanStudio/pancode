# Exercises that run real code

Read this before setting the first exercise.

## Scratch directory

Run `mktemp -d` as its own `bash` call and use the printed absolute path
literally in every later call. In PanCode that path is under `$TMPDIR`, a
scratch root that contained commands and file tools write without asking.
Never write exercise files into the repository's tracked files, and never
install dependencies or reach the network without the learner's go-ahead.
When the session ends, clean up only the scratch directory you created: remove
individual files with plain `rm <file...>` and `rmdir <path>` (prefer this over
`rm -rf` so safety rails never need to pause); if a copy tree remains under
`<path>/copy`, remove `<path>` by its literal absolute path.

## Kinds

**Predict then run.** Pick a small pure function or module on the subskill's
anchor path. Show the call; the learner predicts the result in their own
words; only then write a scratch script that imports the real module by its
absolute path and run it with the project's own runner (`node`, `npx tsx`,
`python3`, `cargo test`, whatever the repository uses). Compare output with
the prediction.

**Write the call.** The learner writes the code in chat. Put it in a scratch
file verbatim and run it. Their code, not yours: never fix it silently. When
it fails, the failure is the next question ("what does this error tell you?").

**Which test covers this.** The learner names the test file that covers a
behavior and predicts pass or fail. Run that one file with the project's test
command and show the result.

**Break a copy.** Only when the project's tests run from a copy in about a
minute. Export the tracked tree into the scratch directory
(`git archive HEAD` piped to `tar -x -C <scratch>/copy`), link the dependency
directory the tests need (for example `node_modules`), change one line the
learner chooses or you propose, and have the learner predict which test fails
and why before you run it. The repository never changes.

**Trace.** The learner names the chain of files from an entry point to an
effect. Check each link with `code_nav` (`mode="deps"` and
`mode="dependents"`) or a search, and show the evidence for the first link
they got wrong.

## Rules

- Record the learner's prediction before you run anything.
- Show the exact command and the relevant output. A run that fails for an
  environment reason (missing dependency, no toolchain) is not the learner's
  failure: say so and switch to another kind.
- A passed exercise counts as one check at the level it exercises: predicting
  output is level 3 when hinted, level 4 when unaided; a correct change with
  its test in the copy is level 4.
