// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode config export`: serialize the allowlisted portable leaves of the
 * user's settings to a named YAML document on stdout or `--out <file>`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { readSettings, settingsPath } from "../core/config.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { isRecord } from "../core/type-guards.js";
import { renderYamlPreservingLayout } from "../core/yaml-preserve.js";
import {
	buildPortableSettingsExport,
	describeSettingsError,
	listOmittedRawSettingKeys,
	PORTABLE_SETTING_LEAVES,
	type TextSink,
} from "./config-portable.js";
import { parseCommandFlags } from "./lib/flags.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const EXPORT_PATH = ["config", "export"] as const;

export interface ConfigExportOptions {
	cwd?: string;
	stdout?: TextSink;
	stderr?: TextSink;
}

export function runConfigExportCommand(args: ReadonlyArray<string>, options: ConfigExportOptions = {}): number {
	const stdout = options.stdout ?? process.stdout;
	const stderr = options.stderr ?? process.stderr;
	const jsonAsked = args.includes("--json");
	const fail = (slug: ErrorSlug, message: string, code: number): number => {
		writeCliFailure({ path: EXPORT_PATH, slug, message, json: jsonAsked }, { stdout, stderr });
		return code;
	};
	const parsed = parseCommandFlags(args, {
		name: { kind: "value" },
		description: { kind: "value", freeText: true },
		out: { kind: "value", short: "o" },
		json: { kind: "boolean" },
	});
	if (!parsed.ok) return fail(parsed.slug, parsed.message, EXIT_CODES.notStarted);
	if (parsed.positional.length > 0) {
		return fail("usage", `unexpected argument: ${parsed.positional[0]}`, EXIT_CODES.notStarted);
	}
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readSettings();
	} catch (error) {
		return fail(
			error instanceof SettingsValidationError ? "not_configured" : "io",
			describeSettingsError(error),
			EXIT_CODES.failed,
		);
	}
	let exported: ReturnType<typeof buildPortableSettingsExport>;
	try {
		exported = buildPortableSettingsExport(settings, {
			name: parsed.flags.name ?? "user",
			description: parsed.flags.description ?? "Exported portable PanCode settings.",
		});
	} catch (error) {
		return fail("usage", describeSettingsError(error), EXIT_CODES.notStarted);
	}
	let rawSettings: Record<string, unknown> | null = null;
	try {
		const rawDoc = parseYaml(readFileSync(settingsPath(), "utf8"));
		if (isRecord(rawDoc)) rawSettings = rawDoc;
	} catch {
		rawSettings = null;
	}
	const omittedKeys = listOmittedRawSettingKeys(rawSettings, exported.settings);
	const omittedHeader = omittedKeys.length > 0 ? `# Omitted machine-bound keys: ${omittedKeys.join(", ")}\n` : "";
	const yaml = `${omittedHeader}${renderYamlPreservingLayout(null, exported)}`;
	const json = parsed.flags.json === true;
	const meta = {
		name: exported.name,
		description: exported.description,
		pancodeVersion: exported.pancodeVersion,
		...(omittedKeys.length > 0 ? { omittedKeys } : {}),
	};
	if (parsed.flags.out !== undefined && parsed.flags.out !== "-") {
		const targetFile = resolve(options.cwd ?? process.cwd(), parsed.flags.out);
		try {
			safeResourceWrite(targetFile, yaml, { encoding: "utf8", mode: 0o644 });
		} catch (error) {
			return fail("io", describeSettingsError(error), EXIT_CODES.failed);
		}
		if (json)
			writeJson(stdout, jsonDocument({ ...meta, file: targetFile, allowlistCount: PORTABLE_SETTING_LEAVES.size }));
		else {
			const omittedNote = omittedKeys.length > 0 ? ` Omitted machine-bound keys: ${omittedKeys.join(", ")}.` : "";
			stdout.write(`Exported portable settings '${exported.name}' to ${targetFile}.${omittedNote}\n`);
		}
		return EXIT_CODES.success;
	}
	if (json) writeJson(stdout, jsonDocument({ ...meta, settings: exported.settings, yaml }));
	else stdout.write(yaml);
	return EXIT_CODES.success;
}
