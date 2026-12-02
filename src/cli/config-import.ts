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
import chalk from "chalk";
import { parse as parseYaml } from "yaml";
import { readSettings, settingsPath, settingsValuesEqual, updateSettings } from "../core/config.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import { getAtPath, setAtPath } from "../core/session-routing.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { StateFileLockTimeoutError } from "../core/state-file-lock.js";
import { isRecord } from "../core/type-guards.js";
import {
	BUNDLED_SETTINGS_PRESETS,
	describeSettingsError,
	diffPortableImport,
	parsePortableSettingsExport,
	resolveBundledPresetPath,
	type SafetyLoosening,
	type TextSink,
} from "./config-portable.js";
import { confirmAction } from "./lib/confirm.js";
import { parseCommandFlags } from "./lib/flags.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";

const IMPORT_PATH = ["config", "import"] as const;

export interface ConfigImportOptions {
	cwd?: string;
	/** Explicit operator attendance; defaults to stdin and stderr both being TTYs. */
	interactive?: boolean;
	/** Custom prompt reader for tests. */
	ask?: (prompt: string) => Promise<string>;
	stdout?: TextSink;
	stderr?: TextSink;
}

function resolveImportSource(target: string, cwd: string): { label: string; rawText: string } | { notFound: string } {
	const bundled = resolveBundledPresetPath(target);
	if (bundled !== null) return { label: `preset:${target}`, rawText: readFileSync(bundled, "utf8") };
	const file = resolve(cwd, target);
	try {
		return { label: file, rawText: readFileSync(file, "utf8") };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return {
				notFound: `cannot find settings file or bundled preset '${target}' (bundled presets: ${BUNDLED_SETTINGS_PRESETS.join(", ")})`,
			};
		}
		throw error;
	}
}

function formatSafetyLooseningCallout(loosenings: ReadonlyArray<SafetyLoosening>, colorize: boolean): string {
	if (loosenings.length === 0) return "";
	const header = "SAFETY WARNING: this profile loosens safety settings";
	const lines = loosenings.map((entry) => `  - ${entry.summary}`);
	if (!colorize) return `\n!! ${header}\n${lines.join("\n")}\n\n`;
	return `\n${chalk.bgYellow.black.bold(` ${header} `)}\n${lines.map((line) => chalk.yellow(line)).join("\n")}\n\n`;
}

export async function runConfigImportCommand(
	args: ReadonlyArray<string>,
	options: ConfigImportOptions = {},
): Promise<number> {
	const stdout = options.stdout ?? process.stdout;
	const stderr = options.stderr ?? process.stderr;
	const jsonAsked = args.includes("--json");
	const fail = (slug: ErrorSlug, message: string, code: number): number => {
		writeCliFailure({ path: IMPORT_PATH, slug, message, json: jsonAsked }, { stdout, stderr });
		return code;
	};
	const parsed = parseCommandFlags(args, { json: { kind: "boolean" } });
	if (!parsed.ok) return fail(parsed.slug, parsed.message, EXIT_CODES.notStarted);
	if (parsed.positional.length !== 1) return fail("usage", "expects one <file-or-preset>", EXIT_CODES.notStarted);

	let source: { label: string; rawText: string };
	try {
		const resolved = resolveImportSource(parsed.positional[0] as string, options.cwd ?? process.cwd());
		if ("notFound" in resolved) return fail("not_found", resolved.notFound, EXIT_CODES.failed);
		source = resolved;
	} catch (error) {
		return fail("io", describeSettingsError(error), EXIT_CODES.failed);
	}

	const checked = parsePortableSettingsExport(source.rawText);
	if (!checked.ok) {
		return fail("usage", `invalid portable settings export: ${checked.errors.join("; ")}`, EXIT_CODES.notStarted);
	}

	let current: ReturnType<typeof readSettings>;
	try {
		current = readSettings();
	} catch (error) {
		return fail(
			error instanceof SettingsValidationError ? "not_configured" : "io",
			describeSettingsError(error),
			EXIT_CODES.failed,
		);
	}

	let rawCurrent: Record<string, unknown> | null = null;
	try {
		const rawDoc = parseYaml(readFileSync(settingsPath(), "utf8"));
		if (isRecord(rawDoc)) rawCurrent = rawDoc;
	} catch {
		rawCurrent = null;
	}

	let plan: ReturnType<typeof diffPortableImport>;
	try {
		plan = diffPortableImport(current, checked.document, checked.leafPaths, rawCurrent);
	} catch (error) {
		return fail("usage", `imported settings are invalid: ${describeSettingsError(error)}`, EXIT_CODES.notStarted);
	}

	const json = parsed.flags.json === true;
	const userSettingsFile = settingsPath();
	const emitOutcome = (applied: boolean, text: string): number => {
		if (json) {
			writeJson(
				stdout,
				jsonDocument({
					name: checked.document.name,
					source: source.label,
					file: userSettingsFile,
					applied,
					changedCount: plan.changedPaths.length,
					changedPaths: plan.changedPaths,
					safetyLoosenings: plan.safetyLoosenings,
					diff: plan.unifiedDiff,
				}),
			);
		} else {
			stdout.write(text);
		}
		return EXIT_CODES.success;
	};

	if (plan.changedPaths.length === 0) {
		return emitOutcome(false, `No settings changed; '${checked.document.name}' already matches ${userSettingsFile}.\n`);
	}

	// Show any safety-loosening callout above the unified diff; keep stdout clean for JSON callers.
	if (json) {
		const callout = formatSafetyLooseningCallout(plan.safetyLoosenings, false);
		stderr.write(`${callout}${plan.unifiedDiff}\n`);
	} else {
		const callout = formatSafetyLooseningCallout(plan.safetyLoosenings, chalk.level > 0);
		stdout.write(
			`Proposed import '${checked.document.name}' (${source.label}) -> ${userSettingsFile}:\n${callout}${plan.unifiedDiff}\n`,
		);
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
		return fail(
			approval.slug,
			approval.slug === "confirmation_required"
				? "settings import requires an attended operator to approve the diff; no changes were written"
				: "settings import declined by operator; no changes were written",
			approval.exitCode,
		);
	}

	try {
		updateSettings((fresh) => {
			for (const path of plan.changedPaths) {
				if (!settingsValuesEqual(getAtPath(fresh, path), getAtPath(current, path))) {
					throw new Error(`saved setting '${path}' changed during approval; review and retry the import`);
				}
			}
			for (const path of plan.changedPaths) {
				setAtPath(fresh, path, structuredClone(getAtPath(plan.candidate, path)));
			}
			return fresh;
		});
	} catch (error) {
		const lockTimeout = error instanceof StateFileLockTimeoutError;
		return fail(
			lockTimeout ? "busy" : "io",
			describeSettingsError(error),
			lockTimeout ? EXIT_CODES.notReady : EXIT_CODES.failed,
		);
	}

	return emitOutcome(
		true,
		`Applied ${plan.changedPaths.length} setting change(s) from '${checked.document.name}' to ${userSettingsFile}.\n`,
	);
}
