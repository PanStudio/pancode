// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Doctor fleet preflight: durable per-host eligibility evidence.
 *
 * A remote host is dispatch-eligible for a project only after one preflight
 * pass proved, over the host's real SSH channel: reachability, a
 * version-matched pancode on the remote invocation path, path parity for the
 * project root (shared storage or a matching clean checkout), and a writable remote state
 * dir. Results persist under the state dir so `pancode doctor` (a separate
 * process) can grant eligibility that dispatch admission later checks; a
 * record is invalidated by a different host, project root, or local pancode
 * version.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readBuildProvenance } from "../../core/build-info.js";
import { sha256Hex } from "../../core/hash.js";
import { machineFingerprintFromRaw, observeMachineFingerprintSync } from "../../core/machine-id.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { installedBuildId } from "../../core/running-build.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import type { SandboxAvailability, SandboxBackend } from "../../core/sandbox/types.js";
import { shellQuote } from "../../core/shell-quote.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import { createRedactionTally, redactSecretsText } from "../../lib/secrets/redact.js";
import { endpointIdentityHash } from "../../lib/worker-wire/protocol.js";
import type { FleetProjectVerification } from "./fleet-project-verification.js";
import { SSH_ANSWER_BOUND_MS } from "./remote-worker-state.js";
import type { FactState, HostConnectionFact, HostResourceFact } from "./route-facts.js";
import type { SshHostEndpoint } from "./transport.js";
import { buildSshArgs } from "./transport.js";

export interface FleetPreflightChecks {
	reachable: boolean;
	pancodePresent: boolean;
	versionMatch: boolean;
	pathParity: boolean;
	stateDirWritable: boolean;
}

/** Connections to probe from the host, resolved from settings by the caller. */
export interface FleetPreflightConnection {
	id: string;
	url?: string;
	wireModelId?: string;
	runtimeId: string;
	/** Only supported listing protocols are probed; other runtimes remain unknown. */
	listing?: "openai" | "ollama";
	headers?: Record<string, string>;
}

/**
 * Which build of PanCode a machine runs. Two builds of one version share a
 * version string, so the package version alone cannot prove a host runs the
 * code this client would send it.
 */
export interface FleetBuildIdentity {
	/** `dist/build.json` id; null for a source run or a build older than `version --build`. */
	id: string | null;
	/** Short commit from the version label; null when the build was not made from a checkout. */
	commit: string | null;
	dirty: boolean;
}

/**
 * The OS sandbox the host's own worker would start, as its `pancode version --sandbox` reported it. Dispatch seals
 * a remote worker's envelope backend from this, as it does from the local probe for a local worker.
 */
export interface FleetHostSandbox {
	available: boolean;
	backend: SandboxBackend | null;
	/** Why the host has no sandbox, or a caveat when it has one. */
	reason: string | null;
	/** Null when the host's bubblewrap can also isolate the network, which a network-off command needs; else why not. */
	network: string | null;
	/** The host's bubblewrap runs without its seccomp baseline, and why; `required` refuses such a host. */
	degraded?: string;
}

export interface FleetPreflightRecord {
	hostId: string;
	connectionHash: string;
	project?: FleetProjectVerification;
	host: string;
	projectRoot: string;
	ok: boolean;
	checkedAt: string;
	/** Local pancode version at check time; a different local version invalidates the record. */
	localVersion: string;
	remoteVersion: string | null;
	/** Local build at check time; a rebuild invalidates the record. */
	localBuild: FleetBuildIdentity;
	remoteBuild: FleetBuildIdentity | null;
	/**
	 * Salted hash of the host's machine id; null when the host did not report one.
	 * Two host entries for one machine would double its worker capacity.
	 */
	machine: string | null;
	detail: string | null;
	/** What a passing host cannot run. */
	note?: string;
	checks: FleetPreflightChecks;
	/**
	 * Per-connection facts observed from this host. A `localhost` endpoint means a
	 * different machine on every host, so these are the only endpoint facts that
	 * may decide whether this host can serve that connection.
	 */
	connections: HostConnectionFact[];
	/** Bounded resource facts for this host; unknown values stay null. */
	resources: HostResourceFact | null;
	/** The host's OS sandbox; null when the host was not reached. */
	sandbox: FleetHostSandbox | null;
}

interface FleetPreflightStoreFile {
	version: 6;
	records: FleetPreflightRecord[];
}

function storePath(): string {
	return join(resolvePancodeDirs().state, "fleet-preflight.json");
}

function isBuildIdentity(value: unknown): value is FleetBuildIdentity {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<Record<keyof FleetBuildIdentity, unknown>>;
	return (
		(candidate.id === null || typeof candidate.id === "string") &&
		(candidate.commit === null || typeof candidate.commit === "string") &&
		typeof candidate.dirty === "boolean"
	);
}

function hasValidConnectionFacts(record: unknown): record is FleetPreflightRecord {
	if (typeof record !== "object" || record === null) return false;
	const candidate = record as Partial<Record<keyof FleetPreflightRecord, unknown>>;
	if (typeof candidate.hostId !== "string" || typeof candidate.connectionHash !== "string") return false;
	if (!isBuildIdentity(candidate.localBuild)) return false;
	if (candidate.remoteBuild !== null && !isBuildIdentity(candidate.remoteBuild)) return false;
	const connections = candidate.connections;
	return (
		Array.isArray(connections) &&
		connections.every(
			(entry) =>
				typeof entry === "object" &&
				entry !== null &&
				typeof (entry as { connectionId?: unknown }).connectionId === "string",
		)
	);
}

export function readFleetPreflightRecords(): FleetPreflightRecord[] {
	const path = storePath();
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as FleetPreflightStoreFile;
		// One current version; a store at any other version or shape is discarded and re-probed.
		if (parsed?.version !== 6 || !Array.isArray(parsed.records)) return [];
		if (!parsed.records.every(hasValidConnectionFacts)) return [];
		return parsed.records;
	} catch {
		return [];
	}
}

/**
 * Upsert records keyed by (hostId, projectRoot). `hosts test --record` and `doctor --fix`
 * write: plain doctor stays observation-only, and dispatch admission fails
 * closed on a host that has no stored passing record.
 */
export function recordFleetPreflight(records: ReadonlyArray<FleetPreflightRecord>): void {
	withStateFileLockSync(storePath(), () => {
		const merged = new Map<string, FleetPreflightRecord>();
		for (const record of [...readFleetPreflightRecords(), ...records]) {
			merged.set(`${record.hostId}\0${record.projectRoot}`, record);
		}
		const file: FleetPreflightStoreFile = { version: 6, records: [...merged.values()] };
		safeResourceWrite(storePath(), JSON.stringify(file, null, 2), { mode: 0o600 });
	});
}

/** A day bounds stale access/runtime evidence while keeping explicit checks practical. */
export const FLEET_PREFLIGHT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function fleetConnectionHash(host: SshHostEndpoint): string {
	return sha256Hex(
		JSON.stringify({
			host: host.host,
			user: host.user ?? null,
			port: host.port ?? null,
			identityFile: host.identityFile ?? null,
			pancodeEntry: host.pancodeEntry ?? "pancode worker",
			pancodeVersionCommand: host.pancodeVersionCommand ?? null,
			clientVersion: readPancodeVersion(),
		}),
	);
}

interface FleetPreflightVerdict {
	ok: boolean;
	/** The record is under a day old and about this host entry and build, so a denial is what the host itself showed. */
	current: boolean;
	reason: string | null;
}

/**
 * Dispatch-admission view of the store. Fails closed: no record, a failing
 * record, a host mismatch, or a stale local version all deny with a reason
 * that names the fix.
 */
export function fleetPreflightVerdict(
	host: SshHostEndpoint,
	projectRoot: string,
	records: ReadonlyArray<FleetPreflightRecord> = readFleetPreflightRecords(),
): FleetPreflightVerdict {
	const deny = (reason: string, current = false): FleetPreflightVerdict => ({ ok: false, current, reason });
	const record = records.find((entry) => entry.hostId === host.id && entry.projectRoot === projectRoot);
	if (!record)
		return deny(
			`host '${host.id}' has not passed the fleet preflight for ${projectRoot}; run 'pancode fleet hosts setup ${host.id} --yes'`,
		);
	if (record.host !== host.host)
		return deny(
			`host '${host.id}' preflight was recorded for host '${record.host}' but the host now points at '${host.host}'; run 'pancode doctor --fix'`,
		);
	if (record.localVersion !== readPancodeVersion())
		return deny(
			`host '${host.id}' preflight predates a local pancode upgrade (${record.localVersion} -> ${readPancodeVersion()}); run 'pancode fleet hosts setup ${host.id} --yes'`,
		);
	const localBuild = localFleetBuild();
	if (sameFleetBuild(record.localBuild, localBuild) === false)
		return deny(
			`host '${host.id}' preflight predates a local rebuild of ${record.localVersion}; run 'pancode fleet hosts setup ${host.id} --yes'`,
		);
	if (record.connectionHash !== fleetConnectionHash(host))
		return deny(
			`host '${host.id}' connection or worker entry changed; run 'pancode fleet hosts test ${host.id} --record'`,
		);
	const age = Date.now() - Date.parse(record.checkedAt);
	if (!Number.isFinite(age) || age < 0 || age > FLEET_PREFLIGHT_MAX_AGE_MS)
		return deny(
			`host '${host.id}' preflight expired (checks last one day); run 'pancode fleet hosts test ${host.id} --record'`,
		);
	if (!record.ok)
		return deny(`host '${host.id}' failed its last fleet preflight: ${record.detail ?? "see pancode doctor"}`, true);
	if (
		pancodeEntryCliBase(host) !== null &&
		hasBuildIdentity(localBuild) &&
		(record.remoteBuild === null || sameFleetBuild(localBuild, record.remoteBuild) !== true)
	)
		return deny(
			`host '${host.id}' preflight did not verify this build of ${record.localVersion}; run 'pancode fleet hosts setup ${host.id} --yes'`,
		);
	return { ok: true, current: true, reason: null };
}

/** The sandbox the placed host recorded for this project, or null when it has no record. */
export function fleetHostSandbox(
	hostId: string,
	projectRoot: string,
	records: ReadonlyArray<FleetPreflightRecord> = readFleetPreflightRecords(),
): FleetHostSandbox | null {
	return records.find((entry) => entry.hostId === hostId && entry.projectRoot === projectRoot)?.sandbox ?? null;
}

/** The host's sandbox as an availability answer, the shape the prompt line and the receipt read for a local worker. */
export function fleetHostSandboxAvailability(sandbox: FleetHostSandbox | null, network = false): SandboxAvailability {
	if (sandbox === null)
		return { available: false, backend: null, executable: null, reason: "the host has no recorded sandbox check" };
	const available = sandbox.available && sandbox.backend !== null;
	if (available && !network && sandbox.network !== null) {
		return { available: false, backend: null, executable: null, reason: sandbox.network };
	}
	return {
		available,
		backend: available ? sandbox.backend : null,
		executable: null,
		reason: sandbox.reason,
		...(available && sandbox.degraded !== undefined ? { degraded: sandbox.degraded } : {}),
	};
}

/** `sandbox=bwrap`, or `sandbox=none (why)`, for host reports. */
export function fleetHostSandboxSummary(sandbox: FleetHostSandbox | null): string {
	if (sandbox === null) return "sandbox=unknown";
	if (!sandbox.available || sandbox.backend === null) return `sandbox=none (${sandbox.reason ?? "no backend"})`;
	const caveats = [
		...(sandbox.degraded !== undefined ? [`partial, no seccomp baseline: ${sandbox.degraded}`] : []),
		...(sandbox.network !== null ? [`no network isolation: ${sandbox.network}`] : []),
	];
	return `sandbox=${sandbox.backend}${caveats.length > 0 ? ` (${caveats.join("; ")})` : ""}`;
}

/** The build this client would install on a host: the completed build on disk. */
function localFleetBuild(): FleetBuildIdentity {
	const provenance = readBuildProvenance();
	return { id: installedBuildId(), commit: provenance?.commit ?? null, dirty: provenance?.dirty ?? false };
}

function hasBuildIdentity(build: FleetBuildIdentity): boolean {
	return build.id !== null || build.commit !== null;
}

/**
 * True when both sides provably run the same code, false when they provably
 * do not, null when the evidence cannot decide. One clean commit is the same
 * code however often it was rebuilt; a dirty tree is only identified by its id.
 */
function sameFleetBuild(a: FleetBuildIdentity, b: FleetBuildIdentity): boolean | null {
	if (a.id !== null && a.id === b.id) return true;
	if (a.commit !== null && a.commit === b.commit && !a.dirty && !b.dirty) return true;
	if (a.commit !== null && b.commit !== null && a.commit !== b.commit) return false;
	if (a.id !== null && b.id !== null) return false;
	return null;
}

function lineValue(lines: ReadonlyArray<string>, prefix: string): string | null {
	const line = lines.find((entry) => entry.startsWith(prefix));
	return line === undefined ? null : line.slice(prefix.length);
}

let localMachine: string | null | undefined;
/** This client's own fingerprint, so a host that is this machine is named as such. */
function localMachineFingerprint(): string | null {
	if (localMachine === undefined) localMachine = observeMachineFingerprintSync();
	return localMachine;
}

const PREFLIGHT_MARKER = "pancode-preflight/1";

/**
 * The CLI the worker invocation resolves to: the entry without its trailing `worker` subcommand. Null for a custom
 * entry, which has no CLI to ask.
 */
function pancodeEntryCliBase(host: SshHostEndpoint): string | null {
	const entry =
		host.pancodeEntry !== undefined && host.pancodeEntry.trim().length > 0 ? host.pancodeEntry.trim() : "pancode worker";
	return entry.endsWith(" worker") ? entry.slice(0, -" worker".length) : null;
}

/**
 * One remote probe script, one SSH round trip. Marker lines keep parsing
 * order-independent and tolerant of login-shell noise. XDG_STATE_HOME
 * mirrors the local xdg resolution's Linux default; per-host PANCODE_* dir
 * overrides are not visible over this channel and are unsupported.
 */
function buildPreflightScript(host: SshHostEndpoint, projectRoot: string): string {
	const cliBase = pancodeEntryCliBase(host);
	const versionCommand = host.pancodeVersionCommand ?? (cliBase !== null ? `${cliBase} --version` : null);
	// Builds older than these flags print their version line, which parses as unreported.
	const cliProbes =
		cliBase !== null
			? [
					`b=$(${cliBase} version --build 2>/dev/null | head -n 1); echo "build=$b"`,
					`s=$(${cliBase} version --sandbox 2>/dev/null | head -n 1); printf 'sandbox=%s\\n' "$s"`,
				]
			: [];
	const versionProbe =
		versionCommand !== null
			? `v=$(${versionCommand} 2>/dev/null | head -n 1); if [ -n "$v" ]; then echo "pancode=$v"; else echo pancode=missing; fi`
			: "echo pancode=unverified-entry";
	return [
		`echo ${shellQuote(PREFLIGHT_MARKER)}`,
		`if cd ${shellQuote(projectRoot)} 2>/dev/null; then echo cwd=ok; else echo cwd=missing; fi`,
		versionProbe,
		...cliProbes,
		// Read-only machine id (systemd/dbus on Linux, IOKit on macOS); the raw value is salted in memory and never stored.
		`m=$( (cat /etc/machine-id || cat /var/lib/dbus/machine-id || ioreg -rd1 -c IOPlatformExpertDevice | awk -F'"' '/IOPlatformUUID/{print $4}') 2>/dev/null | head -n 1); echo "machine=$m"`,
		`d="\${XDG_STATE_HOME:-$HOME/.local/state}/pancode"; if [ -d "$d" ]; then if [ -w "$d" ]; then echo state=ok; else echo state=fail; fi; else p="$d"; while [ ! -e "$p" ] && [ "$p" != / ]; do p=$(dirname "$p"); done; if [ -d "$p" ] && [ -w "$p" ] && [ -x "$p" ]; then echo state=creatable; else echo state=fail; fi; fi`,
		// Without nvidia-smi report unknown rather than 0 GPUs, which would look like a proven absence.
		`echo "cpu=$(nproc 2>/dev/null || echo unknown)"`,
		`echo "memkb=$(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null || echo unknown)"`,
		`g=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null); if [ -n "$g" ]; then echo "gpu=$(echo "$g" | wc -l)"; echo "vrammb=$(echo "$g" | paste -sd+ - | bc 2>/dev/null || echo unknown)"; else echo gpu=unknown; echo vrammb=unknown; fi`,
	].join("; ");
}

/** The host's `version --sandbox` line; anything else is a host that cannot say, which counts as no sandbox. */
function parseHostSandbox(lines: ReadonlyArray<string>, customEntry: boolean): FleetHostSandbox {
	const unreported = (reason: string): FleetHostSandbox => ({ available: false, backend: null, reason, network: null });
	if (customEntry) return unreported("a custom worker entry does not report its OS sandbox");
	const raw = lineValue(lines, "sandbox=") ?? "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return unreported("the host's PanCode does not report its OS sandbox");
	}
	const value = parsed as Partial<Record<keyof FleetHostSandbox, unknown>> | null;
	const backend = value?.backend;
	if (
		typeof value?.available !== "boolean" ||
		(backend !== null && backend !== "bwrap" && backend !== "seatbelt") ||
		(value.available && backend === null) ||
		(value.reason !== null && typeof value.reason !== "string") ||
		(value.network !== null && typeof value.network !== "string")
	)
		return unreported("the host's PanCode does not report its OS sandbox");
	return {
		available: value.available,
		backend,
		reason: value.reason,
		network: value.network,
		...(typeof value.degraded === "string" ? { degraded: value.degraded } : {}),
	};
}

function parseSemver(text: string): string | null {
	const match = text.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/);
	return match?.[1] ?? null;
}

export interface FleetPreflightRunOptions {
	sshBinary?: string;
	timeoutMs?: number;
	now?: () => Date;
	/** Connections to probe from this host; omitted means host health only. */
	connections?: ReadonlyArray<FleetPreflightConnection>;
}

function parseUnknownableNumber(lines: ReadonlyArray<string>, prefix: string, scale = 1): number | null {
	const raw = lineValue(lines, prefix)?.trim();
	if (raw === undefined) return null;
	const value = Number.parseInt(raw, 10);
	return Number.isFinite(value) && value >= 0 ? value * scale : null;
}

/** Credentials are sent over stdin; neither argv nor persisted facts contains them. */
const CONNECTION_PROBE_SCRIPT = String.raw`
const fs = require('node:fs');
(async () => {
 const readJson = async response => {
  if (!response.body) return null;
  const reader = response.body.getReader(); let size = 0; const chunks = [];
  for (;;) { const {done,value} = await reader.read(); if (done) break; size += value.length; if (size > 1048576) { await reader.cancel(); return null; } chunks.push(Buffer.from(value)); }
  return JSON.parse(Buffer.concat(chunks).toString());
 };
 const fetchJson = async (target, headers) => {
  const response = await fetch(target, {method:'GET', headers, redirect:'error', signal:AbortSignal.timeout(2000)});
  if (response.status !== 200) { await response.body?.cancel?.().catch(() => {}); return null; }
  return readJson(response);
 };
 const connections = JSON.parse(fs.readFileSync(0, 'utf8'));
 const facts = await Promise.all(connections.map(async t => {
  const out = {id:t.id, reachable:'unknown', modelAvailable:'unknown', modelResident:'unknown', runtimeCompatible:'unknown'};
  if (!t.url) return out;
  let url;
  try { url = new URL(t.url); } catch { return out; }
  if (!['http:', 'https:'].includes(url.protocol)) return out;
  const basePath = t.listing === 'openai' ? url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') : url.pathname.replace(/\/+$/, '');
  if (t.listing === 'openai') url.pathname = basePath + '/v1/models';
  else if (t.listing === 'ollama') url.pathname = basePath + '/api/tags';
  try {
   const response = await fetch(url, {headers:t.headers, redirect:'error', signal:AbortSignal.timeout(5000)});
   out.reachable = 'true';
   out.authentication = response.status === 401 || response.status === 403 ? 'false' : response.ok ? 'true' : 'unknown';
   out.httpStatus = response.status;
   if (!response.ok || !t.listing) return out;
   const body = await readJson(response);
   if (!body || typeof body !== 'object') return out;
   const rows = t.listing === 'ollama' ? body.models : body.data;
   if (!Array.isArray(rows) || !rows.every(r => r && typeof (t.listing === 'ollama' ? r.name : r.id) === 'string')) return out;
   // A model catalog proves listing support, not generation/runtime compatibility.
   if (t.wireModelId) {
    out.modelAvailable = rows.some(r => (t.listing === 'ollama' ? r.name : r.id) === t.wireModelId) ? 'true' : 'false';
    if (out.modelAvailable === 'true') {
     if (t.listing === 'openai') {
      const match = rows.find(r => r.id === t.wireModelId);
      const statusVal = match && (typeof match.status === 'string' ? match.status : match.status && typeof match.status.value === 'string' ? match.status.value : null);
      if (typeof statusVal === 'string') {
       out.modelResident = statusVal === 'loaded' || statusVal === 'sleeping' ? 'true' : statusVal === 'unloaded' ? 'false' : 'unknown';
      } else if (match && match.owned_by === 'llama-swap') {
       try {
        const u = new URL(url);
        u.pathname = basePath + '/running';
        const runningBody = await fetchJson(u, t.headers);
        if (runningBody && Array.isArray(runningBody.running) && runningBody.running.every(r => r && typeof r.model === 'string')) {
         const entry = runningBody.running.find(r => r.model === t.wireModelId);
         out.modelResident = entry ? (entry.state === 'ready' ? 'true' : 'unknown') : 'false';
        }
       } catch {}
      }
     } else if (t.listing === 'ollama') {
      try {
       const u = new URL(url);
       u.pathname = basePath + '/api/ps';
       const psBody = await fetchJson(u, t.headers);
       if (psBody && Array.isArray(psBody.models) && psBody.models.every(r => r && (typeof r.name === 'string' || typeof r.model === 'string'))) {
        const norm = id => id.includes(':') ? id : id + ':latest';
        const want = norm(t.wireModelId);
        out.modelResident = psBody.models.some(r => (typeof r.name === 'string' && norm(r.name) === want) || (typeof r.model === 'string' && norm(r.model) === want)) ? 'true' : 'false';
       }
      } catch {}
     }
    }
   }
  } catch { if (out.reachable === 'unknown') out.reachable = 'false'; }
  return out;
 }));
 console.log('pancode-connections=' + JSON.stringify(facts));
})().catch(() => process.exitCode = 1);
`;

async function probeConnections(
	host: SshHostEndpoint,
	connections: ReadonlyArray<FleetPreflightConnection>,
	sshBinary: string,
	checkedAt: string,
): Promise<HostConnectionFact[]> {
	if (connections.length === 0) return [];
	const result = await runCommandVector(
		sshBinary,
		buildSshArgs(host, `node -e ${shellQuote(CONNECTION_PROBE_SCRIPT)}`),
		{
			input: JSON.stringify(connections),
			timeoutMs: SSH_ANSWER_BOUND_MS,
			maxOutputBytes: 128_000,
		},
	);
	let observations: Array<{
		id: string;
		reachable: FactState;
		modelAvailable: FactState;
		modelResident?: FactState;
		runtimeCompatible: FactState;
		authentication?: FactState;
		httpStatus?: number;
	}> = [];
	try {
		const line = result.stdout.split("\n").find((line) => line.startsWith("pancode-connections="));
		if (line) {
			const parsed: unknown = JSON.parse(line.slice("pancode-connections=".length));
			if (Array.isArray(parsed)) observations = parsed.filter((item) => item && typeof item.id === "string");
		}
	} catch {
		// A broken probe carries unknown facts and cannot grant route readiness.
	}
	return connections.map((connection) => {
		const observation = observations.find((item) => item.id === connection.id);
		return {
			hostId: host.id,
			connectionId: connection.id,
			reachable: observation?.reachable ?? "unknown",
			modelAvailable: observation?.modelAvailable ?? "unknown",
			runtimeCompatible: observation?.runtimeCompatible ?? "unknown",
			authentication: observation?.authentication ?? "unknown",
			httpStatus: observation?.httpStatus ?? null,
			modelResident:
				observation?.modelResident === "true" || observation?.modelResident === "false"
					? observation.modelResident
					: "unknown",
			endpointIdentityHash: endpointIdentityHash(connection.url),
			wireModelId: connection.wireModelId ?? null,
			probedAt: checkedAt,
			probeDurationMs: Math.round(result.durationMs),
		};
	});
}

/** Run the preflight against one host and return the (not yet persisted) record. */
export async function runFleetHostPreflight(
	host: SshHostEndpoint,
	projectRoot: string,
	options?: FleetPreflightRunOptions,
): Promise<FleetPreflightRecord> {
	const sshBinary = options?.sshBinary ?? "ssh";
	const timeoutMs = options?.timeoutMs ?? 20_000;
	const localVersion = readPancodeVersion();
	const checkedAt = (options?.now?.() ?? new Date()).toISOString();
	const checks: FleetPreflightChecks = {
		reachable: false,
		pancodePresent: false,
		versionMatch: false,
		pathParity: false,
		stateDirWritable: false,
	};
	const connections = options?.connections ?? [];
	const record: FleetPreflightRecord = {
		hostId: host.id,
		connectionHash: fleetConnectionHash(host),
		host: host.host,
		projectRoot,
		ok: false,
		checkedAt,
		localVersion,
		remoteVersion: null,
		localBuild: localFleetBuild(),
		remoteBuild: null,
		machine: null,
		detail: null,
		checks,
		connections: [],
		resources: null,
		sandbox: null,
	};
	const result = await runCommandVector(sshBinary, buildSshArgs(host, buildPreflightScript(host, projectRoot)), {
		timeoutMs,
		maxOutputBytes: 128_000,
	});
	if (result.exitCode !== 0 || !result.stdout.split("\n").some((line) => line.trim() === PREFLIGHT_MARKER)) {
		const stderr = redactSecretsText(
			result.stderr
				.trim()
				.split(/\r?\n/u)
				.map((line) => line.trim())
				.filter(Boolean)
				.slice(-3)
				.join(" ")
				.replace(/(login\.tailscale\.com\/a\/)\S+/giu, "$1..."),
			createRedactionTally(),
		);
		record.detail = `unreachable (ssh exit ${result.exitCode}${stderr.length > 0 ? `: ${stderr}` : ""})`;
		return record;
	}
	checks.reachable = true;
	const lines = result.stdout.split("\n").map((line) => line.trim());
	record.connections = await probeConnections(host, connections, sshBinary, checkedAt);
	record.resources = {
		hostId: host.id,
		labels: [...(host.labels ?? [])],
		cpuCount: parseUnknownableNumber(lines, "cpu="),
		totalMemoryBytes: parseUnknownableNumber(lines, "memkb=", 1024),
		gpuCount: parseUnknownableNumber(lines, "gpu="),
		vramBytes: parseUnknownableNumber(lines, "vrammb=", 1024 * 1024),
		observedAt: checkedAt,
	};
	record.machine = machineFingerprintFromRaw((lineValue(lines, "machine=") ?? "").trim());
	record.sandbox = parseHostSandbox(lines, pancodeEntryCliBase(host) === null);
	const notes: string[] = [];
	if (record.machine !== null && record.machine === localMachineFingerprint())
		notes.push("this host is the machine running this client, so its workers share local CPU, memory and models");
	checks.pathParity = lines.includes("cwd=ok");
	checks.stateDirWritable = lines.includes("state=ok") || lines.includes("state=creatable");
	const pancodeValue = lineValue(lines, "pancode=") ?? "missing";
	if (pancodeValue !== "missing" && pancodeValue !== "unverified-entry") {
		checks.pancodePresent = true;
		record.remoteVersion = parseSemver(pancodeValue);
		checks.versionMatch = record.remoteVersion !== null && record.remoteVersion === parseSemver(localVersion);
		const reportedId = lineValue(lines, "build=") ?? "";
		const buildMatch = pancodeValue.match(/unreleased · ([0-9a-f]{7,40})(-dirty)?\)/u);
		record.remoteBuild = {
			id: /^[0-9a-f-]{36}$/u.test(reportedId) ? reportedId : null,
			commit: buildMatch?.[1] ?? null,
			dirty: buildMatch?.[2] !== undefined,
		};
	}
	if (notes.length > 0) record.note = notes.join("; ");
	const packageMatch = checks.versionMatch;
	const cliEntry = pancodeEntryCliBase(host) !== null;
	// A checkout builds its next release under the last release's version, so the version alone cannot tell two
	// builds apart; the host must run this exact build. A release's npm package and bundles share one build id.
	let buildMismatch: string | null = null;
	if (packageMatch && record.remoteBuild !== null) {
		const buildMatch = sameFleetBuild(record.localBuild, record.remoteBuild);
		const requireProvenBuild = cliEntry && hasBuildIdentity(record.localBuild);
		if (buildMatch === false || (requireProvenBuild && buildMatch !== true)) {
			// One commit built twice from a dirty tree differs only by build id.
			const sameCommit = record.localBuild.commit !== null && record.localBuild.commit === record.remoteBuild.commit;
			const describe = (build: FleetBuildIdentity) =>
				[
					...(build.commit !== null ? [`${build.commit}${build.dirty ? "-dirty" : ""}`] : []),
					...(build.commit === null || sameCommit ? [`build ${build.id?.slice(0, 8) ?? "unknown"}`] : []),
				].join(" ");
			buildMismatch =
				buildMatch === false
					? `the host runs another build of ${localVersion} (remote ${describe(record.remoteBuild)}, local ${describe(record.localBuild)})`
					: hasBuildIdentity(record.remoteBuild)
						? `could not verify the host runs this build of ${localVersion} (remote ${describe(record.remoteBuild)}, local ${describe(record.localBuild)})`
						: `the host did not report a build identity for ${localVersion} (local ${describe(record.localBuild)})`;
			checks.versionMatch = false;
		}
	}
	const failures: string[] = [];
	if (!checks.pathParity)
		failures.push(
			`project root ${projectRoot} missing on host (provide shared storage or a matching clean checkout at this path)`,
		);
	if (pancodeValue === "unverified-entry")
		failures.push("custom worker entry needs pancodeVersionCommand printing its exact PanCode version");
	else if (!checks.pancodePresent)
		failures.push(
			`pancode not found on the host's SSH PATH (run 'pancode fleet hosts setup ${host.id} --yes', or set fleet.hosts[].pancodeEntry)`,
		);
	else if (!packageMatch) {
		failures.push(
			`PanCode version mismatch (local ${parseSemver(localVersion) ?? localVersion}, remote ${record.remoteVersion ?? "unknown"})`,
		);
	} else if (buildMismatch !== null) failures.push(buildMismatch);
	if (!checks.stateDirWritable) failures.push("remote PanCode state dir is not writable");
	record.ok = failures.length === 0;
	record.detail = failures.length > 0 ? failures.join("; ") : null;
	return record;
}
