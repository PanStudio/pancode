// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeDirectorySync } from "../core/make-directory.js";
import { builtinPlaybooksDir, projectPlaybooksDir } from "../domains/agents/index.js";
import { jsonDocument, writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const SAFE_STEM = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/u;

function builtinPlaybookNames(): string[] {
	return readdirSync(builtinPlaybooksDir())
		.filter((entry) => entry.endsWith(".md"))
		.map((entry) => entry.slice(0, -3))
		.sort();
}

export function runPlaybookNew(argv: ReadonlyArray<string>): number {
	const json = argv.includes("--json");
	const args = argv.filter((arg) => arg !== "--json");
	const usage = (message: string, slug: ErrorSlug = "usage"): number => {
		writeCliFailure({ path: ["playbook", "new"], slug, message, json });
		return 2;
	};
	const name = args[0];
	const fromIndex = args.indexOf("--from");
	const builtin = fromIndex === -1 ? undefined : args[fromIndex + 1];
	const builtins = builtinPlaybookNames();
	const known = builtins.join(", ");
	if (name === undefined) return usage("name the new playbook: pancode playbook new <name> --from <builtin>");
	if (name.startsWith("-") && name !== "--from") return usage(`unknown flag: ${name}`, "unknown_flag");
	if (!SAFE_STEM.test(name)) return usage(`'${name}' is not a safe file stem`);
	if (fromIndex === -1 || builtin === undefined) return usage("--from <builtin> is required");
	const expected = new Set([name, "--from", builtin]);
	const unknown = args.find((arg) => !expected.has(arg));
	if (unknown !== undefined)
		return unknown.startsWith("-")
			? usage(`unknown flag: ${unknown}`, "unknown_flag")
			: usage(`unknown argument: ${unknown}`);
	if (!builtins.includes(builtin)) {
		return usage(`unknown built-in playbook '${builtin}'. Known built-in playbooks: ${known}`);
	}
	const destination = join(projectPlaybooksDir(process.cwd()), `${name}.md`);
	if (existsSync(destination)) return usage(`destination already exists: ${destination}`, "io");
	const source = join(builtinPlaybooksDir(), `${builtin}.md`);
	makeDirectorySync(dirname(destination));
	const sourceText = readFileSync(source, "utf8");
	const renamed = sourceText.replace(/^name:\s*[^\n]+$/mu, `name: ${name}`);
	writeFileSync(destination, renamed, { flag: "wx" });
	process.stdout.write(json ? `${JSON.stringify(jsonDocument({ path: destination }))}\n` : `${destination}\n`);
	return 0;
}
