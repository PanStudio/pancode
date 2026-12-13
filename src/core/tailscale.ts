// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve, win32 } from "node:path";
import { runCommandVector } from "./safe-exec.js";
import { wslKind } from "./sandbox/availability.js";
import { isRecord } from "./type-guards.js";

const WSL_WINDOWS_TAILSCALE = [
	"/mnt/c/Program Files/Tailscale/tailscale.exe",
	"/mnt/c/Program Files (x86)/Tailscale/tailscale.exe",
] as const;

const MACOS_TAILSCALE_BUNDLES = [
	"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
	"Applications/Tailscale.app/Contents/MacOS/Tailscale",
] as const;

const DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const OPERATOR_ERROR_RE =
	/access denied|serve config denied|--operator|permission denied|operation not permitted|must be root|requires root/iu;
const HTTPS_OFF_RE = /https is not enabled|enable https|certdomains|magicdns|certificate/iu;
const DAEMON_UNREACHABLE_RE =
	/failed to connect to local tailscaled|tailscaled\.sock|tailscaled is not running|is tailscale running/iu;
const NEEDS_LOGIN_RE = /logged out|needslogin|not logged in/iu;
const STOPPED_RE = /\bstopped\b/iu;
const SIGNED_OUT_RE =
	/logged out|needslogin|not logged in|failed to connect to local tailscaled|tailscaled\.sock|tailscaled is not running|is tailscale running|\bstopped\b/iu;
const PHONE_OS_RE = /^(?:android|ios)$/iu;
const MAX_TAILSCALE_TEXT_CHARS = 128;
const ESC_CHAR = String.fromCharCode(27);
const BEL_CHAR = String.fromCharCode(7);
const DCS_C1_CHAR = String.fromCharCode(0x90);
const SOS_C1_CHAR = String.fromCharCode(0x98);
const CSI_C1_CHAR = String.fromCharCode(0x9b);
const ST_C1_CHAR = String.fromCharCode(0x9c);
const OSC_C1_CHAR = String.fromCharCode(0x9d);
const PM_C1_CHAR = String.fromCharCode(0x9e);
const APC_C1_CHAR = String.fromCharCode(0x9f);
// Built through the constructor so no control character appears in a regex literal.
const OSC_ESCAPE_RE = new RegExp(
	`(?:${ESC_CHAR}\\]|${OSC_C1_CHAR})[\\s\\S]*?(?:${BEL_CHAR}|${ESC_CHAR}\\\\|${ST_C1_CHAR}|$)`,
	"gu",
);
const STRING_ESCAPE_RE = new RegExp(
	`(?:${ESC_CHAR}[PX^_]|[${DCS_C1_CHAR}${SOS_C1_CHAR}${PM_C1_CHAR}${APC_C1_CHAR}])[\\s\\S]*?(?:${ESC_CHAR}\\\\|${ST_C1_CHAR}|$)`,
	"gu",
);
const CSI_ESCAPE_RE = new RegExp(`(?:${ESC_CHAR}\\[|${CSI_C1_CHAR})[0-9:;<=>?]*[\\x20-\\x2f]*[@-~]`, "gu");
const ESC_SEQUENCE_RE = new RegExp(`${ESC_CHAR}[\\x20-\\x2f]*[\\x30-\\x7e]`, "gu");

export type TailscaleFailureCode =
	| "missing"
	| "signed_out"
	| "https_off"
	| "operator_required"
	| "ports_busy"
	| "invalid";

export interface TailscaleStatus {
	executable: string;
	dnsName: string;
	ownerLogin: string;
	httpsEnabled: boolean;
	ownPhone: boolean;
}

export type TailscaleStatusResult =
	| { ok: true; status: TailscaleStatus }
	| { ok: false; code: TailscaleFailureCode; reason: string };

export type TailscaleServePortResult =
	| { ok: true; port: 443 | 8443 }
	| { ok: false; code: "operator_required" | "ports_busy" | "signed_out" | "invalid"; reason: string };

export interface TailscalePeerRecord {
	readonly id: string;
	readonly publicKey: string;
	readonly hostName: string | null;
	readonly dnsName: string | null;
	readonly tailscaleIps: readonly string[];
	readonly os: string | null;
	readonly online: boolean | null;
	readonly userId: string | null;
	readonly tagged: boolean;
	readonly shareeNode: boolean;
}

export interface TailscalePeerSnapshot {
	readonly executable: string;
	readonly tailnetName: string | null;
	readonly ownerLogin: string | null;
	readonly self: TailscalePeerRecord;
	readonly peers: readonly TailscalePeerRecord[];
}

export type TailscalePeerSnapshotResult =
	| { readonly ok: true; readonly snapshot: TailscalePeerSnapshot }
	| {
			readonly ok: false;
			readonly code: "missing" | "signed_out" | "unavailable" | "invalid";
			readonly reason: string;
	  };

export interface ReadTailscalePeerSnapshotOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

function isExecutable(candidate: string, platform: NodeJS.Platform, exists?: (path: string) => boolean): boolean {
	if (exists) return exists(candidate);
	try {
		const info = statSync(candidate);
		if (!info.isFile()) return false;
		// Windows binaries accessed natively or through WSL interop do not rely on POSIX execute bits.
		if (platform === "win32" || candidate.toLowerCase().endsWith(".exe")) return true;
		accessSync(candidate, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Find the Tailscale CLI on PATH, in the macOS app bundle, or through Windows/WSL paths. */
function findTailscaleExecutable(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	exists?: (path: string) => boolean,
): string | null {
	const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
	const names = platform === "win32" ? ["tailscale.exe", "tailscale"] : ["tailscale"];
	for (const dir of dirs) {
		if ((!isAbsolute(dir) && !(platform === "win32" && win32.isAbsolute(dir))) || resolve(dir) === process.cwd())
			continue;
		for (const name of names) {
			const candidate = join(dir, name);
			if (isExecutable(candidate, platform, exists)) return candidate;
		}
	}
	if (platform === "darwin") {
		const home = env.HOME || homedir();
		const candidates = [MACOS_TAILSCALE_BUNDLES[0], join(home, MACOS_TAILSCALE_BUNDLES[1])];
		for (const candidate of candidates) {
			if (isExecutable(candidate, platform, exists)) return candidate;
		}
	}
	if (platform === "win32") {
		const candidates = [
			win32.join(env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe"),
			win32.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Tailscale", "tailscale.exe"),
		];
		for (const candidate of candidates) {
			if (isExecutable(candidate, platform, exists)) return candidate;
		}
	}
	// A systemd service has none of the WSL variables a terminal gets, so the kernel answers (#7).
	if (platform === "linux" && wslKind() !== null) {
		for (const candidate of WSL_WINDOWS_TAILSCALE) {
			if ((exists ?? existsSync)(candidate) && isExecutable(candidate, platform, exists)) return candidate;
		}
	}
	return null;
}

function cleanTailscaleText(raw: unknown, maxChars: number | null = MAX_TAILSCALE_TEXT_CHARS): string | null {
	if (typeof raw !== "string") return null;
	const cleaned = raw
		.replace(OSC_ESCAPE_RE, "")
		.replace(STRING_ESCAPE_RE, "")
		.replace(CSI_ESCAPE_RE, "")
		.replace(ESC_SEQUENCE_RE, "")
		.replace(/[\p{Cc}\p{Cf}]/gu, "")
		.trim();
	const capped = maxChars === null ? cleaned : Array.from(cleaned).slice(0, maxChars).join("").trim();
	return capped.length > 0 ? capped : null;
}

function normalizeDnsName(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const clean = raw.trim().replace(/\.$/u, "").toLowerCase();
	if (!clean || clean.length > 253 || !DNS_NAME_RE.test(clean)) return null;
	return clean;
}

function normalizeUserId(raw: unknown): string | null {
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		return trimmed.length > 0 && trimmed !== "0" ? trimmed : null;
	}
	if (typeof raw === "number" && Number.isSafeInteger(raw) && raw !== 0) {
		return String(raw);
	}
	return null;
}

function hasPeerTags(raw: unknown): boolean {
	return raw !== undefined && raw !== null && (!Array.isArray(raw) || raw.length > 0);
}

function tailscaleNotInstalledReason(platform: NodeJS.Platform): string {
	if (platform === "linux") {
		return "Tailscale is not installed on this computer; install it with: curl -fsSL https://tailscale.com/install.sh | sh, then run: sudo tailscale up";
	}
	return "Tailscale is not installed on this computer; install it from https://tailscale.com/download";
}

function tailscaleBackendStateReason(backendState: unknown): string {
	if (backendState === "NeedsLogin" || backendState === "NoState") {
		return "Tailscale is signed out; run: sudo tailscale up and open the login URL Tailscale prints on any device.";
	}
	if (backendState === "Stopped") {
		return "Tailscale is turned off; run: sudo tailscale up";
	}
	return "Tailscale is signed out or not running on this computer; run: sudo tailscale up";
}

function extractTailscaleBackendState(stdout: string): string | null {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return isRecord(parsed) && typeof parsed.BackendState === "string" ? parsed.BackendState : null;
	} catch {
		return null;
	}
}

function tailscaleCliFailureReason(stderr: string, stdout = ""): string {
	const combined = `${stderr}\n${stdout}`;
	if (DAEMON_UNREACHABLE_RE.test(combined)) {
		return "The Tailscale service is not running; on Linux start it with: sudo systemctl enable --now tailscaled";
	}
	const backendState = extractTailscaleBackendState(stdout);
	if (backendState !== null && backendState !== "Running") {
		return tailscaleBackendStateReason(backendState);
	}
	if (NEEDS_LOGIN_RE.test(combined)) {
		return "Tailscale is signed out; run: sudo tailscale up and open the login URL Tailscale prints on any device.";
	}
	if (STOPPED_RE.test(combined)) {
		return "Tailscale is turned off; run: sudo tailscale up";
	}
	return "Tailscale is signed out or not running on this computer; run: sudo tailscale up";
}

/** Parse `tailscale status --json` into this computer's tailnet name, owner login and HTTPS readiness. */
function parseTailscaleStatus(raw: string, executable: string): TailscaleStatusResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {
			ok: false,
			code: "invalid",
			reason: "Tailscale returned invalid status output. Update Tailscale and try again.",
		};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return {
			ok: false,
			code: "invalid",
			reason: "Tailscale returned invalid status output. Update Tailscale and try again.",
		};
	}
	const data = parsed as Record<string, unknown>;
	if (data.BackendState !== "Running") {
		return {
			ok: false,
			code: "signed_out",
			reason: tailscaleBackendStateReason(data.BackendState),
		};
	}
	const self = data.Self && typeof data.Self === "object" ? (data.Self as Record<string, unknown>) : null;
	const dnsName = normalizeDnsName(self?.DNSName);
	const userId = self?.UserID;
	const users = data.User && typeof data.User === "object" ? (data.User as Record<string, unknown>) : null;
	const userEntry =
		userId !== undefined && userId !== null && users
			? (users[String(userId)] as Record<string, unknown> | undefined)
			: undefined;
	const ownerLogin = cleanTailscaleText(userEntry?.LoginName, null);
	if (!dnsName || !ownerLogin) {
		return {
			ok: false,
			code: "signed_out",
			reason: "Tailscale is signed out or did not report this computer's tailnet name and owner.",
		};
	}
	const certDomains = Array.isArray(data.CertDomains)
		? data.CertDomains.map((domain) => normalizeDnsName(domain)).filter((domain): domain is string => domain !== null)
		: [];
	const httpsEnabled = certDomains.includes(dnsName);
	const selfUserId = normalizeUserId(self?.UserID);
	let ownPhone = false;
	if (selfUserId !== null && isRecord(data.Peer)) {
		for (const entry of Object.values(data.Peer)) {
			if (!isRecord(entry)) continue;
			const os = cleanTailscaleText(entry.OS);
			if (os === null || !PHONE_OS_RE.test(os)) continue;
			if (normalizeUserId(entry.UserID) !== selfUserId) continue;
			if (hasPeerTags(entry.Tags)) continue;
			if (entry.ShareeNode === true) continue;
			ownPhone = true;
			break;
		}
	}
	return {
		ok: true,
		status: {
			executable,
			dnsName,
			ownerLogin,
			httpsEnabled,
			ownPhone,
		},
	};
}

const TAILSCALE_PASSTHROUGH_ENV_KEYS = ["PATH", "WSL_INTEROP", "WSLENV"] as const;

function tailscaleCommandEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of TAILSCALE_PASSTHROUGH_ENV_KEYS) {
		const value = env[key];
		if (value !== undefined) out[key] = value;
	}
	return out;
}

/** Read this computer's Tailscale status without modifying any Tailscale configuration. */
export async function readTailscaleStatus(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<TailscaleStatusResult> {
	const executable = findTailscaleExecutable(env, platform);
	if (!executable) {
		return {
			ok: false,
			code: "missing",
			reason: tailscaleNotInstalledReason(platform),
		};
	}
	const result = await runCommandVector(executable, ["status", "--json"], {
		timeoutMs: 10_000,
		maxOutputBytes: 2_000_000,
		env: tailscaleCommandEnv(env),
	});
	if (result.exitCode !== 0) {
		return {
			ok: false,
			code: "signed_out",
			reason: tailscaleCliFailureReason(result.stderr, result.stdout),
		};
	}
	return parseTailscaleStatus(result.stdout, executable);
}

function parseTailscalePeerRecord(raw: unknown): TailscalePeerRecord | null {
	if (!isRecord(raw)) return null;
	const id = typeof raw.ID === "string" ? raw.ID.trim() : "";
	const publicKey = typeof raw.PublicKey === "string" ? raw.PublicKey.trim() : "";
	const tailscaleIps = Array.isArray(raw.TailscaleIPs)
		? raw.TailscaleIPs.map((ip) => (typeof ip === "string" ? ip.trim() : "")).filter(
				(ip) => ip.length > 0 && isIP(ip) !== 0,
			)
		: [];
	if (!id || !publicKey || tailscaleIps.length === 0) return null;
	const hostName = cleanTailscaleText(raw.HostName);
	const os = cleanTailscaleText(raw.OS);
	const userId = normalizeUserId(raw.UserID);
	const tagged = hasPeerTags(raw.Tags);
	return {
		id,
		publicKey,
		hostName,
		dnsName: normalizeDnsName(raw.DNSName),
		tailscaleIps,
		os,
		online: typeof raw.Online === "boolean" ? raw.Online : null,
		userId,
		tagged,
		shareeNode: raw.ShareeNode === true,
	};
}

function parseTailscalePeerSnapshot(raw: string, executable: string): TailscalePeerSnapshotResult {
	const invalid = { ok: false, code: "invalid", reason: "Tailscale returned invalid status output." } as const;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return invalid;
	}
	if (!isRecord(parsed)) return invalid;
	if (parsed.BackendState !== "Running") {
		return {
			ok: false,
			code: "signed_out",
			reason: tailscaleBackendStateReason(parsed.BackendState),
		};
	}
	const self = parseTailscalePeerRecord(parsed.Self);
	if (self === null) {
		return {
			ok: false,
			code: "signed_out",
			reason: "Tailscale is signed out or did not report this computer's peer identity.",
		};
	}
	const currentTailnet = isRecord(parsed.CurrentTailnet) ? parsed.CurrentTailnet : null;
	const tailnetName = cleanTailscaleText(currentTailnet?.Name);
	const ownerEntry =
		self.userId !== null && isRecord(parsed.User) && Object.hasOwn(parsed.User, self.userId)
			? parsed.User[self.userId]
			: undefined;
	const ownerLogin = isRecord(ownerEntry) ? cleanTailscaleText(ownerEntry.LoginName) : null;
	const peers: TailscalePeerRecord[] = [];
	if (isRecord(parsed.Peer)) {
		for (const entry of Object.values(parsed.Peer)) {
			const peer = parseTailscalePeerRecord(entry);
			if (peer !== null) peers.push(peer);
		}
	}
	return {
		ok: true,
		snapshot: {
			executable,
			tailnetName,
			ownerLogin,
			self,
			peers,
		},
	};
}

/** Read a fresh local Tailscale peer snapshot with stable node identities and assigned tailnet IPs. */
export async function readTailscalePeerSnapshot(
	options: ReadTailscalePeerSnapshotOptions = {},
): Promise<TailscalePeerSnapshotResult> {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const executable = findTailscaleExecutable(env, platform);
	if (!executable) {
		return {
			ok: false,
			code: "missing",
			reason: tailscaleNotInstalledReason(platform),
		};
	}
	const result = await runCommandVector(executable, ["status", "--json"], {
		timeoutMs: options.timeoutMs ?? 2_500,
		killGraceMs: 200,
		maxOutputBytes: 2_000_000,
		env: tailscaleCommandEnv(env),
		...(options.signal !== undefined ? { signal: options.signal } : {}),
	});
	if (result.timedOut || result.aborted || result.outputCapped || result.exitCode !== 0) {
		const combined = `${result.stderr}\n${result.stdout}`;
		if (!result.timedOut && !result.aborted && !result.outputCapped) {
			const backendState = extractTailscaleBackendState(result.stdout);
			if (backendState !== null && backendState !== "Running") {
				return {
					ok: false,
					code: "signed_out",
					reason: tailscaleBackendStateReason(backendState),
				};
			}
		}
		if (SIGNED_OUT_RE.test(combined)) {
			return {
				ok: false,
				code: "signed_out",
				reason: tailscaleCliFailureReason(result.stderr, result.stdout),
			};
		}
		return {
			ok: false,
			code: "unavailable",
			reason: "Fresh local Tailscale peer status is unavailable.",
		};
	}
	return parseTailscalePeerSnapshot(result.stdout, executable);
}

/** Foreground publishers own ports under their session ids, alongside the persistent top-level entries. */
function pickTailscaleServePort(raw: string): TailscaleServePortResult {
	const invalid = { ok: false, code: "invalid", reason: "Tailscale returned invalid serve status output." } as const;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return invalid;
	}
	if (!isRecord(parsed)) return invalid;
	const foreground = parsed.Foreground ?? {};
	if (!isRecord(foreground)) return invalid;
	const taken = new Set<number>();
	for (const config of [parsed, ...Object.values(foreground)]) {
		if (!isRecord(config)) return invalid;
		const tcp = config.TCP ?? {};
		const web = config.Web ?? {};
		if (!isRecord(tcp) || !isRecord(web)) return invalid;
		for (const port of Object.keys(tcp)) taken.add(Number(port));
		for (const key of Object.keys(web)) {
			const match = /:(\d+)$/u.exec(key);
			if (match) taken.add(Number(match[1]));
		}
	}
	for (const port of [443, 8443] as const) if (!taken.has(port)) return { ok: true, port };
	return {
		ok: false,
		code: "ports_busy",
		reason: "Tailscale serve ports 443 and 8443 are both already in use on this computer.",
	};
}

/** Check `tailscale serve status --json` and pick 443 or 8443 without modifying existing entries. */
export async function readTailscaleServePort(
	executable: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<TailscaleServePortResult> {
	const result = await runCommandVector(executable, ["serve", "status", "--json"], {
		timeoutMs: 10_000,
		maxOutputBytes: 512_000,
		env: tailscaleCommandEnv(env),
	});
	if (result.exitCode !== 0) {
		const combined = `${result.stderr}\n${result.stdout}`;
		if (platform === "linux" && OPERATOR_ERROR_RE.test(combined)) {
			return {
				ok: false,
				code: "operator_required",
				reason: "Tailscale needs operator permission on Linux; run: sudo tailscale set --operator=$USER",
			};
		}
		if (SIGNED_OUT_RE.test(combined)) {
			return {
				ok: false,
				code: "signed_out",
				reason: tailscaleCliFailureReason(result.stderr, result.stdout),
			};
		}
		return {
			ok: false,
			code: "invalid",
			reason: "Could not read Tailscale serve status on this computer.",
		};
	}
	return pickTailscaleServePort(result.stdout);
}

/** The exact published HTTPS origin for this computer's tailnet name and serve port. */
export function tailscaleOrigin(dnsName: string, servePort: 443 | 8443): string {
	return servePort === 443 ? `https://${dnsName}` : `https://${dnsName}:${servePort}`;
}

/** Map `tailscale serve` failure output to one plain sentence naming the cause. */
export function tailscaleServeFailureReason(stderr: string, platform: NodeJS.Platform = process.platform): string {
	if (platform === "linux" && OPERATOR_ERROR_RE.test(stderr)) {
		return "Tailscale needs operator permission on Linux; run: sudo tailscale set --operator=$USER";
	}
	if (HTTPS_OFF_RE.test(stderr)) {
		return "HTTPS is turned off for your tailnet; enable HTTPS certificates in Tailscale's DNS settings.";
	}
	if (SIGNED_OUT_RE.test(stderr)) {
		return tailscaleCliFailureReason(stderr);
	}
	const firstLine = stderr
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	return firstLine
		? `Tailscale serve could not publish this address (${firstLine.slice(0, 160)}).`
		: "Tailscale serve could not publish this address.";
}
