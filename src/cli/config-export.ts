// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode config export`: serialize the allowlisted portable leaves of the
 * user's settings to a named YAML document on stdout or `--out <file>`.
 */
import { resolve } from "node:path";
import { readSettings } from "../core/config.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { buildPortableSettingsExport, PORTABLE_SETTING_LEAVES, renderPortableSettingsYaml } from "./config-portable.js";
import { EXIT_CODES } from "./lib/exit-codes.js";
import { parseCommandFlags } from "./lib/flags.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const EXPORT_PATH = ["config", "export"] as const;
const DEFAULT_EXPORT_NAME = "user";
const DEFAULT_EXPORT_DESCRIPTION = "Exported portable PanCode settings.";

interface TextSink {
	write(chunk: string): unknown;
}

export interface ConfigExportOptions {
	cwd?: string;
	stdout?: TextSink;
	stderr?: TextSink;
}

function describeError(error: unknown): string {
	if (error instanceof SettingsValidationError) {
		return error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
	}
	return error instanceof Error ? error.message : String(error);
}

export function runConfigExportCommand(args: ReadonlyArray<string>, options: ConfigExportOptions = {}): number {
	const stdout = options.stdout ?? process.stdout;
	const stderr = options.stderr ?? process.stderr;
	const streams = { stdout, stderr };
	const cwd = options.cwd ?? process.cwd();
	const jsonAsked = args.includes("--json");
	const fail = (slug: ErrorSlug, message: string, code: number): number => {
		writeCliFailure({ path: EXPORT_PATH, slug, message, json: jsonAsked }, streams);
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
	const json = parsed.flags.json === true;
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readSettings();
	} catch (error) {
		const slug: ErrorSlug = error instanceof SettingsValidationError ? "not_configured" : "io";
		return fail(slug, describeError(error), EXIT_CODES.failed);
	}
	let exported: ReturnType<typeof buildPortableSettingsExport>;
	try {
		exported = buildPortableSettingsExport(settings, {
			name: parsed.flags.name ?? DEFAULT_EXPORT_NAME,
			description: parsed.flags.description ?? DEFAULT_EXPORT_DESCRIPTION,
		});
	} catch (error) {
		return fail("usage", describeError(error), EXIT_CODES.notStarted);
	}
	const yaml = renderPortableSettingsYaml(exported);
	const outFlag = parsed.flags.out;
	if (outFlag !== undefined && outFlag !== "-") {
		const targetFile = resolve(cwd, outFlag);
		try {
			safeResourceWrite(targetFile, yaml, { encoding: "utf8", mode: 0o644 });
		} catch (error) {
			return fail("io", describeError(error), EXIT_CODES.failed);
		}
		if (json) {
			writeJson(
				stdout,
				jsonDocument({
					name: exported.name,
					description: exported.description,
					pancodeVersion: exported.pancodeVersion,
					file: targetFile,
					allowlistCount: PORTABLE_SETTING_LEAVES.size,
				}),
			);
		} else {
			stdout.write(`Exported portable settings '${exported.name}' to ${targetFile}.\n`);
		}
		return EXIT_CODES.success;
	}
	if (json) {
		writeJson(
			stdout,
			jsonDocument({
				name: exported.name,
				description: exported.description,
				pancodeVersion: exported.pancodeVersion,
				settings: exported.settings,
				yaml,
			}),
		);
	} else {
		stdout.write(yaml);
	}
	return EXIT_CODES.success;
}
