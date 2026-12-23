# Citation Check Skill Template

This template demonstrates a valid standalone **skill** package for PanCode.

## Package Structure

```text
citation-check/
  README.md         # Documentation (outside resource root)
  plugin.json       # Portable manifest declaring kind: skill
  SKILL.md          # Skill instructions and metadata
```

## How to Use This Template

1. Copy this directory into your project or repository and name the copy after the skill.
2. Rename the package in `plugin.json` and `SKILL.md`.
3. Update the description, triggers, and procedure in `SKILL.md`.
4. Validate your package:
   ```bash
   pancode hub validate .
   ```

## Frontmatter

`SKILL.md` frontmatter holds the fields of the
[Agent Skills specification](https://agentskills.io/specification), plus
top-level `disable-model-invocation` as PanCode's single deliberate extension
(honored by Claude Code and Copilot CLI as well), so the same file loads
unchanged in PanCode and in any other agent that reads skills:

| Field | Rule |
| --- | --- |
| `name` | Required. 1 to 64 characters of `a-z`, `0-9` and `-`, no leading, trailing or doubled hyphen, equal to the skill's directory name. |
| `description` | Required. 1 to 1024 characters: what the skill does, when to use it, and one "Not for X; use Y" clause per real boundary. |
| `license` | The license name. Required for a catalog skill. |
| `compatibility` | Optional, 1 to 500 characters: tools or access the skill needs. |
| `allowed-tools` | Optional. One space-separated string of lowercase PanCode tool names; an MCP or extension capability name (`mcp_<id>__<tool>`) is kept verbatim. It narrows the tool surface while the skill is loaded and never grants a tool. |
| `disable-model-invocation` | Optional boolean (`true`). PanCode's single deliberate top-level extension beyond Agent Skills: hides the skill from the model while `/skill <name>` still loads it, honored by Claude Code and Copilot CLI too. |
| `metadata` | Optional. A map of string keys to string values. PanCode's own fields live here, each key prefixed `pancode-`. |

The skill has no `version`. The package version lives only in `plugin.json`,
and every change to the package's files bumps it there.

PanCode reads these `metadata` keys. Quote every value, so every YAML parser
reads it as a string (`"true"`, `"2026-12-09"`):

| Key | Value | What PanCode does with it |
| --- | --- | --- |
| `pancode-triggers` | Phrases a user types, separated by `;` | Ranks the skill in the skills reminder, hub search and catalog offers. |
| `pancode-requires` | Space-separated `skill:<name>` references | Warns when a required skill is not loaded. |
| `pancode-disallowed-tools` | Space-separated PanCode tool names | Denies those tools while the skill is loaded. |
| `pancode-model-size` | `any` or `large` | Records the model size the skill needs: `large` when a small model cannot follow it. |
| `pancode-agents` | Space-separated PanCode agent ids | Records the agents the skill was written for. |
| `pancode-provisional` | `"true"` | Records that the skill's procedure is still settling. |
| `pancode-verified-at` | A `YYYY-MM-DD` date | `hub validate` warns once it is 180 days old, and a load tells the model its age. |
| `pancode-registry-id` | `panmorphic/pancode` for a catalog skill | The catalog entry the skill claims to be; part of its pinned hash. |
| `pancode-source-url` | The skill's source URL, ending in its catalog path | Where the catalog row points. Required for a catalog skill. |
| `pancode-audit` | `pass`, `warn`, `fail` or `unknown` | The published audit verdict; a catalog skill carries `pass`. |

An installed copy may also carry `pancode-installed-hash`, `pancode-installed-at`,
`pancode-updated-at`, `pancode-installed-by` and `pancode-registry-url`. They are
install records, never authored, and the pinned hash ignores them.

Other agents ignore the `pancode-` keys. Claude Code reads `allowed-tools` as a
pre-approval matched by exact name, so the lowercase PanCode names stay inert
there (see `hub/packs/skills/README.md`, "Claude Code interop").
