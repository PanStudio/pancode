// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { shellJoin } from "../../core/shell-quote.js";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * Shell-quoted command vector for a `run_script` tool call, or null when it lacks an interpreter or script.
 * Prepends any `env` `K=V` assignments before the interpreter so golden/snapshot update env vars are judged
 * identically to the equivalent bash command.
 */
export function runScriptCommand(args: Record<string, unknown> | undefined): string | null {
	if (args === undefined) return null;
	const interpreter = typeof args.interpreter === "string" ? args.interpreter.trim() : "";
	const script = typeof args.script === "string" ? args.script.trim() : "";
	if (interpreter.length === 0 || script.length === 0) return null;
	const envWords: string[] = [];
	if (typeof args.env === "object" && args.env !== null && !Array.isArray(args.env)) {
		for (const [key, value] of Object.entries(args.env)) {
			if (ENV_NAME.test(key) && typeof value === "string") {
				envWords.push(`${key}=${shellJoin([value])}`);
			}
		}
	}
	const interpreterArgs = Array.isArray(args.interpreter_args)
		? args.interpreter_args.filter((item): item is string => typeof item === "string")
		: [];
	const scriptArgs = Array.isArray(args.args)
		? args.args.filter((item): item is string => typeof item === "string")
		: [];
	const command = shellJoin([interpreter, ...interpreterArgs, script, ...scriptArgs]);
	return envWords.length > 0 ? `${envWords.join(" ")} ${command}` : command;
}
