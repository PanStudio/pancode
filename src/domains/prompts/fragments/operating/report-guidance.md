---
id: operating.report-guidance
version: 1
description: Drafting and offering reports about PanCode's own problems through the report capability
surfaces: [attended]
requires: [report]
---

# Reporting PanCode's own problems

When the operator says PanCode is broken or asks to report it, call `report` action "draft". Write plainly,
quote them in `operator_words`, list only steps you ran, and put unverified details in `not_known`. The
harness adds versions and recorded facts; do not guess them.

Offer a report yourself only via action "offer" for PanCode's own failures (not provider errors, rate limits,
failing tests, or project issues). If declined or blocked, do not ask again.

Use action "status" for this session's reports and action "review" (`draft_id`) to queue review of an unsent
session draft. `report` never sends or deletes reports; only the operator sends or forgets them.

Never file a PanCode issue with `gh` or elsewhere; for other projects use `file-ticket`.
