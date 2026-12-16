// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The lead end of the mail relay (`src/lib/mailbox/relay.ts`): one `ssh -T <host> <pancodeEntry> --mail` per lead
 * session and fleet host, kept while that pair has a launch waiting or a routed child. It stages the lead's launches
 * on the host, mirrors a reported claim into the local `.launch/` so the lead's mail host records the child as it
 * does a local one, pumps the lead's routed outbox to the host, and posts what the children send into the lead's
 * real mailbox. Both outboxes are files, removed only after their receipt, so a dropped link loses nothing; the
 * relay reconnects with backoff, 2 s doubling to 60 s.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { addressedSession, type LaunchRecord, parseLaunchRecord, sessionAddress } from "../../lib/mailbox/envelope.js";
import {
	createRelayPump,
	deliverRelayed,
	parseRelayFrame,
	RELAY_PROTOCOL,
	RELAY_TICK_MS,
	type RelayFrame,
	relayLineReader,
} from "../../lib/mailbox/relay.js";
import {
	LAUNCH_TTL_MS,
	type MailRoute,
	mailRoute,
	mailRoutes,
	readRelayRecord,
	recordLaunchClaim,
	relayHosts,
	sweepMailRoutes,
	touchMailRoutes,
	writeMailRoute,
	writeRelayRecord,
} from "../../lib/mailbox/store.js";

/** The connection facts of a fleet host, as the dispatch domain's ssh endpoint carries them. */
export interface RelayEndpoint {
	readonly id: string;
	readonly host: string;
	readonly user?: string;
	readonly port?: number;
	readonly identityFile?: string;
	readonly pancodeEntry?: string;
}

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const DEFAULT_PANCODE_ENTRY = "pancode worker";
const RECONNECT_INITIAL_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
/** How long a launch waits for the host to say it is staged before the open is refused. */
const STAGE_WAIT_MS = 20_000;
/** Above ssh's 10 s connect timeout, so a host that is down is reported by ssh itself. */
const HELLO_WAIT_MS = 15_000;
const STDERR_TAIL_MAX = 200;
/** How often a connected relay marks its routes and record as served. */
const KEEP_MS = 60 * 60 * 1000;

interface Relay {
	stage(record: LaunchRecord): Promise<void>;
	stop(): void;
}

const relays = new Map<string, Relay>();

function parseEndpoint(value: unknown): RelayEndpoint | null {
	const endpoint = value as Partial<RelayEndpoint> | null;
	const unsafe = (raw: string, pattern: RegExp): boolean => raw.startsWith("-") || pattern.test(raw);
	if (
		endpoint === null ||
		typeof endpoint !== "object" ||
		typeof endpoint.id !== "string" ||
		!HOST_ID.test(endpoint.id) ||
		typeof endpoint.host !== "string" ||
		endpoint.host.length === 0 ||
		unsafe(endpoint.host, /[\p{Cc}\s]/u) ||
		!(endpoint.user === undefined || (typeof endpoint.user === "string" && !unsafe(endpoint.user, /[\p{Cc}\s]/u))) ||
		!(endpoint.port === undefined || (Number.isInteger(endpoint.port) && endpoint.port >= 1 && endpoint.port <= 65535)) ||
		!(
			endpoint.identityFile === undefined ||
			(typeof endpoint.identityFile === "string" && !unsafe(endpoint.identityFile, /\p{Cc}/u))
		) ||
		!(endpoint.pancodeEntry === undefined || typeof endpoint.pancodeEntry === "string")
	)
		return null;
	return {
		id: endpoint.id,
		host: endpoint.host,
		...(endpoint.user ? { user: endpoint.user } : {}),
		...(endpoint.port !== undefined ? { port: endpoint.port } : {}),
		...(endpoint.identityFile ? { identityFile: endpoint.identityFile } : {}),
		...(endpoint.pancodeEntry !== undefined ? { pancodeEntry: endpoint.pancodeEntry } : {}),
	};
}

function isFreshLaunch(launch: LaunchRecord, now: number): boolean {
	const created = Date.parse(launch.createdAt);
	return Number.isFinite(created) && now - created < LAUNCH_TTL_MS;
}

/** The endpoint and unclaimed launches a relay resumes from. */
function loadRelay(
	leadId: string,
	hostId: string,
	root: string,
): { endpoint: RelayEndpoint; launches: LaunchRecord[] } | null {
	const record = readRelayRecord(leadId, hostId, root) as {
		v?: unknown;
		endpoint?: unknown;
		launches?: unknown;
	} | null;
	if (record === null || typeof record !== "object" || record.v !== 1) return null;
	const endpoint = parseEndpoint(record.endpoint);
	if (endpoint === null || endpoint.id !== hostId) return null;
	const now = Date.now();
	const launches = (Array.isArray(record.launches) ? record.launches : [])
		.map(parseLaunchRecord)
		.filter(
			(launch): launch is LaunchRecord =>
				launch !== null && launch.createdBy === `session:${leadId}` && isFreshLaunch(launch, now),
		);
	return { endpoint, launches };
}

function startRelay(leadId: string, endpoint: RelayEndpoint, pending: LaunchRecord[], root: string): Relay {
	const lead = sessionAddress(leadId);
	const key = `${leadId}\n${endpoint.id}`;
	const fix = `pancode fleet hosts install ${endpoint.id} --yes`;
	const launches = new Map(pending.map((launch) => [launch.token, launch]));
	const stageWaiters = new Map<string, { resolve(): void; reject(error: Error): void }>();
	let child: ChildProcessWithoutNullStreams | null = null;
	let ready = false;
	let stopped = false;
	let delay = RECONNECT_INITIAL_MS;
	let retry: NodeJS.Timeout | null = null;
	/** Why the host takes no mail now, for a launch that asks while the link is down. */
	let problem: string | null = null;

	const save = (): void => {
		writeRelayRecord(leadId, endpoint.id, { v: 1, endpoint, launches: [...launches.values()] }, root);
	};
	const saveBestEffort = (): void => {
		try {
			save();
		} catch {
			// State already changed in memory; a failed persist must not leave waiters unsettled or crash a timer.
		}
	};
	const routes = (): MailRoute[] =>
		mailRoutes(root).filter((route) => route.local === lead && route.host === endpoint.id);
	const send = (frame: RelayFrame): boolean => {
		if (!ready || child === null || child.stdin.destroyed) return false;
		child.stdin.write(`${JSON.stringify(frame)}\n`);
		return true;
	};
	const pump = createRelayPump({ root, peers: () => routes().map((route) => addressedSession(route.peer)), send });
	const failStages = (reason: string): void => {
		for (const [token, waiter] of [...stageWaiters]) {
			stageWaiters.delete(token);
			waiter.reject(new Error(reason));
		}
	};
	const pruneExpiredLaunches = (now: number): boolean => {
		let expired = false;
		for (const [token, launch] of launches) {
			if (stageWaiters.has(token) || isFreshLaunch(launch, now)) continue;
			launches.delete(token);
			expired = true;
		}
		return expired;
	};

	const onFrame = (frame: RelayFrame): void => {
		switch (frame.t) {
			case "staged":
				stageWaiters.get(frame.token)?.resolve();
				stageWaiters.delete(frame.token);
				return;
			case "claim": {
				const childId = addressedSession(frame.child);
				// Only a launch this relay sent makes a child; a claim seen before is acknowledged again.
				if (launches.has(frame.token)) {
					writeMailRoute(
						{ v: 1, peer: frame.child, local: lead, host: endpoint.id, createdAt: new Date().toISOString() },
						root,
					);
					recordLaunchClaim(frame.token, childId, leadId, root);
					launches.delete(frame.token);
					save();
				} else if (mailRoute(childId, leadId, root)?.host !== endpoint.id) return;
				send({ t: "claimed", token: frame.token });
				return;
			}
			case "mail": {
				const from = addressedSession(frame.env.from);
				const refusal =
					frame.env.to !== lead || mailRoute(from, leadId, root)?.host !== endpoint.id
						? `no mail route between ${frame.env.from} and ${frame.env.to} through ${endpoint.id}`
						: null;
				if (refusal !== null) {
					send({
						t: "receipt",
						receipt: {
							v: 1,
							id: frame.env.id,
							status: "refused",
							reason: refusal.slice(0, 400),
							at: new Date().toISOString(),
						},
					});
					return;
				}
				void deliverRelayed(frame.env, from, root).then(
					(receipt) => {
						if (receipt !== null) send({ t: "receipt", receipt });
					},
					() => undefined,
				);
				return;
			}
			case "receipt":
				pump.receipt(frame.receipt);
				return;
			case "error": {
				if (frame.ref === undefined) return;
				const waiter = stageWaiters.get(frame.ref);
				if (waiter === undefined) return;
				stageWaiters.delete(frame.ref);
				waiter.reject(new Error(`${endpoint.id} refused the launch: ${frame.reason}`));
				return;
			}
			default:
				return;
		}
	};

	const wanted = (): boolean => !stopped && (launches.size > 0 || routes().length > 0);
	const stopRelay = (): void => {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
		if (retry !== null) {
			clearTimeout(retry);
			retry = null;
		}
		failStages(`the session that owns the mail relay to ${endpoint.id} closed`);
		const proc = child;
		child = null;
		ready = false;
		proc?.stdin.end();
		proc?.kill();
	};
	const retireIfUnwanted = (): void => {
		if (stopped || wanted()) return;
		if (relays.get(key) === relay) relays.delete(key);
		stopRelay();
	};
	const dropped = (proc: ChildProcessWithoutNullStreams, reason: string): void => {
		if (child !== proc) return;
		child = null;
		ready = false;
		pump.reset();
		proc.kill();
		problem = reason;
		failStages(reason);
		if (pruneExpiredLaunches(Date.now())) saveBestEffort();
		if (!wanted()) {
			retireIfUnwanted();
			return;
		}
		retry = setTimeout(() => {
			retry = null;
			void connect();
		}, delay);
		retry.unref();
		delay = Math.min(delay * 2, RECONNECT_MAX_MS);
	};

	const connect = async (): Promise<void> => {
		if (stopped || child !== null) return;
		let args: string[];
		try {
			const { buildSshArgs } = await import("../dispatch/index.js");
			const entry = endpoint.pancodeEntry?.trim() || DEFAULT_PANCODE_ENTRY;
			args = buildSshArgs(endpoint, `${entry} --mail`);
		} catch (err) {
			problem = err instanceof Error ? err.message : String(err);
			failStages(problem);
			retireIfUnwanted();
			return;
		}
		if (stopped || child !== null) return;
		const proc = spawn("ssh", args, { env: process.env });
		child = proc;
		let stderr = "";
		let greeted = false;
		const greet = setTimeout(() => {
			if (!greeted) dropped(proc, `fleet host ${endpoint.id} did not answer the mail relay hello; update it: ${fix}`);
		}, HELLO_WAIT_MS);
		greet.unref();
		const read = relayLineReader(
			(line) => {
				if (child !== proc) return;
				const frame = parseRelayFrame(line);
				if (!greeted) {
					// An older PanCode has no `worker --mail`: whatever it prints first is not this hello.
					if (frame === null || frame.t !== "hello" || frame.proto !== RELAY_PROTOCOL) {
						dropped(proc, `fleet host ${endpoint.id} runs a PanCode with another mail relay; update it: ${fix}`);
						return;
					}
					greeted = true;
					ready = true;
					problem = null;
					delay = RECONNECT_INITIAL_MS;
					keep();
					if (stopped) return;
					for (const launch of launches.values()) send({ t: "launch", record: launch });
					pump.tick();
					return;
				}
				if (frame === null) return dropped(proc, `fleet host ${endpoint.id} sent a line that is no mail relay frame`);
				try {
					onFrame(frame);
				} catch {
					// A file that could not be written now is asked for again: claims and mail are resent.
				}
			},
			() => dropped(proc, `fleet host ${endpoint.id} sent an oversized mail relay frame`),
		);
		proc.stdout.on("data", read);
		proc.stderr.on("data", (chunk: Buffer) => {
			stderr = `${stderr}${chunk.toString("utf8")}`.slice(-STDERR_TAIL_MAX);
		});
		proc.stdin.on("error", () => undefined);
		proc.on("error", (err) => dropped(proc, `ssh to ${endpoint.id} failed: ${err.message}`));
		proc.on("close", (code) => {
			clearTimeout(greet);
			const tail = stderr.replace(/\p{Cc}+/gu, " ").trim();
			const detail = tail.length > 0 ? tail : `exit ${code ?? "by signal"}`;
			dropped(
				proc,
				greeted
					? `the mail relay to ${endpoint.id} dropped: ${detail}`
					: code === 255
						? `ssh to ${endpoint.id} failed: ${detail}`
						: `fleet host ${endpoint.id} runs no mail relay (${detail}); update it: ${fix}`,
			);
		});
		proc.stdin.write(`${JSON.stringify({ t: "hello", proto: RELAY_PROTOCOL, lead } satisfies RelayFrame)}\n`);
	};

	let kept = 0;
	/** A relay serves these files: the week-old sweep leaves them. */
	const keep = (): void => {
		const now = Date.now();
		kept = now;
		const expired = pruneExpiredLaunches(now);
		if (!wanted()) {
			if (expired) saveBestEffort();
			retireIfUnwanted();
			return;
		}
		try {
			touchMailRoutes(routes(), root);
			save();
		} catch {
			// Tried again in an hour.
		}
	};
	const timer = setInterval(() => {
		if (!ready) return;
		try {
			if (Date.now() - kept > KEEP_MS) keep();
			if (stopped) return;
			pump.tick();
		} catch {
			// The outbox is read again on the next tick.
		}
	}, RELAY_TICK_MS);
	timer.unref();
	void connect();

	const relay: Relay = {
		stage(record) {
			launches.set(record.token, record);
			save();
			return new Promise<void>((resolve, reject) => {
				const wait = setTimeout(() => {
					stageWaiters.delete(record.token);
					launches.delete(record.token);
					reject(new Error(problem ?? `fleet host ${endpoint.id} did not stage the launch in ${STAGE_WAIT_MS / 1000} s`));
					saveBestEffort();
					retireIfUnwanted();
				}, STAGE_WAIT_MS);
				wait.unref();
				stageWaiters.set(record.token, {
					resolve() {
						clearTimeout(wait);
						resolve();
					},
					reject(error) {
						clearTimeout(wait);
						launches.delete(record.token);
						reject(error);
						saveBestEffort();
						retireIfUnwanted();
					},
				});
				if (child !== null) {
					send({ t: "launch", record });
					return;
				}
				// A launch does not wait out a backoff: the operator is watching this open.
				if (retry !== null) clearTimeout(retry);
				retry = null;
				void connect();
			});
		},
		stop: stopRelay,
	};
	return relay;
}

/**
 * Stage a launch on a fleet host through this lead's relay to it, starting the relay when it is not running.
 * Resolves once the host says the record is in its `.launch/`; rejects with the reason when it is not.
 */
export async function stageHostLaunch(
	leadId: string,
	endpoint: RelayEndpoint,
	record: LaunchRecord,
	root: string,
): Promise<void> {
	const checked = parseEndpoint(endpoint);
	if (checked === null)
		throw new Error(`fleet host '${endpoint.id}' cannot carry agent mail: its endpoint is malformed`);
	const key = `${leadId}\n${checked.id}`;
	let relay = relays.get(key);
	if (relay === undefined) {
		relay = startRelay(leadId, checked, loadRelay(leadId, checked.id, root)?.launches ?? [], root);
		relays.set(key, relay);
	}
	await relay.stage(record);
}

/** At boot: restart the relays this session owns, one per fleet host it has a routed child or an unclaimed launch on. */
export function resumeMailRelays(leadId: string, root: string): void {
	try {
		sweepMailRoutes(root);
	} catch {
		// Housekeeping only.
	}
	const lead = sessionAddress(leadId);
	const routed = new Set(mailRoutes(root).flatMap((route) => (route.local === lead && route.host ? [route.host] : [])));
	for (const hostId of relayHosts(leadId, root)) {
		const key = `${leadId}\n${hostId}`;
		if (relays.has(key)) continue;
		const saved = loadRelay(leadId, hostId, root);
		if (saved === null || (saved.launches.length === 0 && !routed.has(hostId))) continue;
		relays.set(key, startRelay(leadId, saved.endpoint, saved.launches, root));
	}
}

/** The session closed: its relays stop. Routes and outboxes stay for its next boot. */
export function closeMailRelays(leadId: string): void {
	for (const [key, relay] of [...relays]) {
		if (!key.startsWith(`${leadId}\n`)) continue;
		relays.delete(key);
		relay.stop();
	}
}
