// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode config import`: read a portable settings YAML file or bundled preset
 * (`minimal`, `everyday`, `fleet`), validate against the allowlist and settings
 * schema, display a unified diff against current user settings, and apply to
 * XDG user settings only after explicit attended operator approval.
 *
 * Never silent: there is no `--yes` override. When no operator is attended,
 * import auto-denies in both default and yolo autonomy. When an operator is
 * attended, it still prompts in both default and yolo autonomy.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readSettings, settingsPath, settingsValuesEqual, updateSettings } from "../core/config.js";
import { getAtPath, setAtPath } from "../core/session-routing.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { StateFileLockTimeoutError } from "../core/state-file-lock.js";
import {
	BUNDLED_SETTINGS_PRESETS,
	diffPortableImport,
	parsePortableSettingsExport,
	resolveBundledPresetPath,
} from "./config-portable.js";
import { confirmAction } from "./lib/confirm.js";
import { EXIT_CODES } from "./lib/exit-codes.js";
import { parseCommandFlags } from "./lib/flags.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const IMPORT_PATH = ["config", "import"] as const;

interface TextSink {
	write(chunk: string): unknown;
}

export interface ConfigImportOptions {
	cwd?: string;
	/** Explicit operator attendance; defaults to stdin and stderr both being TTYs. */
	interactive?: boolean;
	/** Custom prompt reader for tests. */
	ask?: (prompt: string) => Promise<string>;
	stdout?: TextSink;
	stderr?: TextSink;
}

function describeError(error: unknown): string {
	if (error instanceof SettingsValidationError) {
		return error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
	}
	return error instanceof Error ? error.message : String(error);
}

function resolveImportSource(
	target: string,
	cwd: string,
): { file: string; label: string; kind: "preset" | "file" } | { notFound: string } {
	const bundled = resolveBundledPresetPath(target);
	if (bundled !== null) {
		return { file: bundled, label: `preset:${target}`, kind: "preset" };
	}
	const file = resolve(cwd, target);
	try {
		readFileSync(file, "utf8");
		return { file, label: file, kind: "file" };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return {
				notFound: `cannot find settings file or bundled preset '${target}' (bundled presets: ${BUNDLED_SETTINGS_PRESETS.join(", ")})`,
			};
		}
		throw error;
	}
}

export async function runConfigImportCommand(
	args: ReadonlyArray<string>,
	options: ConfigImportOptions = {},
): Promise<number> {
	const stdout = options.stdout ?? process.stdout;
	const stderr = options.stderr ?? process.stderr;
	const streams = { stdout, stderr };
	const cwd = options.cwd ?? process.cwd();
	const jsonAsked = args.includes("--json");
	const fail = (slug: ErrorSlug, message: string, code: number): number => {
		writeCliFailure({ path: IMPORT_PATH, slug, message, json: jsonAsked }, streams);
		return code;
	};
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
	});
	if (!parsed.ok) return fail(parsed.slug, parsed.message, EXIT_CODES.notStarted);
	if (parsed.positional.length !== 1) {
		return fail("usage", "expects one <file-or-preset>", EXIT_CODES.notStarted);
	}
	const target = parsed.positional[0] as string;
	const json = parsed.flags.json === true;

	let source: { file: string; label: string; kind: "preset" | "file" };
	let rawText: string;
	try {
		const resolved = resolveImportSource(target, cwd);
		if ("notFound" in resolved) return fail("not_found", resolved.notFound, EXIT_CODES.failed);
		source = resolved;
		rawText = readFileSync(source.file, "utf8");
	} catch (error) {
		return fail("io", describeError(error), EXIT_CODES.failed);
	}

	const checked = parsePortableSettingsExport(rawText);
	if (!checked.ok) {
		return fail("usage", `invalid portable settings export: ${checked.errors.join("; ")}`, EXIT_CODES.notStarted);
	}

	let current: ReturnType<typeof readSettings>;
	try {
		current = readSettings();
	} catch (error) {
		const slug: ErrorSlug = error instanceof SettingsValidationError ? "not_configured" : "io";
		return fail(slug, describeError(error), EXIT_CODES.failed);
	}

	let plan: ReturnType<typeof diffPortableImport>;
	try {
		plan = diffPortableImport(current, checked.document, checked.leafPaths);
	} catch (error) {
		return fail("usage", `imported settings are invalid: ${describeError(error)}`, EXIT_CODES.notStarted);
	}

	const userSettingsFile = settingsPath();
	if (plan.changedPaths.length === 0) {
		if (json) {
			writeJson(
				stdout,
				jsonDocument({
					name: checked.document.name,
					source: source.label,
					file: userSettingsFile,
					applied: false,
					changedCount: 0,
					changedPaths: [],
					diff: "",
				}),
			);
		} else {
			stdout.write(`No settings changed; '${checked.document.name}' already matches ${userSettingsFile}.\n`);
		}
		return EXIT_CODES.success;
	}

	// Show the unified diff before asking for approval; keep stdout clean for JSON callers.
	if (!json) {
		stdout.write(`Proposed import '${checked.document.name}' (${source.label}) -> ${userSettingsFile}:\n`);
		stdout.write(`${plan.unifiedDiff}\n`);
	} else {
		stderr.write(`${plan.unifiedDiff}\n`);
	}

	// Never silent: yes is always false, so unattended runs auto-deny in both default and yolo,
	// and attended runs always require explicit operator confirmation regardless of autonomy.
	const approval = await confirmAction({
		question: `Apply ${plan.changedPaths.length} setting change(s) from '${checked.document.name}' to ${userSettingsFile}?`,
		yes: false,
		...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
		...(options.ask !== undefined ? { ask: options.ask } : {}),
	});
	if (!approval.proceed) {
		const message =
			approval.slug === "confirmation_required"
				? "settings import requires an attended operator to approve the diff; no changes were written"
				: "settings import declined by operator; no changes were written";
		return fail(approval.slug, message, approval.exitCode);
	}

	const expectedBefore = new Map(plan.changedPaths.map((path) => [path, getAtPath(current, path)]));
	const incomingValues = new Map(plan.changedPaths.map((path) => [path, getAtPath(plan.candidate, path)]));

	try {
		updateSettings((fresh) => {
			for (const [path, beforeValue] of expectedBefore) {
				if (!settingsValuesEqual(getAtPath(fresh, path), beforeValue)) {
					throw new Error(`saved setting '${path}' changed during approval; review and retry the import`);
				}
			}
			for (const [path, nextValue] of incomingValues) {
				setAtPath(fresh, path, structuredClone(nextValue));
			}
			return fresh;
		});
	} catch (error) {
		const slug: ErrorSlug = error instanceof StateFileLockTimeoutError ? "busy" : "io";
		const code = error instanceof StateFileLockTimeoutError ? EXIT_CODES.notReady : EXIT_CODES.failed;
		return fail(slug, describeError(error), code);
	}

	if (json) {
		writeJson(
			stdout,
			jsonDocument({
				name: checked.document.name,
				source: source.label,
				file: userSettingsFile,
				applied: true,
				changedCount: plan.changedPaths.length,
				changedPaths: plan.changedPaths,
				diff: plan.unifiedDiff,
			}),
		);
	} else {
		stdout.write(
			`Applied ${plan.changedPaths.length} setting change(s) from '${checked.document.name}' to ${userSettingsFile}.\n`,
		);
	}
	return EXIT_CODES.success;
}
