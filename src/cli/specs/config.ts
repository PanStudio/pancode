// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["config"],
	summary:
		"inspect effective customization; get, set, unset, export or import user settings; review or approve project trust",
	hidden: false,
	usage: "config inspect [--json]",
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["config", "inspect"],
		summary: "print the effective-customization graph",
		hidden: false,
		usage: "config inspect [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["config", "get"],
		summary: "print one setting's value and the layer it came from",
		hidden: false,
		usage: "config get <path> [--scope effective|user|project] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["config", "set"],
		summary: "save one setting in the user or project scope",
		hidden: false,
		usage: "config set <path> <value> [--scope user|project] [--json]",
	}),
	defineCommandSpec({
		path: ["config", "unset"],
		summary: "remove one setting from the user or project scope",
		hidden: false,
		usage: "config unset <path> [--scope user|project] [--json]",
	}),
	defineCommandSpec({
		path: ["config", "export"],
		summary: "export portable user settings to YAML",
		usage: "config export [--name <name>] [--description <text>] [--out <file>] [--json]",
		hidden: false,
	}),
	defineCommandSpec({
		path: ["config", "import"],
		summary: "validate, diff and import portable settings or a bundled preset",
		usage: "config import <file-or-preset> [--json]",
		hidden: false,
	}),
	defineCommandSpec({
		path: ["config", "trust"],
		summary: "review or approve a project surface",
		hidden: false,
		usage: "config trust safety|hooks|settings|extensions|plugins|handbook [--json | --hash SHA256 | --revoke]",
	}),
] as const;

function leafUsage(path: string): string {
	const usage = leaves.find((leaf) => leaf.path.join(" ") === path)?.usage;
	if (usage === undefined) throw new Error(`missing spec usage for ${path}`);
	return usage;
}

export const CONFIG_HELP = `${leaves.map((leaf) => `pancode ${leaf.usage}`).join("\n")}

inspect (the default) prints the effective-customization graph: what settings, context
files, rules, skills, prompts, agents, playbooks, extensions, safety, memory, hooks, and
the operator profile loaded, from where, with what precedence, trust, reload class, and
context cost. Read-only; nothing is created.

This is the "why is PanCode behaving this way" surface. Parse the --json form
in scripts instead of the table.

get, set and unset address one setting by its dotted path, such as
interface.exitSummary. See pancode config set --help for the paths it accepts.

export writes a named portable YAML built strictly from the portable settings
allowlist (never connections, credentials, paths, proxies, hosts, trust grants,
or acceptance records). import reads a file or a bundled preset (minimal,
everyday, fleet), validates against the allowlist and schema, prints a unified
diff, and writes user settings only after attended operator approval.

Trust previews show the captured project files and their digest. Approve only
the reviewed digest with --hash, or remove a surface's approval with --revoke.
Settings and safety reload on restart; project hooks also check trust before execution.
Project extensions and plugins load only after their surface is approved; approve, then
reload extensions or the hub.
`;

export const CONFIG_GET_HELP = `pancode ${leafUsage("config get")}

Print one setting by its dotted path, such as interface.exitSummary.

  --scope effective   the layered value and the layer it came from (default):
                      default, user, project or project.local
  --scope user        the value saved in your user settings.yaml
  --scope project     the value saved in this project's .pancode/settings.local.yaml
                      or .pancode/settings.yaml, trusted or not
  --json              one JSON object: version, path, scope, value, source, file

A user or project scope that does not set the path exits 1 (not_found).
A path that is not a setting exits 2.
`;

export const CONFIG_SET_HELP = `pancode ${leafUsage("config set")}

Save one setting. The path is a settings control, the same ones /settings and
pancode configure --settings edit, such as interface.exitSummary. The value is
parsed by the setting's type: one of the listed choices, true or false, a number,
text, or null where the setting may be left unset. A negative number follows --,
as in: pancode config set <path> -- -1

  --scope user      your user settings.yaml (default); saved under the settings lock,
                    so a concurrent edit to another key is kept
  --scope project   this project's .pancode/settings.local.yaml; the project
                    settings must already be trusted (pancode config trust settings),
                    and the bytes written are approved
  --json            one JSON object: version, path, scope, value, file

Connections and fleet hosts are managed by pancode configure and pancode fleet hosts.
routes.* keys are validated like any setting key (or use pancode routes).
List and structured settings are edited with pancode configure --settings or in the settings file.

An unknown path or an invalid value exits 2 and writes nothing.
`;

export const CONFIG_UNSET_HELP = `pancode ${leafUsage("config unset")}

Remove one setting from that scope's saved file, so the effective value falls
back to the next layer or the shipped default.

  --scope user      your user settings.yaml (default)
  --scope project   this project's .pancode/settings.local.yaml; the project
                    settings must already be trusted
  --json            one JSON object: version, path, scope, removed, file

A path the scope's file does not set exits 1 (not_found) and writes nothing.
`;

export const CONFIG_EXPORT_HELP = `pancode ${leafUsage("config export")}

Export portable user settings to YAML on stdout or to --out <file>.

Only allowlisted portable toggles and profile values are exported. Connections,
credentials, auth references, funding, SSH hosts, identity files, absolute
paths, egress allowlists, proxies, trust grants, yolo acceptance records, hub
confirmedRemote, embedding fingerprints and schema version are always excluded.

  --name <name>          name written into the export document (default: user)
  --description <text>   description written into the export document
  --out, -o <file>       write the YAML document to <file> instead of stdout
  --json                 print one JSON document with metadata and YAML output
`;

export const CONFIG_IMPORT_HELP = `pancode ${leafUsage("config import")}

Validate a portable settings YAML file or a bundled preset (minimal, everyday,
fleet), display a unified diff against current user settings, and apply the
changes to XDG user settings after explicit operator approval.

  <file-or-preset>   path to an exported YAML file, or a bundled preset name:
                     minimal, everyday, fleet
  --json             print one JSON document on stdout

Any disallowed key, secret-shaped value, filesystem path or schema violation is
rejected before prompting and writes nothing. Import is never silent: without an
attended terminal it auto-denies in both default and yolo autonomy, and when
attended it always asks before writing user settings.yaml.
`;
