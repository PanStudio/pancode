# Frontmatter

`SKILL.md` frontmatter holds the fields of the Agent Skills specification
(agentskills.io), plus top-level `disable-model-invocation` as PanCode's
single deliberate extension (honored by Claude Code and Copilot CLI as well),
so the same file loads unchanged in PanCode, Claude Code, Codex and Copilot
CLI. PanCode's other fields ride under `metadata`, each key prefixed
`pancode-`, and other agents ignore them. Copy `hub/_authoring/templates/skill/`
rather than recalling the keys; its README is the full contract.

```yaml
---
name: csv-ingest
description: "Fetches a CSV export, normalizes its columns and checks row counts against the source. Use when ingesting the weekly export. Not for ad hoc analysis; use pandas-descriptive."
license: Apache-2.0
allowed-tools: read write bash
metadata:
  pancode-triggers: "ingest the export; load this month's csv; normalize the export columns"
  pancode-requires: "skill:grain-check"
  pancode-model-size: "any"
---
```

## Spec fields

- `name`: required; 1 to 64 characters of `a-z`, `0-9` and `-`, no leading,
  trailing or doubled hyphen, equal to the directory name.
- `description`: required; 1 to 1024 characters: what, when, and one "Not for
  X; use Y" clause per real boundary. Quote it when it contains ` #`, which
  YAML otherwise cuts as a comment.
- `license`: required for a catalog skill.
- `compatibility`: optional, 1 to 500 characters: the tools or access the
  skill needs, for example "Interactive sessions only".
- `allowed-tools`: optional; one space-separated string of lowercase PanCode
  tool names, with an `mcp_<id>__<tool>` or extension capability name kept
  verbatim. In PanCode it narrows: while every loaded skill declares it, the
  turn's tools shrink to their union, and it never admits a tool the safety
  level refuses. Claude Code reads the same key as pre-approval by exact
  name, so the lowercase PanCode names stay inert there.
- `disable-model-invocation`: optional boolean (`true`). PanCode's single
  deliberate top-level extension beyond Agent Skills: hides the skill from the
  model while `/skill <name>` still loads it, honored by Claude Code and
  Copilot CLI too.
- `metadata`: optional; string keys to string values. Quote every value, so
  every YAML parser reads it as a string (`"true"`, `"2026-12-09"`).

## PanCode metadata keys

- `pancode-triggers`: phrases a user types, separated by `; `, one per
  distinct branch. They rank the skill in the skills reminder and hub search.
- `pancode-requires`: space-separated `skill:<name>` references; PanCode warns
  when one is missing. Reference an installed skill instead of restating it.
- `pancode-disallowed-tools`: space-separated tool names denied while loaded.
- `pancode-model-size`: `any`, or `large` when a small model cannot follow it.
- `pancode-agents`: space-separated agent ids the skill was written for.
- `pancode-provisional`: `"true"` while the procedure is still settling.
- `pancode-verified-at`: a `YYYY-MM-DD` date for a skill whose facts expire
  (queue limits, module versions, endpoints); `hub validate` warns after 180
  days.
- Catalog only: `pancode-registry-id` (`panmorphic/pancode`),
  `pancode-source-url` (ending in the catalog path) and `pancode-audit`
  (`pass`, `warn`, `fail` or `unknown`; a published catalog skill carries
  `pass`).

Install records (`pancode-installed-hash` and its kin) are written by PanCode,
never authored.

## Version

A skill has no `version`. The package version lives only in `plugin.json`, and
any change to the package's files bumps it there: patch for wording or moved
text, minor for changed steps, triggers or tool surface, major for a rename
or removal. The catalog pin refuses changed bytes under an already published
version, because that number is how `hub update` sees an installed copy is
behind.
