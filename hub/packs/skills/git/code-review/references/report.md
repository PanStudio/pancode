# Review report

```markdown
## Review: <subject, e.g. feat/retry since v099 (5 commits, 7 files)>

**Verdict: fail** (2 blockers, 1 note)

### Findings
1. **Blocker, correctness**: `src/retry.ts:42` retries a 4xx forever: the loop
   condition never reads `res.status`. Evidence: `test/retry.test.ts` "gives up
   on 404" fails (`npm test -- retry`, exit 1).
2. **Blocker, spec**: criterion 3 ("log each retry") is unmet: no log call on
   the retry path (`src/retry.ts:30-48`).
3. **Note, standards**: `src/retry.ts:12` builds an error from a non-Error
   value; `CONTRIBUTING.md:88` asks for `err instanceof Error ? ... : String(err)`.

### Acceptance criteria
| # | Criterion | Status | Evidence |
|---|---|---|---|
| 1 | Retries 5xx up to 3 times | met | `test/retry.test.ts:14`, passing |
| 3 | Logs each retry | unmet | finding 2 |

### Checks
- `npm test`: fail (1 of 42), see finding 1
- `npm run lint`: pass
- typecheck: not run (no script declared)

### Not reviewed
- Generated files under `dist/`.
```

Severity: a blocker is a correctness defect, an unmet criterion or a red
check; everything else is a note. Keep each finding to what is wrong, where,
why it matters and the evidence. No rewrites of the code in the report; a
one-line direction is enough.
