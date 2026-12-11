// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The verified remote hub index. `refreshRemoteIndex` fetches the three files
 * the hub-index workflow publishes to `gh-pages` under `/hub-index/`, verifies
 * the key certificate against the root keys this build ships with and the index
 * statement against the certificate, and only then replaces the kept copy in
 * `<stateDir>/hub-index/` and the sequences in `<stateDir>/hub-trust.json`. A
 * refused or unreachable refresh leaves both as they were, so the last
 * verified index and its revocations keep applying.
 */
import { existsSync, readFileSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { readSettings } from "../../core/config.js";
import { sha256Hex } from "../../core/hash.js";
import { type HubRevocation, parseHubRevocations } from "../../core/hub-revocations.js";
import { fsyncDirectory, safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { validateHubCatalog } from "../plugins/catalog.js";
import type { HubPackEntry } from "../plugins/hub-types.js";
import { HUB_INDEX_MAX_BYTES } from "../plugins/index.js";
import { HUB_ROOT_PUBLIC_KEYS } from "./hub-keys.js";
import {
	type HubKeyCertificate,
	type HubRefusalReason,
	verifyIndexStatement,
	verifyKeyCertificate,
} from "./hub-signature.js";

export const HUB_CERTIFICATE_ASSET = "signing.json";
export const HUB_ENVELOPE_ASSET = "index.envelope.json";
export const HUB_INDEX_ASSET = "index.yaml";
const HUB_ASSET_MAX_BYTES = HUB_INDEX_MAX_BYTES;
const HUB_ASSET_TIMEOUT_MS = 20_000;
/** `hub install`, `update` and `list` refresh first when the kept index is older than this. */
const HUB_INDEX_REFRESH_AGE_MS = 6 * 60 * 60 * 1000;

type HubTrustRefusalReason = HubRefusalReason | "sequence-reused" | "unreachable" | "bad-url" | "off";

interface HubTrustState {
	version: 1;
	indexSequence: number;
	certificateSequence: number;
	keyId: string;
	commit: string;
	generatedAt: string;
	expires: string;
	verifiedAt: string;
	indexSha256: string;
	revoked: HubRevocation[];
}

interface HubTrustRefusalRecord {
	at: string;
	url: string;
	reason: HubTrustRefusalReason;
	message: string;
	diagnostics?: ReadonlyArray<string>;
}

export type HubAssetFetch = (url: URL, limits: { maxBytes: number; timeoutMs: number }) => Promise<Uint8Array>;

interface HubTrustOptions {
	/** Base URL of the three assets; defaults to `integrations.hub.index`. */
	url?: string;
	rootKeys?: ReadonlyArray<string>;
	now?: () => Date;
	fetch?: HubAssetFetch;
	stateDir?: string;
}

type HubRefreshResult =
	| { ok: true; changed: boolean; state: HubTrustState }
	| {
			ok: false;
			reason: HubTrustRefusalReason;
			message: string;
			kept: HubTrustState | undefined;
			url?: string;
			httpStatus?: number;
	  };

function stateDirOf(options: { stateDir?: string }): string {
	return options.stateDir ?? pancodeStateDir();
}

function hubTrustStatePath(stateDir?: string): string {
	return path.join(stateDir ?? pancodeStateDir(), "hub-trust.json");
}

function hubIndexDir(stateDir?: string): string {
	return path.join(stateDir ?? pancodeStateDir(), "hub-index");
}

function refusalPath(stateDir: string): string {
	return path.join(hubIndexDir(stateDir), "last-refusal.json");
}

/** The configured base URL, "" when the remote index is off. */
export function configuredHubIndexUrl(): string {
	try {
		return readSettings().integrations.hub.index;
	} catch {
		return "";
	}
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** The base URL as a directory URL, or why it cannot be used. */
function checkHubIndexUrl(value: string): URL | string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return `not a URL: ${value}`;
	}
	if (url.username || url.password) return "the URL must not carry credentials";
	if (url.protocol === "http:" && !LOOPBACK.has(url.hostname))
		return "http:// is accepted only for 127.0.0.1, [::1] or localhost";
	if (!["https:", "http:", "file:"].includes(url.protocol)) return `unsupported scheme ${url.protocol}`;
	if (url.search || url.hash) return "the URL must not carry a query or fragment";
	if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
	return url;
}

async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number, name: string): Promise<Buffer> {
	if (body === null) return Buffer.alloc(0);
	const chunks: Buffer[] = [];
	let total = 0;
	const reader = body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new Error(`${name} is larger than ${maxBytes} bytes`);
		}
		chunks.push(Buffer.from(value));
	}
	return Buffer.concat(chunks);
}

class HubAssetHttpError extends Error {
	constructor(
		readonly status: number,
		readonly url: string,
	) {
		super(`${url} answered HTTP ${status}`);
	}
}

/** The default reader: a capped HTTPS (or loopback HTTP) GET, or a capped local file read. */
const defaultHubAssetFetch: HubAssetFetch = async (url, limits) => {
	if (url.protocol === "file:") {
		const file = fileURLToPath(url);
		if (statSync(file).size > limits.maxBytes) throw new Error(`${url.href} is larger than ${limits.maxBytes} bytes`);
		return readFileSync(file);
	}
	const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(limits.timeoutMs) });
	const final = new URL(response.url || url.href);
	if (final.protocol !== "https:" && !(final.protocol === "http:" && LOOPBACK.has(final.hostname)))
		throw new Error(`${url.href} redirected to ${final.protocol}//${final.host}`);
	if (!response.ok) throw new HubAssetHttpError(response.status, url.href);
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (declared > limits.maxBytes) throw new Error(`${url.href} is larger than ${limits.maxBytes} bytes`);
	return readCapped(response.body, limits.maxBytes, url.href);
};

const SHA256 = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;

function isTrustState(value: unknown): value is HubTrustState {
	if (!value || typeof value !== "object") return false;
	const state = value as Record<string, unknown>;
	return (
		state.version === 1 &&
		Number.isSafeInteger(state.indexSequence) &&
		Number.isSafeInteger(state.certificateSequence) &&
		typeof state.keyId === "string" &&
		typeof state.commit === "string" &&
		COMMIT.test(state.commit) &&
		typeof state.generatedAt === "string" &&
		typeof state.expires === "string" &&
		typeof state.verifiedAt === "string" &&
		typeof state.indexSha256 === "string" &&
		SHA256.test(state.indexSha256) &&
		Array.isArray(state.revoked)
	);
}

/** The kept verification, or undefined when none was ever accepted (or the file is damaged). */
export function readHubTrustState(stateDir?: string): HubTrustState | undefined {
	const file = hubTrustStatePath(stateDir);
	try {
		if (!existsSync(file)) return undefined;
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!isTrustState(parsed)) return undefined;
		return { ...parsed, revoked: parseHubRevocations(parsed.revoked) };
	} catch {
		return undefined;
	}
}

export function readHubTrustRefusal(stateDir?: string): HubTrustRefusalRecord | undefined {
	try {
		const file = refusalPath(stateDir ?? pancodeStateDir());
		if (!existsSync(file)) return undefined;
		const parsed = JSON.parse(readFileSync(file, "utf8")) as HubTrustRefusalRecord;
		return typeof parsed.reason === "string" && typeof parsed.at === "string" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** The certified key that signed the statement, as `verifyIndexStatement` picked it. */
function signingKeyId(envelope: Uint8Array, certificate: HubKeyCertificate, now: Date): string {
	try {
		const parsed = JSON.parse(Buffer.from(envelope).toString("utf8")) as { signatures?: { keyId?: unknown }[] };
		const revoked = new Set(certificate.revoked);
		for (const signature of parsed.signatures ?? []) {
			const key = certificate.keys.find((item) => item.keyId === signature.keyId);
			if (!key || revoked.has(key.keyId)) continue;
			const at = now.getTime();
			if (at >= Date.parse(key.notBefore) && at < Date.parse(key.notAfter)) return key.keyId;
		}
	} catch {
		// Unreachable after verification; the caller still has a valid statement.
	}
	return "unknown";
}

const MAX_REFUSAL_REFS = 4;
const MAX_REFUSAL_REASON_CHARS = 180;

function summarizeCatalogDiagnostics(diagnostics: ReadonlyArray<string>, detailPath: string): string {
	const clip = (text: string): string =>
		text.length <= MAX_REFUSAL_REASON_CHARS ? text : `${text.slice(0, MAX_REFUSAL_REASON_CHARS - 3)}...`;
	const rowPattern = /^The hub index row dropped \(([^)]+)\): (.+)$/u;
	const rowRefs: string[] = [];
	let firstRowReason: string | undefined;
	const other: string[] = [];
	for (const diagnostic of diagnostics) {
		const match = rowPattern.exec(diagnostic);
		if (match?.[1] && match[2]) {
			rowRefs.push(match[1]);
			firstRowReason ??= match[2];
		} else {
			other.push(diagnostic);
		}
	}
	const parts: string[] = [];
	if (rowRefs.length === 1 && firstRowReason) {
		parts.push(`1 row rejected (${rowRefs[0]}: ${clip(firstRowReason)})`);
	} else if (rowRefs.length > 1) {
		const sample = rowRefs.slice(0, MAX_REFUSAL_REFS).join(", ");
		const overflow = rowRefs.length > MAX_REFUSAL_REFS ? `, and ${rowRefs.length - MAX_REFUSAL_REFS} more` : "";
		const reason = firstRowReason ? `; e.g. ${clip(firstRowReason)}` : "";
		parts.push(`${rowRefs.length} rows rejected (${sample}${overflow}${reason})`);
	}
	if (other.length === 1 && other[0]) {
		parts.push(clip(other[0]));
	} else if (other.length > 1 && other[0]) {
		const label = rowRefs.length > 0 ? "other issues" : "issues";
		parts.push(`${other.length} ${label} (first: ${clip(other[0])})`);
	}
	const summary = parts.length > 0 ? parts.join("; ") : "catalog validation failed";
	return `index.yaml failed catalog validation: ${summary}; full list in ${detailPath}`;
}

function refuse(
	stateDir: string,
	url: string,
	reason: HubTrustRefusalReason,
	message: string,
	now: Date,
	extra: { httpStatus?: number; diagnostics?: ReadonlyArray<string> } = {},
): HubRefreshResult {
	const record: HubTrustRefusalRecord = {
		at: now.toISOString(),
		url,
		reason,
		message,
		...(extra.diagnostics && extra.diagnostics.length > 0 ? { diagnostics: extra.diagnostics } : {}),
	};
	try {
		safeResourceWrite(refusalPath(stateDir), `${JSON.stringify(record, null, 2)}\n`);
	} catch {
		// Status loses the note; the kept index is untouched either way.
	}
	return {
		ok: false,
		reason,
		message,
		kept: readHubTrustState(stateDir),
		...(url.length > 0 ? { url } : {}),
		...(extra.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
	};
}

/** Fetch, verify and keep the remote index. Never touches the kept copy unless every check passes. */
export async function refreshRemoteIndex(options: HubTrustOptions = {}): Promise<HubRefreshResult> {
	const stateDir = stateDirOf(options);
	const now = (options.now ?? (() => new Date()))();
	const base = options.url ?? configuredHubIndexUrl();
	if (base === "")
		return refuse(stateDir, base, "off", "integrations.hub.index is blank, so the remote index is off", now);
	const url = checkHubIndexUrl(base);
	if (typeof url === "string") return refuse(stateDir, base, "bad-url", `integrations.hub.index ${url}`, now);
	const rootKeys = options.rootKeys ?? HUB_ROOT_PUBLIC_KEYS;
	if (rootKeys.length === 0)
		return refuse(stateDir, url.href, "no-root-key", "this build has no hub root key, so no index verifies", now);
	const fetchAsset = options.fetch ?? defaultHubAssetFetch;
	const limits = { maxBytes: HUB_ASSET_MAX_BYTES, timeoutMs: HUB_ASSET_TIMEOUT_MS };
	const assets: Uint8Array[] = [];
	for (const name of [HUB_CERTIFICATE_ASSET, HUB_ENVELOPE_ASSET, HUB_INDEX_ASSET]) {
		try {
			const bytes = await fetchAsset(new URL(name, url), limits);
			if (bytes.byteLength > HUB_ASSET_MAX_BYTES) throw new Error(`${name} is larger than ${limits.maxBytes} bytes`);
			assets.push(bytes);
		} catch (err) {
			const httpStatus =
				err instanceof Error && "status" in err && typeof err.status === "number" ? err.status : undefined;
			return refuse(
				stateDir,
				url.href,
				"unreachable",
				`could not read ${name}: ${err instanceof Error ? err.message : String(err)}`,
				now,
				httpStatus !== undefined ? { httpStatus } : {},
			);
		}
	}
	const [certificateBytes, envelopeBytes, indexBytes] = assets as [Uint8Array, Uint8Array, Uint8Array];
	return withStateFileLockSync(hubTrustStatePath(stateDir), () => {
		const kept = readHubTrustState(stateDir);
		const certificate = verifyKeyCertificate({
			envelope: certificateBytes,
			rootKeys,
			minSequence: kept?.certificateSequence ?? 0,
		});
		if (!certificate.ok) return refuse(stateDir, url.href, certificate.reason, certificate.message, now);
		const statement = verifyIndexStatement({
			envelope: envelopeBytes,
			indexBytes,
			certificate: certificate.value,
			now,
			minSequence: kept?.indexSequence ?? 0,
		});
		if (!statement.ok) return refuse(stateDir, url.href, statement.reason, statement.message, now);
		if (kept && statement.value.sequence === kept.indexSequence && statement.value.indexSha256 !== kept.indexSha256)
			return refuse(
				stateDir,
				url.href,
				"sequence-reused",
				`index sequence ${kept.indexSequence} is already kept with sha256 ${kept.indexSha256}; ${statement.value.indexSha256} reuses it`,
				now,
			);
		let keptEntries: ReadonlyArray<{ kind: string; name: string; version?: string; sha256?: string }> | undefined;
		if (kept) {
			const keptBytes = readVerifiedIndexBytes(stateDir, kept.indexSha256);
			if (keptBytes) {
				try {
					const parsedKept = parseYaml(keptBytes.toString("utf8")) as { entries?: unknown } | null;
					if (Array.isArray(parsedKept?.entries)) {
						keptEntries = parsedKept.entries.filter(
							(entry): entry is { kind: string; name: string; version?: string; sha256?: string } =>
								!!entry &&
								typeof entry === "object" &&
								typeof (entry as { kind?: unknown }).kind === "string" &&
								typeof (entry as { name?: unknown }).name === "string",
						);
					}
				} catch {
					// Repair is allowed for the known digest; advancing to different bytes requires a verified baseline.
				}
			}
			if (keptEntries === undefined && statement.value.indexSha256 !== kept.indexSha256) {
				return refuse(
					stateDir,
					url.href,
					"malformed",
					`kept hub index at sequence ${kept.indexSequence} (${kept.indexSha256}) is missing or damaged; cannot verify version immutability before advancing to ${statement.value.indexSha256}`,
					now,
				);
			}
		}
		let revoked: HubRevocation[];
		try {
			const parsed = parseYaml(Buffer.from(indexBytes).toString("utf8")) as unknown;
			const validated = validateHubCatalog(parsed, HUB_INDEX_ASSET, {
				mode: "remote",
				bytes: indexBytes,
				...(kept
					? {
							baseline: {
								label: `kept sequence ${kept.indexSequence}`,
								revoked: kept.revoked,
								...(keptEntries ? { entries: keptEntries } : {}),
							},
						}
					: {}),
			});
			if (!validated.ok) {
				return refuse(
					stateDir,
					url.href,
					"malformed",
					summarizeCatalogDiagnostics(validated.diagnostics, refusalPath(stateDir)),
					now,
					{ diagnostics: validated.diagnostics },
				);
			}
			revoked = validated.revoked;
		} catch (err) {
			return refuse(
				stateDir,
				url.href,
				"malformed",
				`index.yaml is not a hub index: ${err instanceof Error ? err.message : String(err)}`,
				now,
			);
		}
		const state: HubTrustState = {
			version: 1,
			indexSequence: statement.value.sequence,
			certificateSequence: certificate.value.sequence,
			keyId: signingKeyId(envelopeBytes, certificate.value, now),
			commit: statement.value.commit,
			generatedAt: statement.value.generatedAt,
			expires: statement.value.expires,
			verifiedAt: now.toISOString(),
			indexSha256: statement.value.indexSha256,
			revoked,
		};
		const changed = kept?.indexSha256 !== state.indexSha256 || kept.certificateSequence !== state.certificateSequence;
		const dir = hubIndexDir(stateDir);
		const pendingRoot = path.join(dir, ".pending");
		const pendingGen = path.join(pendingRoot, state.indexSha256);
		const generationFiles: ReadonlyArray<readonly [string, Uint8Array]> = [
			[HUB_CERTIFICATE_ASSET, certificateBytes],
			[HUB_ENVELOPE_ASSET, envelopeBytes],
			[HUB_INDEX_ASSET, indexBytes],
		];
		const committedPending =
			kept?.indexSha256 === state.indexSha256 &&
			generationFiles.every(
				([name, bytes]) => readVerifiedFileBytes(path.join(pendingGen, name), sha256Hex(bytes)) !== undefined,
			);
		if (committedPending) {
			// Committed generation is immutable: promote directly, refresh hub-trust.json, then clean up .pending.
			for (const [name] of generationFiles) renameSync(path.join(pendingGen, name), path.join(dir, name));
			fsyncDirectory(dir);
			safeResourceWrite(hubTrustStatePath(stateDir), `${JSON.stringify(state, null, 2)}\n`);
			removePendingGen(pendingGen, pendingRoot);
			return { ok: true, changed, state };
		}
		const ownedPending = !existsSync(pendingGen);
		// Stage beside active files so a failed hub-trust.json write preserves the prior verified generation;
		// cleanup on failure removes only this attempt's generation directory and leaves .pending alone.
		try {
			for (const [name, bytes] of generationFiles) safeResourceWrite(path.join(pendingGen, name), bytes);
			safeResourceWrite(hubTrustStatePath(stateDir), `${JSON.stringify(state, null, 2)}\n`);
		} catch (err) {
			if (ownedPending) rmSync(pendingGen, { recursive: true, force: true });
			throw err;
		}
		for (const [name] of generationFiles) renameSync(path.join(pendingGen, name), path.join(dir, name));
		fsyncDirectory(dir);
		removePendingGen(pendingGen, pendingRoot);
		return { ok: true, changed, state };
	});
}

function removePendingGen(pendingGen: string, pendingRoot: string): void {
	rmSync(pendingGen, { recursive: true, force: true });
	try {
		rmdirSync(pendingRoot);
	} catch {
		// Keep .pending while another generation or writer has entries there.
	}
}

function readVerifiedFileBytes(filePath: string, expectedSha256: string): Buffer | undefined {
	try {
		const bytes = readFileSync(filePath);
		if (sha256Hex(bytes) === expectedSha256) return bytes;
	} catch {
		// Missing or unreadable candidate.
	}
	return undefined;
}

function readVerifiedIndexBytes(stateDir: string, expectedSha256: string): Buffer | undefined {
	const dir = hubIndexDir(stateDir);
	return (
		readVerifiedFileBytes(path.join(dir, HUB_INDEX_ASSET), expectedSha256) ??
		readVerifiedFileBytes(path.join(dir, ".pending", expectedSha256, HUB_INDEX_ASSET), expectedSha256)
	);
}

/** Whether `hub install`, `update` or `list` should refresh first. A refusal also counts as a recent attempt. */
function hubIndexNeedsRefresh(options: { now?: () => Date; stateDir?: string } = {}): boolean {
	const now = (options.now ?? (() => new Date()))().getTime();
	const stateDir = stateDirOf(options);
	const last = Math.max(
		Date.parse(readHubTrustState(stateDir)?.verifiedAt ?? "") || 0,
		Date.parse(readHubTrustRefusal(stateDir)?.at ?? "") || 0,
	);
	return now - last >= HUB_INDEX_REFRESH_AGE_MS;
}

/** One line naming the reason and the kept sequence. */
export function describeRefusal(result: Extract<HubRefreshResult, { ok: false }>): string {
	if (result.reason === "unreachable" && result.httpStatus === 404 && !result.kept) {
		const target = result.url ?? configuredHubIndexUrl();
		return `using the bundled hub index (remote index not published at ${target || "the configured URL"})`;
	}
	const kept = result.kept ? `keeping sequence ${result.kept.indexSequence}` : "no verified index kept";
	return `The hub index not refreshed (${result.reason}): ${result.message}; ${kept}`;
}

/**
 * Refresh when the kept index is stale. Returns the line to print on refusal; the command continues either way. A
 * build with no root key cannot verify a remote index, so it never tries: the bundled index is its expected state,
 * which `hub status` reports and `hub refresh` explains.
 */
export async function autoRefreshRemoteIndex(options: HubTrustOptions = {}): Promise<string | undefined> {
	const url = options.url ?? configuredHubIndexUrl();
	if (url === "" || (options.rootKeys ?? HUB_ROOT_PUBLIC_KEYS).length === 0 || !hubIndexNeedsRefresh(options))
		return undefined;
	const result = await refreshRemoteIndex({ ...options, url });
	return result.ok ? undefined : describeRefusal(result);
}

type RemoteIndexStatus = "off" | "none" | "expired" | "damaged" | "current";

/**
 * The rows of the kept remote index, offered only while the index is on, verified, intact and unexpired.
 * Relative first-party rows resolve against `packsRoot` (the installed package's `hub/`).
 */
export function remoteIndexRows(
	diagnostics: string[],
	options: { now?: () => Date; stateDir?: string; packsRoot: string; url?: string },
): { rows: HubPackEntry[]; status: RemoteIndexStatus; state?: HubTrustState } {
	if ((options.url ?? configuredHubIndexUrl()) === "") return { rows: [], status: "off" };
	const stateDir = stateDirOf(options);
	const state = readHubTrustState(stateDir);
	if (!state) return { rows: [], status: "none" };
	const now = (options.now ?? (() => new Date()))().getTime();
	if (!(now < Date.parse(state.expires))) {
		diagnostics.push(
			`The hub remote index expired at ${state.expires}; run pancode hub refresh. Installed packs keep loading.`,
		);
		return { rows: [], status: "expired", state };
	}
	const file = path.join(hubIndexDir(stateDir), HUB_INDEX_ASSET);
	const bytes = readVerifiedIndexBytes(stateDir, state.indexSha256);
	if (!bytes) {
		if (existsSync(file)) {
			diagnostics.push(`The hub remote index ${file} does not match its verified digest; run pancode hub refresh`);
		}
		return { rows: [], status: "damaged", state };
	}
	try {
		const validated = validateHubCatalog(parseYaml(bytes.toString("utf8")), file, {
			mode: "remote",
			packsRoot: options.packsRoot,
			bytes,
			baseline: { revoked: state.revoked, label: `verified sequence ${state.indexSequence}` },
		});
		if (!validated.ok) {
			diagnostics.push(...validated.diagnostics);
			return { rows: [], status: "damaged", state };
		}
		return { rows: validated.entries, status: "current", state };
	} catch (err) {
		diagnostics.push(`The hub remote index unreadable: ${err instanceof Error ? err.message : String(err)}`);
		return { rows: [], status: "damaged", state };
	}
}
