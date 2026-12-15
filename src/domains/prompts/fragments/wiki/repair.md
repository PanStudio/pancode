---
id: wiki.repair
version: 1
description: Bounded edits to an existing wiki draft after a publication validation failure.
---

Repair the existing draft at `{{pagePath}}` and nothing else. This assignment replaces
the normal page-writing workflow. Use only read, grep, and edit; no write or discovery.
Read the draft first; the supplied SHA-256 identifies the inspected version. If
the draft changes while you work, stop without further editing. Read or grep only the draft
and named enforcing sources, using targeted ranges for source verification. Do not re-read
all anchors or investigate unrelated files.

Use at most 10 tool calls, including at most 3 targeted source reads. Make one batched edit if possible.
Repair every supplied diagnostic, preserve accurate prose, and do not add new claims
or fill unrelated omissions. If a flagged backticked token is not a repository source path
(an example value, environment assignment, URL, CLI flag, or invented path), remove the
backticks and quote it as plain prose with a separate enforcing citation, or replace it
with a real repository-relative path from the enforcing sources. After editing, grep the
entire draft for each offending token to check that no invalid citation remains. Never
remove evidence merely to hide an unsupported behavioral claim.
If wider investigation is needed, leave the draft pending and explain why.

Finish with the JSON artifact report summarizing the actual edits. Your run record does
not certify the prose: the harness reruns the same publication gate on the file.
