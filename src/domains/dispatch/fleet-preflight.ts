// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Doctor fleet preflight: durable per-node eligibility evidence.
 *
 * A remote node is dispatch-eligible for a project only after one preflight
 * pass proved, over the node's real SSH channel: reachability, a
 * version-matched pancode on the remote invocation path, path parity for the
 * project root (shared storage or a matching clean checkout), and a writable remote state
 * dir. Results persist under the state dir so `pancode doctor` (a separate
 * process) can grant eligibility that dispatch admission later checks; a
 * record is invalidated by a different host, project root, or local pancode
 * version.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDevVersion, readBuildProvenance } from "../../core/build-info.js";
import { sha256Hex } from "../../core/hash.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { installedBuildId } from "../../core/running-build.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import type { SandboxAvailability, SandboxBackend } from "../../core/sandbox/types.js";
import { shellQuote } from "../../core/shell-quote.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import { endpointIdentityHash } from "../../lib/worker-wire/protocol.js";
import {
	WORKER_SPEC_HOOKLESS_VERSION,
	WORKER_SPEC_VERSION,
	WORKER_SPEC_VERSIONS,
} from "../../lib/worker-wire/spec-contract.js";
import type { FleetProjectVerification } from "./fleet-project-verification.js";
import {
	evaluateRouteFacts,
	type FactState,
	type NodeConnectionFact,
	type NodeResourceFact,
	type RouteFactEvaluationOptions,
	type RouteFactRequirement,
	type RouteFactVerdict,
} from "./route-facts.js";
import { buildSshArgs, type SshNodeEndpoint } from "./transport.js";

export interface FleetPreflightChecks {
	reachable: boolean;
	pancodePresent: boolean;
	versionMatch: boolean;
	pathParity: boolean;
	stateDirWritable: boolean;
}

/** Connections to probe from the node, resolved from settings by the caller. */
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
 * Which build of PanCode a machine runs. Two builds of one `-dev` version share a
 * version string, so the package version alone cannot prove a node runs the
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
 * The OS sandbox the node's own worker would start, as its `pancode version --sandbox` reported it. Dispatch seals
 * a remote worker's envelope backend from this, as it does from the local probe for a local worker.
 */
export interface FleetNodeSandbox {
	available: boolean;
	backend: SandboxBackend | null;
	/** Why the node has no sandbox, or a caveat when it has one. */
	reason: string | null;
	/** Null when the node's bubblewrap can also isolate the network, which a network-off command needs; else why not. */
	network: string | null;
	/** The node's bubblewrap runs without its seccomp baseline, and why; `required` refuses such a node. */
	degraded?: string;
}

export interface FleetPreflightRecord {
	nodeId: string;
	connectionHash?: string;
	project?: FleetProjectVerification;
	host: string;
	projectRoot: string;
	ok: boolean;
	checkedAt: string;
	/** Local pancode version at check time; a different local version invalidates the record. */
	localVersion: string;
	remoteVersion: string | null;
	/** Local build at check time; a rebuild of a `-dev` version invalidates the record. */
	localBuild?: FleetBuildIdentity;
	remoteBuild?: FleetBuildIdentity | null;
	/**
	 * Salted hash of the node's machine id; null when the node did not report one.
	 * Two node entries for one machine would double its worker capacity.
	 */
	machine?: string | null;
	/** Worker spec versions this install wrote at check time; a different set invalidates the record. */
	localWorkerSpecs?: number[];
	/**
	 * Spec versions the node's worker reported reading; null when it did not
	 * report them, which counts as reading the hook-free version only.
	 */
	remoteWorkerSpecs?: number[] | null;
	detail: string | null;
	/** What a passing node cannot run, such as hooked dispatches on a build that predates the spec report. */
	note?: string;
	checks: FleetPreflightChecks;
	/**
	 * Per-connection facts observed from this node. A `localhost` endpoint means a
	 * different machine on every node, so these are the only endpoint facts that
	 * may decide whether this node can serve that connection.
	 */
	connections: NodeConnectionFact[];
	/** Bounded resource facts for this node; unknown values stay null. */
	resources: NodeResourceFact | null;
	/** The node's OS sandbox; null when the node was not reached. */
	sandbox: FleetNodeSandbox | null;
}

interface FleetPreflightStoreFile {
	version: 6;
	records: FleetPreflightRecord[];
}

function storePath(): string {
	return join(resolvePancodeDirs().state, "fleet-preflight.json");
}

function hasValidConnectionFacts(record: unknown): record is FleetPreflightRecord {
	if (typeof record !== "object" || record === null) return false;
	const connections = (record as { connections?: unknown }).connections;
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
 * Upsert records keyed by (nodeId, projectRoot). `nodes test --record` and `doctor --fix`
 * write: plain doctor stays observation-only, and dispatch admission fails
 * closed on a node that has no stored passing record.
 */
export function recordFleetPreflight(records: ReadonlyArray<FleetPreflightRecord>): void {
	withStateFileLockSync(storePath(), () => {
		const merged = new Map<string, FleetPreflightRecord>();
		for (const record of [...readFleetPreflightRecords(), ...records]) {
			merged.set(`${record.nodeId}\0${record.projectRoot}`, record);
		}
		const file: FleetPreflightStoreFile = { version: 6, records: [...merged.values()] };
		safeResourceWrite(storePath(), JSON.stringify(file, null, 2), { mode: 0o600 });
	});
}

/** A day bounds stale access/runtime evidence while keeping explicit checks practical. */
export const FLEET_PREFLIGHT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function fleetConnectionHash(node: SshNodeEndpoint): string {
	return sha256Hex(
		JSON.stringify({
			host: node.host,
			user: node.user ?? null,
			port: node.port ?? null,
			identityFile: node.identityFile ?? null,
			pancodeEntry: node.pancodeEntry ?? "pancode worker",
			pancodeVersionCommand: node.pancodeVersionCommand ?? null,
			clientVersion: readPancodeVersion(),
		}),
	);
}

export interface FleetPreflightVerdict {
	ok: boolean;
	reason: string | null;
}

/**
 * Dispatch-admission view of the store. Fails closed: no record, a failing
 * record, a host mismatch, or a stale local version all deny with a reason
 * that names the fix.
 */
export function fleetPreflightVerdict(
	node: SshNodeEndpoint,
	projectRoot: string,
	records: ReadonlyArray<FleetPreflightRecord> = readFleetPreflightRecords(),
): FleetPreflightVerdict {
	const record = records.find((entry) => entry.nodeId === node.id && entry.projectRoot === projectRoot);
	if (!record) {
		return {
			ok: false,
			reason: `node '${node.id}' has not passed the fleet preflight for ${projectRoot}; run 'pancode doctor --fix'`,
		};
	}
	if (record.host !== node.host) {
		return {
			ok: false,
			reason: `node '${node.id}' preflight was recorded for host '${record.host}' but the node now points at '${node.host}'; run 'pancode doctor --fix'`,
		};
	}
	if (record.localWorkerSpecs?.join(" ") !== WORKER_SPEC_VERSIONS.join(" ")) {
		return {
			ok: false,
			reason: `node '${node.id}' preflight predates this build's worker spec versions (${WORKER_SPEC_VERSIONS.join(", ")}); run 'pancode doctor --fix'`,
		};
	}
	if (record.localVersion !== readPancodeVersion()) {
		return {
			ok: false,
			reason: `node '${node.id}' preflight predates a local pancode upgrade (${record.localVersion} -> ${readPancodeVersion()}); run 'pancode fleet nodes setup ${node.id} --yes'`,
		};
	}
	if (
		isDevVersion(record.localVersion) &&
		record.localBuild !== undefined &&
		sameFleetBuild(record.localBuild, localFleetBuild()) === false
	) {
		return {
			ok: false,
			reason: `node '${node.id}' preflight predates a local rebuild of ${record.localVersion}; run 'pancode fleet nodes setup ${node.id} --yes'`,
		};
	}
	if (record.connectionHash !== fleetConnectionHash(node)) {
		return {
			ok: false,
			reason: `node '${node.id}' connection or worker entry changed; run 'pancode fleet nodes test ${node.id} --record'`,
		};
	}
	const age = Date.now() - Date.parse(record.checkedAt);
	if (!Number.isFinite(age) || age < 0 || age > FLEET_PREFLIGHT_MAX_AGE_MS) {
		return {
			ok: false,
			reason: `node '${node.id}' preflight expired (checks last one day); run 'pancode fleet nodes test ${node.id} --record'`,
		};
	}
	if (!record.ok) {
		return {
			ok: false,
			reason: `node '${node.id}' failed its last fleet preflight: ${record.detail ?? "see pancode doctor"}`,
		};
	}
	return { ok: true, reason: null };
}

/**
 * Route-admission view of the stored node-local facts. Every fact is keyed by
 * the node that observed it, so a requirement for node B is never satisfied by
 * evidence node A produced.
 */
export function routeFactVerdict(
	requirement: RouteFactRequirement,
	records: ReadonlyArray<FleetPreflightRecord> = readFleetPreflightRecords(),
	options?: RouteFactEvaluationOptions,
): RouteFactVerdict {
	const connections: NodeConnectionFact[] = [];
	const resources: NodeResourceFact[] = [];
	for (const record of records) {
		connections.push(...record.connections);
		if (record.resources !== null) resources.push(record.resources);
	}
	return evaluateRouteFacts(connections, resources, requirement, options);
}

/** The sandbox the placed node recorded for this project, or null when it has no record. */
export function fleetNodeSandbox(
	nodeId: string,
	projectRoot: string,
	records: ReadonlyArray<FleetPreflightRecord> = readFleetPreflightRecords(),
): FleetNodeSandbox | null {
	return records.find((entry) => entry.nodeId === nodeId && entry.projectRoot === projectRoot)?.sandbox ?? null;
}

/** The node's sandbox as an availability answer, the shape the prompt line and the receipt read for a local worker. */
export function fleetNodeSandboxAvailability(sandbox: FleetNodeSandbox | null, network = false): SandboxAvailability {
	if (sandbox === null)
		return { available: false, backend: null, executable: null, reason: "the node has no recorded sandbox check" };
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

/** `sandbox=bwrap`, or `sandbox=none (why)`, for node reports. */
export function fleetNodeSandboxSummary(sandbox: FleetNodeSandbox | null): string {
	if (sandbox === null) return "sandbox=unknown";
	if (!sandbox.available || sandbox.backend === null) return `sandbox=none (${sandbox.reason ?? "no backend"})`;
	const caveats = [
		...(sandbox.degraded !== undefined ? [`partial, no seccomp baseline: ${sandbox.degraded}`] : []),
		...(sandbox.network !== null ? [`no network isolation: ${sandbox.network}`] : []),
	];
	return `sandbox=${sandbox.backend}${caveats.length > 0 ? ` (${caveats.join("; ")})` : ""}`;
}

/** The build this client would install on a node: the completed build on disk. */
function localFleetBuild(): FleetBuildIdentity {
	const provenance = readBuildProvenance();
	return { id: installedBuildId(), commit: provenance?.commit ?? null, dirty: provenance?.dirty ?? false };
}

/**
 * True when both sides provably run the same code, false when they provably
 * do not, null when the evidence cannot decide. One clean commit is the same
 * code however often it was rebuilt; a dirty tree is only identified by its id.
 */
export function sameFleetBuild(a: FleetBuildIdentity, b: FleetBuildIdentity): boolean | null {
	if (a.id !== null && a.id === b.id) return true;
	if (a.commit !== null && a.commit === b.commit && !a.dirty && !b.dirty) return true;
	if (a.commit !== null && b.commit !== null && a.commit !== b.commit) return false;
	if (a.id !== null && b.id !== null) return false;
	return null;
}

/** Commit and dirty flag from a `0.6.6-dev (unreleased · abc1234-dirty)` version label. */
function parseBuildLabel(label: string): { commit: string | null; dirty: boolean } {
	const match = label.match(/unreleased · ([0-9a-f]{7,40})(-dirty)?\)/u);
	return { commit: match?.[1] ?? null, dirty: match?.[2] !== undefined };
}

/**
 * Reads the machine id without writing anything: systemd and dbus keep one on
 * Linux, IOKit on macOS. The raw value never leaves this client's memory.
 */
const MACHINE_PROBE = `m=$( (cat /etc/machine-id || cat /var/lib/dbus/machine-id || ioreg -rd1 -c IOPlatformExpertDevice | awk -F'"' '/IOPlatformUUID/{print $4}') 2>/dev/null | head -n 1); echo "machine=$m"`;

/** Salted so the stored value cannot be matched against other software's machine-id records. */
function machineFingerprint(lines: ReadonlyArray<string>): string | null {
	const raw =
		lines
			.find((line) => line.startsWith("machine="))
			?.slice("machine=".length)
			.trim() ?? "";
	if (!/^[0-9A-Fa-f-]{16,64}$/u.test(raw)) return null;
	return sha256Hex(`pancode-machine\0${raw.toLowerCase()}`).slice(0, 16);
}

let localMachine: Promise<string | null> | undefined;
/** This client's own fingerprint, so a node that is this machine is named as such. */
function localMachineFingerprint(): Promise<string | null> {
	localMachine ??= runCommandVector("sh", ["-c", MACHINE_PROBE], { timeoutMs: 5000 })
		.then((result) => machineFingerprint(result.stdout.split("\n").map((line) => line.trim())))
		.catch(() => null);
	return localMachine;
}

const PREFLIGHT_MARKER = "pancode-preflight/1";
const DEFAULT_PREFLIGHT_TIMEOUT_MS = 20_000;

/**
 * The CLI the worker invocation resolves to: the entry without its trailing `worker` subcommand. Null for a custom
 * entry, which has no CLI to ask.
 */
function pancodeEntryCliBase(node: SshNodeEndpoint): string | null {
	const entry =
		node.pancodeEntry !== undefined && node.pancodeEntry.trim().length > 0 ? node.pancodeEntry.trim() : "pancode worker";
	return entry.endsWith(" worker") ? entry.slice(0, -" worker".length) : null;
}

/**
 * One remote probe script, one SSH round trip. Marker lines keep parsing
 * order-independent and tolerant of login-shell noise. XDG_STATE_HOME
 * mirrors the local xdg resolution's Linux default; per-node PANCODE_* dir
 * overrides are not visible over this channel and are unsupported.
 */
function buildPreflightScript(node: SshNodeEndpoint, projectRoot: string): string {
	const cliBase = pancodeEntryCliBase(node);
	const versionCommand = node.pancodeVersionCommand ?? (cliBase !== null ? `${cliBase} --version` : null);
	// The spec versions the node's worker reads. A build older than the report
	// ignores the flag and prints its version line, which reads as unreported.
	const specProbe =
		cliBase !== null
			? `w=$(${cliBase} version --worker-specs 2>/dev/null | head -n 1); echo "workerSpecs=$w"`
			: "echo workerSpecs=unverified-entry";
	// A build older than the report prints its version line, which is no build id.
	const buildProbe =
		cliBase !== null ? `b=$(${cliBase} version --build 2>/dev/null | head -n 1); echo "build=$b"` : null;
	// The node's own worker probes its own sandbox at run time; this asks the same probe ahead of dispatch.
	const sandboxProbe =
		cliBase !== null ? `s=$(${cliBase} version --sandbox 2>/dev/null | head -n 1); echo "sandbox=$s"` : null;
	const versionProbe =
		versionCommand !== null
			? `v=$(${versionCommand} 2>/dev/null | head -n 1); if [ -n "$v" ]; then echo "pancode=$v"; else echo pancode=missing; fi`
			: "echo pancode=unverified-entry";
	const lines = [
		`echo ${shellQuote(PREFLIGHT_MARKER)}`,
		`if cd ${shellQuote(projectRoot)} 2>/dev/null; then echo cwd=ok; else echo cwd=missing; fi`,
		versionProbe,
		specProbe,
		...(buildProbe !== null ? [buildProbe] : []),
		...(sandboxProbe !== null ? [sandboxProbe] : []),
		MACHINE_PROBE,
		`d="\${XDG_STATE_HOME:-$HOME/.local/state}/pancode"; if [ -d "$d" ]; then if [ -w "$d" ]; then echo state=ok; else echo state=fail; fi; else p="$d"; while [ ! -e "$p" ] && [ "$p" != / ]; do p=$(dirname "$p"); done; if [ -d "$p" ] && [ -w "$p" ] && [ -x "$p" ]; then echo state=creatable; else echo state=fail; fi; fi`,
		// Resource observation runs on the node. A node without nvidia-smi reports
		// unknown; it never reports zero GPUs, which a fit requirement would read
		// as a proven absence rather than an absence of evidence.
		`echo "cpu=$(nproc 2>/dev/null || echo unknown)"`,
		`echo "memkb=$(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null || echo unknown)"`,
		`g=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null); if [ -n "$g" ]; then echo "gpu=$(echo "$g" | wc -l)"; echo "vrammb=$(echo "$g" | paste -sd+ - | bc 2>/dev/null || echo unknown)"; else echo gpu=unknown; echo vrammb=unknown; fi`,
	];
	return lines.join("; ");
}

/** The spec versions a node's `version --worker-specs` printed; null for anything else. */
function parseWorkerSpecs(reported: string): number[] | null {
	const text = reported.trim();
	return /^\d+(?: \d+)*$/.test(text) ? text.split(" ").map(Number) : null;
}

/**
 * Why a node's worker cannot serve every spec this build writes, or null when
 * it can. An unreported node is handled by the caller as hook-free only.
 */
function workerSpecMismatch(specs: ReadonlyArray<number>): string | null {
	const local = WORKER_SPEC_VERSIONS.join(" and ");
	if (WORKER_SPEC_VERSIONS.every((version) => specs.includes(version))) return null;
	return `worker spec mismatch (this build writes versions ${local}, the node's worker reads ${specs.join(" and ")})`;
}

/** The node's `version --sandbox` line; anything else is a node that cannot say, which counts as no sandbox. */
function parseNodeSandbox(lines: ReadonlyArray<string>, customEntry: boolean): FleetNodeSandbox {
	const unreported = (reason: string): FleetNodeSandbox => ({ available: false, backend: null, reason, network: null });
	if (customEntry) return unreported("a custom worker entry does not report its OS sandbox");
	const raw = lines.find((line) => line.startsWith("sandbox="))?.slice("sandbox=".length) ?? "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return unreported("the node's PanCode does not report its OS sandbox");
	}
	const value = parsed as Partial<Record<keyof FleetNodeSandbox, unknown>> | null;
	const backend = value?.backend;
	if (
		typeof value?.available !== "boolean" ||
		(backend !== null && backend !== "bwrap" && backend !== "seatbelt") ||
		(value.available && backend === null) ||
		(value.reason !== null && typeof value.reason !== "string") ||
		(value.network !== null && typeof value.network !== "string")
	)
		return unreported("the node's PanCode does not report its OS sandbox");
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
	/** Connections to probe from this node; omitted means node health only. */
	connections?: ReadonlyArray<FleetPreflightConnection>;
}

function parseUnknownableNumber(lines: ReadonlyArray<string>, prefix: string, scale = 1): number | null {
	const line = lines.find((entry) => entry.startsWith(prefix));
	if (line === undefined) return null;
	const raw = line.slice(prefix.length).trim();
	const value = Number.parseInt(raw, 10);
	return Number.isFinite(value) && value >= 0 ? value * scale : null;
}

/**
 * Turn the node's probe output into per-connection facts. Anything the node did
 * not answer stays `unknown`: an absent line is missing evidence, and reading
 * it as a negative would let one flaky probe permanently condemn a route.
 */
/** Credentials are sent over stdin; neither argv nor persisted facts contains them. */
const CONNECTION_PROBE_SCRIPT = String.raw`
const fs = require('node:fs');
(async () => {
 const connections = JSON.parse(fs.readFileSync(0, 'utf8'));
 const facts = await Promise.all(connections.map(async t => {
  const out = {id:t.id, reachable:'unknown', modelAvailable:'unknown', runtimeCompatible:'unknown'};
  if (!t.url) return out;
  let url;
  try { url = new URL(t.url); } catch { return out; }
  if (!['http:', 'https:'].includes(url.protocol)) return out;
  if (t.listing === 'openai') url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/models';
  else if (t.listing === 'ollama') url.pathname = url.pathname.replace(/\/+$/, '') + '/api/tags';
  try {
   const response = await fetch(url, {headers:t.headers, redirect:'error', signal:AbortSignal.timeout(5000)});
   out.reachable = 'true';
   out.authentication = response.status === 401 || response.status === 403 ? 'false' : response.ok ? 'true' : 'unknown';
   out.httpStatus = response.status;
   if (!response.ok || !t.listing) return out;
   const reader = response.body.getReader(); let size = 0; const chunks = [];
   for (;;) { const {done,value} = await reader.read(); if (done) break; size += value.length; if (size > 1048576) { await reader.cancel(); return out; } chunks.push(Buffer.from(value)); }
   const body = JSON.parse(Buffer.concat(chunks).toString());
   const rows = t.listing === 'ollama' ? body.models : body.data;
   if (!Array.isArray(rows) || !rows.every(r => r && typeof (t.listing === 'ollama' ? r.name : r.id) === 'string')) return out;
   // A model catalog proves listing support, not generation/runtime compatibility.
   if (t.wireModelId) out.modelAvailable = rows.some(r => (t.listing === 'ollama' ? r.name : r.id) === t.wireModelId) ? 'true' : 'false';
  } catch { if (out.reachable === 'unknown') out.reachable = 'false'; }
  return out;
 }));
 console.log('pancode-connections=' + JSON.stringify(facts));
})().catch(() => process.exitCode = 1);
`;

async function probeConnections(
	node: SshNodeEndpoint,
	connections: ReadonlyArray<FleetPreflightConnection>,
	sshBinary: string,
	checkedAt: string,
): Promise<NodeConnectionFact[]> {
	if (connections.length === 0) return [];
	const result = await runCommandVector(
		sshBinary,
		buildSshArgs(node, `node -e ${shellQuote(CONNECTION_PROBE_SCRIPT)}`),
		{
			input: JSON.stringify(connections),
			timeoutMs: 15_000,
			maxOutputBytes: 128_000,
		},
	);
	let observations: Array<{
		id: string;
		reachable: FactState;
		modelAvailable: FactState;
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
			nodeId: node.id,
			connectionId: connection.id,
			reachable: observation?.reachable ?? "unknown",
			modelAvailable: observation?.modelAvailable ?? "unknown",
			runtimeCompatible: observation?.runtimeCompatible ?? "unknown",
			authentication: observation?.authentication ?? "unknown",
			httpStatus: observation?.httpStatus ?? null,
			modelResident: "unknown",
			endpointIdentityHash: endpointIdentityHash(connection.url),
			wireModelId: connection.wireModelId ?? null,
			probedAt: checkedAt,
			probeDurationMs: Math.round(result.durationMs),
		};
	});
}

/** Run the preflight against one node and return the (not yet persisted) record. */
export async function runFleetNodePreflight(
	node: SshNodeEndpoint,
	projectRoot: string,
	options?: FleetPreflightRunOptions,
): Promise<FleetPreflightRecord> {
	const sshBinary = options?.sshBinary ?? "ssh";
	const timeoutMs = options?.timeoutMs ?? DEFAULT_PREFLIGHT_TIMEOUT_MS;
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
		nodeId: node.id,
		connectionHash: fleetConnectionHash(node),
		host: node.host,
		projectRoot,
		ok: false,
		checkedAt,
		localVersion,
		remoteVersion: null,
		localBuild: localFleetBuild(),
		remoteBuild: null,
		machine: null,
		localWorkerSpecs: [...WORKER_SPEC_VERSIONS],
		remoteWorkerSpecs: null,
		detail: null,
		checks,
		connections: [],
		resources: null,
		sandbox: null,
	};
	const script = buildPreflightScript(node, projectRoot);
	const result = await runCommandVector(sshBinary, buildSshArgs(node, script), { timeoutMs, maxOutputBytes: 128_000 });
	if (result.exitCode !== 0 || !result.stdout.split("\n").some((line) => line.trim() === PREFLIGHT_MARKER)) {
		const stderr = result.stderr.trim().split("\n").slice(-1)[0] ?? "";
		record.detail = `unreachable (ssh exit ${result.exitCode}${stderr.length > 0 ? `: ${stderr}` : ""})`;
		return record;
	}
	checks.reachable = true;
	const lines = result.stdout.split("\n").map((line) => line.trim());
	record.connections = await probeConnections(node, connections, sshBinary, checkedAt);
	record.resources = {
		nodeId: node.id,
		labels: [...(node.labels ?? [])],
		cpuCount: parseUnknownableNumber(lines, "cpu="),
		totalMemoryBytes: parseUnknownableNumber(lines, "memkb=", 1024),
		gpuCount: parseUnknownableNumber(lines, "gpu="),
		vramBytes: parseUnknownableNumber(lines, "vrammb=", 1024 * 1024),
		observedAt: checkedAt,
	};
	record.machine = machineFingerprint(lines);
	record.sandbox = parseNodeSandbox(lines, pancodeEntryCliBase(node) === null);
	const notes: string[] = [];
	if (record.machine !== null && record.machine === (await localMachineFingerprint()))
		notes.push("this node is the machine running this client, so its workers share local CPU, memory and models");
	checks.pathParity = lines.includes("cwd=ok");
	checks.stateDirWritable = lines.includes("state=ok") || lines.includes("state=creatable");
	// The probe script is generated locally and always echoes `pancode=`, so
	// no remote version can answer with another spelling.
	const pancodeValue = lines.find((line) => line.startsWith("pancode="))?.slice("pancode=".length) ?? "missing";
	if (pancodeValue !== "missing" && pancodeValue !== "unverified-entry") {
		checks.pancodePresent = true;
		record.remoteVersion = parseSemver(pancodeValue);
		checks.versionMatch = record.remoteVersion !== null && record.remoteVersion === parseSemver(localVersion);
		const reportedId = lines.find((line) => line.startsWith("build="))?.slice("build=".length) ?? "";
		record.remoteBuild = {
			id: /^[0-9a-f-]{36}$/u.test(reportedId) ? reportedId : null,
			...parseBuildLabel(pancodeValue),
		};
	}
	// The package version alone misses two builds of one version that write
	// different specs, so a node that reports its spec versions must read every
	// one this build writes. A build older than the report (released 0.6.2)
	// still reads the hook-free version this build sends for a dispatch without
	// extension hooks, so it passes as hook-free only, and a hooked dispatch
	// fails over to another node at dispatch time. A custom entry has no CLI to
	// ask; its version command stands.
	const specValue = lines.find((line) => line.startsWith("workerSpecs="))?.slice("workerSpecs=".length) ?? "";
	let specMismatch: string | null = null;
	if (specValue !== "unverified-entry") {
		record.remoteWorkerSpecs = parseWorkerSpecs(specValue);
		if (record.remoteWorkerSpecs !== null) specMismatch = workerSpecMismatch(record.remoteWorkerSpecs);
		else
			notes.push(
				`the node's worker does not report the spec versions it reads (a build older than this one), so it counts as reading version ${WORKER_SPEC_HOOKLESS_VERSION} only; dispatches carrying extension hooks (version ${WORKER_SPEC_VERSION}) will not run on this node and go to another node`,
			);
	}
	if (notes.length > 0) record.note = notes.join("; ");
	const packageMatch = checks.versionMatch;
	if (specMismatch !== null) checks.versionMatch = false;
	// A `-dev` version names a moving tree, so the node must run this exact build.
	let buildMismatch: string | null = null;
	if (packageMatch && isDevVersion(localVersion) && record.remoteBuild && record.localBuild) {
		if (sameFleetBuild(record.localBuild, record.remoteBuild) === false) {
			// One commit built twice from a dirty tree differs only by build id.
			const sameCommit = record.localBuild.commit !== null && record.localBuild.commit === record.remoteBuild.commit;
			const describe = (build: FleetBuildIdentity) =>
				[
					...(build.commit !== null ? [`${build.commit}${build.dirty ? "-dirty" : ""}`] : []),
					...(build.commit === null || sameCommit ? [`build ${build.id?.slice(0, 8) ?? "unknown"}`] : []),
				].join(" ");
			buildMismatch = `the node runs another build of ${localVersion} (remote ${describe(record.remoteBuild)}, local ${describe(record.localBuild)})`;
			checks.versionMatch = false;
		}
	}
	const failures: string[] = [];
	if (!checks.pathParity)
		failures.push(
			`project root ${projectRoot} missing on node (provide shared storage or a matching clean checkout at this path)`,
		);
	if (pancodeValue === "unverified-entry")
		failures.push("custom worker entry needs pancodeVersionCommand printing its exact PanCode version");
	else if (!checks.pancodePresent)
		failures.push(
			`pancode not found on the node's SSH PATH (run 'pancode fleet nodes setup ${node.id} --yes', or set fleet.nodes[].pancodeEntry)`,
		);
	else if (!packageMatch) {
		failures.push(
			`PanCode version mismatch (local ${parseSemver(localVersion) ?? localVersion}, remote ${record.remoteVersion ?? "unknown"})`,
		);
	} else if (specMismatch !== null) failures.push(specMismatch);
	else if (buildMismatch !== null) failures.push(buildMismatch);
	if (!checks.stateDirWritable) failures.push("remote PanCode state dir is not writable");
	record.ok = failures.length === 0;
	record.detail = failures.length > 0 ? failures.join("; ") : null;
	return record;
}
