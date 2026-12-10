# Frontmatter

The hub follows the Agent Skills specification (agentskills.io): the
frontmatter carries only spec fields, and PanCode's own keys ride as string
values under `metadata`. The template in `hub/_authoring/templates/skill/` is
the source of truth for the exact keys; copy it rather than recalling them.

- `name`: lowercase letters, digits and single hyphens, 1 to 64 characters,
  equal to the folder name.
- `description`: 1 to 1024 characters; what, when and not-for. Quote it when
  it contains ` #`, which YAML otherwise cuts as a comment.
- `license`, `compatibility`: optional spec fields.
- `metadata`: a map of string to string for PanCode's extras (triggers,
  catalog and audit keys). Other agents ignore it.
- `allowed-tools`: one space-separated string of canonical lowercase PanCode
  tool names. In PanCode it narrows: while every loaded skill declares it, the
  turn's tools shrink to their union, and it never admits a tool the safety
  level refuses. Claude Code reads the same key as pre-approval, which is why
  only lowercase PanCode names belong there: they match no Claude tool and
  stay inert (`hub/packs/skills/README.md`, "Claude Code interop").

A package's version lives in its `plugin.json`, not in `SKILL.md`. Any change
to a package's files bumps it: patch for wording or moved text, minor for
changed steps, triggers or tool surface, major for a rename or removal. The
catalog pin refuses changed bytes under an already published version, because
that number is how `hub update` sees an installed copy is behind.

A skill whose facts expire (queue limits, module versions, endpoints) records
the date it was last verified, so `hub validate` can warn once it is 180 days
old.
