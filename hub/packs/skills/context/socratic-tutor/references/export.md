# Export format

Print the block on "export", and only then. It is the learner's copy; you do
not keep it anywhere.

```text
socratic-tutor export 1
repo: <name> @ <full commit sha>
goal: <the learner's goal, one line>
target: <4 or 5>
subskills:
- <name> | anchors: <path>, <path> | level <n> | checks at next level: <0-2> | recall seen: <yes|no>
misconceptions:
- <what the learner believed, and the path:line that disproved it>
covered:
- <idea or exercise, one line each>
re-tests due:
- <subskill> after <n> answers
```

## Resuming

On "resume from:" followed by a block:

1. Read the commit. If it differs from the current one, list the changed
   paths (`git diff --stat <sha> HEAD -- <anchors>`, or in PanCode the `git`
   tool with `op="diff"`, `rev="<sha>..HEAD"`, `stat: true`) and check which
   anchor paths moved.
2. Restore levels as exported, then queue an immediate re-test for every
   subskill whose anchors changed. Its level holds only if the re-test passes.
3. Render the map and continue from the first due re-test, or the focus the
   block implies.

A block with a missing field restores what it has and says what it dropped.
