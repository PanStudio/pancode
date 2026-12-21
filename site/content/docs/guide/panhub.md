# Packs from PanHub

Find, install and manage skills, plugins, extensions and other packs.

## Find a useful skill

Open `/hub` or press **Alt+L**. Browse catalog offers by work domain, search with `/`, and press Enter on an installed copy to open its members or on an uninstalled catalog offer to view its hints.

Packages come as skills, plugins or extensions. Catalog offers with editorial lineage show a badge (`Native`, `Curated by PanStudio`, `Synthesized by PanStudio`, or `Community`), while local, modified or unverifiable installed copies do not inherit an offer's badge.

`pancode hub update --all` updates eligible copies, `pancode hub package <directory>` turns a skill directory into a package, and `pancode hub validate <path>` checks what you author.

Use **Browse** to find available catalog offers by domain and **Installed** to manage your copies. Choose **User** for tools shared across projects or **Project** for resources specific to this workspace.

`install` uses user scope unless you pass `--project`; `s` switches scope in PanHub. Project skills and plugins live under `.pancode/plugins/`; project extensions live under `.pancode/extensions/`.

For example, preview and install the test-driven-development skill:

```sh
pancode hub install skill:tdd --project --dry-run
pancode hub install skill:tdd --project
```

Once the project copy is approved and visible to the session (a CLI install does not approve an already-untrusted project set), activate it in PanCode:

```text
/skill tdd Add coverage for this parser before changing its behavior.
```

## Write your own prompts and skills

A file such as `.pancode/prompts/bugfix.md` runs as `/bugfix`. A `SKILL.md` with a `description` in `.pancode/skills/<name>/` loads with `/skill <name>`. Prompts and skills that Claude Code, Codex or OpenCode keep in your home folder are found without copying; copies inside a project wait until you trust them.

Move your prompts, skills and settings to another machine with an archive:

```sh
pancode archive export --out project.pancode-share.json --project
pancode archive import project.pancode-share.json --dry-run
```

## Command reference

| Command | What it does |
| --- | --- |
| `hub search [query] [--kind <kind>] [--domain <domain>]` | Browse or search packages in the catalog |
| `hub list [--kind <kind>] [--user\|--project] [--all]` | Show installed packages (`--all` includes shadowed copies) |
| `hub install <ref> [--dry-run]` | Plan or install a package (`--dry-run` prints the planned step) |
| `hub update <ref>\|--all` | Bring installed copies forward |
| `hub enable`, `disable`, `remove <ref>` | Change one installed copy |

Prefix each with `pancode`. A reference is `kind:name`, such as `skill:tdd`, or an unambiguous bare name. `update --all` skips extensions, which each need their own review.

## Review before installing

In the CLI, plain-text `--dry-run` prints the planned operation, reference and scope without installing, and a normal install prints the destination and verified pin after commit. In the interactive `/hub` review, PanCode shows the destination, dependencies and pin before you approve.

Valid, compatible, approved project copies take precedence over matching user copies. A disabled approved project copy also suppresses the user copy, so a project can keep a resource unavailable. An unapproved project package set stays listed without loading, and an unrelated identity change does not deactivate previously approved, unchanged packages; see [plugins](/docs/guide/plugins.html).

## Verify the remote index

Signed remote catalog updates come from `integrations.hub.index` on `pancode hub refresh` and during periodic freshness checks. Client refresh enforces dual verification: both the Ed25519 signature (`index.envelope.json` with `signing.json`) and the detached ML-DSA-65 companion signature (`index.mldsa65.json`) must verify over the same statement bytes using root-signed key certificates.

If either signature, certificate, sequence, or hash check fails, PanCode refuses the update and keeps the previously verified index. Run `pancode hub status` to inspect both root key sets, signing keys, certificate sequences, expiry, and any last refusal.

## Trust project packages

A project copy comes from the repository, so its digest proves integrity, not your consent. Approve project skills and plugins per workspace (use `pancode config trust extensions` for project extensions):

```sh
pancode config trust plugins
pancode config trust plugins --hash <sha256>
```

The first is a read-only review; the second approves what you reviewed, and `--revoke` withdraws it. `/reload hub` applies plugin and skill changes to a running session; use `/reload` for extensions. A changed identity needs a new review, and an import never approves one.

## Refresh a running session

After changing skills or plugins through another process, run:

```text
/reload hub
```

Disabling a skill or plugin prevents subsequent discovery without stopping an in-flight tool or erasing instructions already read. Disabling or removing a running extension can stop its process and leave hooks fail-closed until `/reload`.

Disable deletes no files; `hub enable <ref>` restores the copy. Installs from another process need `/reload hub`, or `/reload` for extensions. `/skill off` clears an active skill's armed tool surface without erasing earlier context.

For bundles of related resources, see [plugins](/docs/guide/plugins.html). To review resources from other coding agents, see [interoperability](/docs/guide/interop.html).
