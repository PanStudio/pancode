// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Quota adapter for the `antigravity` runtime.
 *
 * Antigravity's plan limits come from the installed CLI itself: `agy usage --json` (agy 1.5.22 and later) prints the
 * remaining fraction and reset time of each bucket for the sign-in agy holds. PanCode runs that command and reads its
 * output. It never opens agy's sign-in file (only its metadata, to tell one login from the next) and calls no Google
 * endpoint. `agy usage` takes no profile flag and reads `$HOME/.gemini/antigravity-cli`, so only a login kept in a
 * directory of that shape has a reading: agy's default, or an `ANTIGRAVITY_HOME` that ends the same way.
 */
import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { antigravityCertificateEnv } from "../../core/antigravity-profile.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { isRecord } from "../../core/type-guards.js";
import { findExecutableOnPath } from "../../lib/programs/resolve.js";
import { DEFAULT_QUOTA_TIMEOUT_MS, interopCredentialsPath, snapshotFactory } from "./provider-common.js";
import { credentialFingerprint, type QuotaProvider, type UsageSnapshot, type UsageWindow } from "./types.js";

export const ANTIGRAVITY_QUOTA_PROVIDER_ID = "antigravity";

const DISPLAY_NAME = "Antigravity";
const MAX_USAGE_OUTPUT_BYTES = 256 * 1024;
/** The windows agy names, with the length each states. */
const WINDOWS: Readonly<Record<string, { label: string; durationSeconds: number }>> = {
	"5h": { label: "5h", durationSeconds: 5 * 3600 },
	weekly: { label: "Weekly", durationSeconds: 7 * 24 * 3600 },
};

interface AntigravityQuotaOptions {
	/** agy's sign-in file; defaults to `antigravity-oauth-token` in `ANTIGRAVITY_HOME` or `~/.gemini/antigravity-cli`. */
	tokenPath?: string | null;
	/** Replace the `agy usage --json` run, which is how a check supplies its output. */
	runUsage?: (home: string) => Promise<{ exitCode: number | null; output: string }>;
	now?: () => Date;
}

/** The HOME under which `agy usage` finds the profile holding `tokenPath`, or null when no HOME leads to it. */
function usageHome(tokenPath: string): string | null {
	const profileDir = path.dirname(tokenPath);
	const geminiDir = path.dirname(profileDir);
	return path.basename(profileDir) === "antigravity-cli" && path.basename(geminiDir) === ".gemini"
		? path.dirname(geminiDir)
		: null;
}

/** The windows in `agy usage --json` output, or null when it is not a successful usage answer. */
function antigravityUsageWindows(output: string): UsageWindow[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(output.trim());
	} catch {
		return null;
	}
	const command = isRecord(parsed) && parsed.status === "SUCCESS" && isRecord(parsed.command) ? parsed.command : null;
	const groups = command !== null && isRecord(command.data) ? command.data.groups : null;
	if (!Array.isArray(groups)) return null;
	const windows: UsageWindow[] = [];
	for (const group of groups) {
		if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
		const scope = typeof group.name === "string" ? group.name.trim() : "";
		for (const bucket of group.buckets) {
			if (!isRecord(bucket) || typeof bucket.id !== "string") continue;
			const remaining = bucket.remaining_fraction;
			if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
			const window = typeof bucket.window === "string" ? WINDOWS[bucket.window] : undefined;
			const name = typeof bucket.name === "string" ? bucket.name.trim() : "";
			const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
			windows.push({
				key: bucket.id,
				label: window?.label ?? (name || "Quota"),
				usedPct: Math.min(100, Math.max(0, (1 - remaining) * 100)),
				// An untouched bucket reports the Unix epoch: its window has not started.
				resetsAt: reset > 0 ? new Date(reset).toISOString() : null,
				...(scope ? { scope } : {}),
				...(window ? { durationSeconds: window.durationSeconds } : {}),
			});
		}
	}
	return windows;
}

/** Build the read-only `antigravity` quota adapter. */
export function createAntigravityQuotaProvider(options: AntigravityQuotaOptions = {}): QuotaProvider {
	const tokenPath =
		options.tokenPath !== undefined
			? options.tokenPath
			: interopCredentialsPath("ANTIGRAVITY_HOME", path.join(".gemini", "antigravity-cli"), "antigravity-oauth-token");
	const home = tokenPath === null ? null : usageHome(tokenPath);
	const runUsage =
		options.runUsage ??
		(async (usageHomeDir: string) => {
			const binary = findExecutableOnPath("agy");
			if (binary === null) return { exitCode: null, output: "" };
			const result = await runCommandVector(binary, ["usage", "--json"], {
				cwd: usageHomeDir,
				workspaceRoot: usageHomeDir,
				// The allowlisted base keeps ambient Google and Gemini keys out, so agy answers for its own sign-in.
				env: { HOME: usageHomeDir, AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...antigravityCertificateEnv({}, process.env) },
				timeoutMs: DEFAULT_QUOTA_TIMEOUT_MS,
				maxOutputBytes: MAX_USAGE_OUTPUT_BYTES,
			});
			return {
				exitCode: result.timedOut || result.outputCapped ? null : result.exitCode,
				output: `${result.stdout}\n${result.stderr}`,
			};
		});
	const snapshot = snapshotFactory(ANTIGRAVITY_QUOTA_PROVIDER_ID, DISPLAY_NAME, options.now ?? (() => new Date()));
	/** Shared stat-metadata fingerprint formatter so sync and async scopes agree byte-for-byte. */
	const tokenStatScope = (info: { isFile(): boolean; mtimeMs: number; size: number } | null): string | null =>
		tokenPath !== null && info?.isFile()
			? credentialFingerprint(ANTIGRAVITY_QUOTA_PROVIDER_ID, `${tokenPath}\0${info.mtimeMs}\0${info.size}`)
			: null;
	/** Local-only stat identity for cache-only route checks without async I/O. */
	const localCredentialScope = (): string | null => {
		if (tokenPath === null || home === null) return null;
		try {
			return tokenStatScope(statSync(tokenPath));
		} catch {
			return null;
		}
	};
	/** The sign-in file's identity from metadata alone; a new sign-in or a refresh rewrites the file and changes it. */
	const credentialScope = async (): Promise<string | null> => {
		if (tokenPath === null || home === null) return null;
		return tokenStatScope(await stat(tokenPath).catch(() => null));
	};

	return {
		id: ANTIGRAVITY_QUOTA_PROVIDER_ID,
		displayName: DISPLAY_NAME,
		localCredentialScope,
		credentialScope,
		async detect(): Promise<boolean> {
			return (await credentialScope()) !== null;
		},
		async fetch(): Promise<UsageSnapshot> {
			if (home === null || (await credentialScope()) === null) {
				return snapshot("no_credentials", "No Antigravity sign-in found");
			}
			const { exitCode, output } = await runUsage(home);
			const windows = exitCode === 0 ? antigravityUsageWindows(output) : null;
			if (windows !== null && windows.length > 0) return snapshot("ok", null, { windows });
			// agy before 1.5.22 answers `unexpected argument "usage"` and exits 2 without starting anything.
			if (/\bunknown (?:sub)?command\b|\bunexpected argument\b/i.test(output)) {
				return snapshot("error", "Update the Antigravity CLI (agy) to 1.5.22 or later to see plan limits");
			}
			if (/\bsign in\b|\blog ?in\b|\bunauthenticated\b/i.test(output)) {
				return snapshot("expired", "Antigravity sign-in ended; sign in again with: agy acp --login");
			}
			return snapshot("error", "Could not read Antigravity plan limits from `agy usage --json`");
		},
	};
}
