---
name: find-skills
description: Finds published skills and prepares their hub installation for the operator when the user asks whether a capability exists as a skill. Not for authoring a new skill; use skill-authoring.
license: LicenseRef-PanCode-1.0
allowed-tools: bash web_fetch read ls context pancode_hub ask_user
metadata:
  pancode-triggers: "find a skill; is there a skill for this; install a skill; add an agent skill; search the skills marketplace"
  pancode-model-size: "any"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/meta/find-skills"
  pancode-audit: "pass"
---

# Find Skills

Find reusable skills through PanCode's hub. Keep the package's origin,
format, installation scope and actual component availability distinct. The hub
management is operator authority in PanCode; the agent discovers, inspects
and recommends without trying to write protected active roots.

## Procedure

1. **Check what is already ready.** In a PanCode session,
   `context(scope="skills", query="<words>")` lists installed skills that
   match, with their readiness, without activating any. A ready match ends
   the search: name it and its `/skill <name>` invocation.

2. **Search the hub.** Run `pancode hub search <query>`, where
   every word has to match, and inspect
   `pancode hub components --kind skill --json` for actual components.
   In a PanCode session, `gateway(op="call", capability="pancode_hub", args={kind: "skill", query: "..."})`
   provides the same discovery facts. A catalog hint describes a package's
   contents; it does not prove a skill is installed or usable. Check copy scope,
   trust, enablement, integrity and resource diagnostics before reporting that
   the capability is available. An installed but disabled package needs a
   different action from a missing package.

3. **Research external candidates when needed.** Browse https://skills.sh and
   GitHub read-only. Record source URL, description and evidence of quality.
   Distinguish a complete portable `plugin.json` package, a supported Claude
   Code or Codex plugin, and a bare `SKILL.md` directory. A GitHub listing alone
   does not prove its payload is directly installable. Do not execute a
   candidate's setup instructions while researching it.

4. **Prepare the exact operator action.** Use an indexed typed reference such as
   `pancode hub install skill:context-handoff --project` for a catalog
   package, or `pancode hub install <local-package-dir> --project` for a
   local portable `plugin.json` package (a raw GitHub tree URL is not a direct
   `hub install` ref). Use `pancode hub import <path-or-github-tree-url> --dry-run`
   to review a supported foreign plugin's projection and omitted features.
   A bare `SKILL.md` directory takes the same import, as a text-only copy, and
   the plan refuses one whose instructions use a script it cannot copy. To keep
   the script, `hub package <path>` writes the manifest and
   `hub install <path>` installs it.
   Do not promise that every skill URL works as an install source.

5. **Use the operator's hub controls.** Point to `/hub` or Alt+L for
   review and installation. Show the requested scope explicitly: skills and
   plugins install under `<cwd>/.pancode/plugins/<package-name>/` (`--project`)
   or `<configDir>/plugins/<package-name>/` (`--user`, the CLI default), with
   state in `plugins/state.json`. Extensions install separately under
   `<cwd>/.pancode/extensions/<id>/` or `<configDir>/extensions/<id>/` with
   their own `extensions/state.json` and capability-envelope consent. Loose
   `.pancode/skills/` files are a separate operator-managed discovery surface.
   Honor authorization already provided, while explaining that the PanCode
   operator must apply the mutation through the UI or CLI; do not retry blocked
   install commands as shell tricks.

6. **Verify after the operator applies it.** Read
   `pancode hub components --kind skill --json` and
   `pancode hub inspect <kind>:<package-name> --json`. Confirm the actual
   runtime name, whole-package owner, selected scope and component availability.
   Report disabled, foreign, shadowed or invalid states plainly; an installed
   directory alone is not success. Use `/skill <runtime-name>` for activation;
   `/hub skills` opens skills in the browser. Do not invent an audit status. A copy
   its catalog has moved past reads `update <version> available` in
   `hub list`; `hub update --all` brings eligible skill and plugin copies forward
   (extensions review and update singly with `pancode hub update extension:<name>`).

## Host boundaries

For a PanCode installation, keep management in its hub. External
installers such as `npx skills add` target another host's roots and do not
update PanCode's package state. If the user explicitly wants a Claude Code or
Codex installation instead, follow that host's documented marketplace or
skill-installation route and name the destination clearly. A hub
package is portable; installing it for one host does not install it for all.
