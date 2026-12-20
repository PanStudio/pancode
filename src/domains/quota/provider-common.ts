// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isTimeoutError, timeoutAbortReason } from "../../core/timeout-reason.js";
import { isRecord } from "../../core/type-guards.js";
import { explicitAgentHome, interopUserHome, isPancodeHomeRelocated } from "../../core/xdg.js";
import {
	credentialFingerprint,
	parseRetryAfterSeconds,
	type QuotaProvider,
	type UsageSnapshot,
	type UsageWindow,
} from "./types.js";

export const DEFAULT_QUOTA_TIMEOUT_MS = 15_000;

const WINDOW_ORDER: Record<string, number> = { session: 0, weekly: 1 };

/** Sort usage windows with session first, weekly second, then alphabetically by label. */
export function sortUsageWindows(windows: UsageWindow[]): UsageWindow[] {
	return windows.sort((left, right) => {
		const order = (WINDOW_ORDER[left.key] ?? 2) - (WINDOW_ORDER[right.key] ?? 2);
		return order !== 0 ? order : left.label.localeCompare(right.label);
	});
}

/** Resolve an external CLI agent's credentials file under interop home rules, or null when excluded. */
export function interopCredentialsPath(envVar: string, homeDirName: string, fileName: string): string | null {
	const home = explicitAgentHome(envVar);
	if (home) return join(home, fileName);
	if (isPancodeHomeRelocated()) return null;
	const userHome = interopUserHome();
	return userHome === null ? null : join(userHome, homeDirName, fileName);
}

/** Shared `credentialScope` and `detect` methods for OAuth token-based quota providers. */
export function tokenCredentialMethods(
	providerId: string,
	readCredentials: () => Promise<{ accessToken: string } | null>,
): Pick<QuotaProvider, "credentialScope" | "detect"> {
	return {
		async credentialScope(): Promise<string | null> {
			const credentials = await readCredentials();
			return credentials === null ? null : credentialFingerprint(providerId, credentials.accessToken);
		},
		async detect(): Promise<boolean> {
			return (await readCredentials()) !== null;
		},
	};
}

type UsageJsonResult =
	| { ok: true; body: Record<string, unknown>; headers: Headers }
	| { ok: false; status: UsageSnapshot["status"]; message: string | null; retryAfterSeconds: number | null };

/**
 * Fetch a provider usage JSON object under a single timeout covering headers and body, mapping auth failures,
 * rate limits, HTTP errors, timeouts, and non-object responses to a uniform status outcome.
 */
export async function fetchUsageJson(
	url: string,
	headers: Record<string, string>,
	dependencies: { fetch: typeof globalThis.fetch; timeoutMs: number },
): Promise<UsageJsonResult> {
	const fail = (
		status: UsageSnapshot["status"],
		message: string | null,
		retryAfterSeconds: number | null = null,
	): UsageJsonResult => ({ ok: false, status, message, retryAfterSeconds });
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(timeoutAbortReason("quota usage fetch", dependencies.timeoutMs)),
		dependencies.timeoutMs,
	);
	try {
		let response: Response;
		try {
			response = await dependencies.fetch(url, { method: "GET", headers, signal: controller.signal });
		} catch (error) {
			return fail("error", describeError(error, dependencies.timeoutMs));
		}
		if (response.status === 401 || response.status === 403) {
			await discardBody(response);
			return fail("expired", null);
		}
		if (response.status === 429) {
			await discardBody(response);
			return fail("error", "HTTP 429", parseRetryAfterSeconds(response.headers.get("Retry-After")));
		}
		if (response.status !== 200) {
			await discardBody(response);
			return fail("error", `HTTP ${response.status}`);
		}
		let body: unknown;
		try {
			body = await untilAborted(response.json(), controller.signal);
		} catch {
			// Abort or malformed JSON body both report a failed usage read.
			return fail(
				"error",
				controller.signal.aborted ? `timeout after ${dependencies.timeoutMs}ms` : "Unexpected usage response",
			);
		}
		if (!isRecord(body)) return fail("error", "Unexpected usage response");
		return { ok: true, body, headers: response.headers };
	} finally {
		clearTimeout(timer);
	}
}

/** Snapshot builder bound to one provider's id, display name and clock. */
export function snapshotFactory(
	providerId: string,
	displayName: string,
	now: () => Date,
): (status: UsageSnapshot["status"], message: string | null, extra?: Partial<UsageSnapshot>) => UsageSnapshot {
	return (status, message, extra = {}) => ({
		providerId,
		displayName,
		status,
		windows: [],
		message,
		fetchedAt: now().toISOString(),
		...extra,
	});
}

/** Read and parse a JSON credentials file; a missing, unreadable or malformed file reads as null. */
export async function readJsonCredentials<T>(path: string, parse: (raw: unknown) => T | null): Promise<T | null> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return null;
	}
	try {
		return parse(JSON.parse(text));
	} catch {
		return null;
	}
}

/** Synchronous local-only sibling of `readJsonCredentials` for cache-only credential scope verification. */
export function readJsonCredentialsSync<T>(path: string, parse: (raw: unknown) => T | null): T | null {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return null;
	}
	try {
		return parse(JSON.parse(text));
	} catch {
		return null;
	}
}

/** Settle with `work`, or reject once `signal` aborts; a body read the abort outran is left to settle unobserved. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	work.catch(() => undefined);
	if (signal.aborted) return Promise.reject(new Error("aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => reject(new Error("aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

export function asNumber(value: unknown): number | null {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string") {
		const parsed = Number.parseFloat(value.trim());
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

export function asIsoString(value: unknown): string | null {
	if (typeof value !== "string" || value.trim().length === 0) return null;
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function describeError(error: unknown, timeoutMs: number): string {
	if (error instanceof Error) {
		return error.name === "AbortError" || isTimeoutError(error) ? `timeout after ${timeoutMs}ms` : error.message;
	}
	return String(error);
}

async function discardBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		return;
	}
}
