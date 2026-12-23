# Require project checks

Choose the declared checks a change requires and inspect verification freshness.

## Require a check for specific files

Name the check a change requires. For example, require `test` when a worker edits `src/` or `tests/`. PanCode tracks whether its last result still matches those inputs.

At a Git workspace root, create `.pancode/quality.yaml`:

```yaml
version: 1
rules:
  - id: source
    paths: ["src/**", "tests/**"]
    inputs: ["src/**", "tests/**", "package.json", "package-lock.json"]
    checks: [test]
    allowLimitations: false
```

This example assumes the root `package.json` declares a `test` script. Adapt the paths, lockfile, and check IDs to your project. Include configuration, fixtures, and helper files that affect the result. PanCode does not create or modify this policy automatically.

## Run the declared checks

Ask PanCode to discover verification checks, then run each required ID through `verify` without argument or working-directory overrides. For a subproject, declare a root script or a verifier-catalog entry with its working directory.

The policy names existing checks; it cannot introduce shell commands or bypass approval. A narrowed test run or an unrelated passing command cannot satisfy a required full check.

## Review freshness

PanCode compares the inputs, the check definition and the policy with the copies it saw at the last run. Edits after a passing run can make the result **stale**; a later failing run supersedes an earlier pass. If a required program is missing, the check is unavailable, not a failed test. Install the missing program and rerun the check.

A valid policy selects high rigor by default, which requests continuation for outstanding checks when recovery is possible. Setting `PANCODE_RIGOR=normal` makes the assessment advisory. Neither mode grants additional execution authority. A turn the agent declared `partly_done` or `not_done` through `finish` settles as declared, and a declared `done` with a required check still open is assessed as partly done.

Snapshots need Git and a workspace at the repository root. They cover tracked and nonignored untracked source, not external datasets, installed dependencies, or running services. Use domain-specific checks for those requirements. The full guide explains bounded snapshots and permitted limitations.

Try [the calibration example](/tutorials/temperature-calibration.html) to see a declared check and its actual result.
