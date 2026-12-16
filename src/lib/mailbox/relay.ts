// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The mail relay: agent mail between a lead session and the sessions it started on a fleet host, over one
 * `ssh -T <host> <pancodeEntry> --mail` per lead session and host. This module is the wire (NDJSON frames, one per
 * line, each at most 256 KiB), the outbox pump both ends share, and the host end, which `pancode worker --mail`
 * runs. The lead end is `src/domains/agentives/mail-relay.ts`.
 *
 * Frames, lead to host (L) and host to lead (H):
 *
 *   hello   L,H  {"t":"hello","proto":1,"lead":"session:<id>"} then {"t":"hello","proto":1,"host":"<hostname>"}
 *   launch  L    {"t":"launch","record":<LaunchRecord>}         stage it in this host's `.launch/`
 *   staged  H    {"t":"staged","token":"<token>"}
 *   claim   H    {"t":"claim","token":"<token>","child":"session:<id>"}   resent until acknowledged
 *   claimed L    {"t":"claimed","token":"<token>"}
 *   mail    L,H  {"t":"mail","env":<Envelope>}                  one at a time per receiver, with its original id
 *   receipt L,H  {"t":"receipt","receipt":<MailReceipt>}        the receiver's own admission answer
 *   error   L,H  {"t":"error","reason":"...","ref":"<token>"}   `ref` names the launch a refusal is about
 *
 * Nothing is trusted from the wire: every frame is parsed with the envelope, launch and receipt parsers before a
 * file is written, an envelope must travel between the pair its route was made for, and operator mail never
 * crosses. Admission stays the receiver's mail host's; the relay only moves what `postEnvelope` would.
 */
import { hostname } from "node:os";
import {
	addressedSession,
	type Envelope,
	isSessionAddress,
	type LaunchRecord,
	type MailReceipt,
	parseEnvelope,
	parseLaunchRecord,
	parseMailReceipt,
	type SessionAddress,
} from "./envelope.js";
import {
	awaitReceipt,
	expectRoutedLaunch,
	launchedSession,
	mailboxRoot,
	mailRoute,
	mailRoutes,
	postEnvelope,
	routedLaunches,
	routedOutbox,
	settleRouted,
	settleRoutedLaunch,
	stageLaunch,
	sweepMailRoutes,
	touchMailRoutes,
} from "./store.js";

/** Bumped when a frame changes meaning; both ends refuse mail across a mismatch. */
export const RELAY_PROTOCOL = 1;
const RELAY_LINE_MAX_BYTES = 256 * 1024;
/** How often an end looks at its outbox and its pending claims. */
export const RELAY_TICK_MS = 500;
/** An envelope or a claim with no answer is sent again after this long. */
const RELAY_RESEND_MS = 20_000;
/** How long the receiving end waits for its mail host's admission before it leaves the resend to the sender. */
const RELAY_ADMISSION_WAIT_MS = 15_000;
/** How often a connected host end marks its routes as served. */
const RELAY_KEEP_MS = 60 * 60 * 1000;
const LAUNCH_TOKEN = /^[0-9a-f]{32}$/u;

export type RelayFrame =
	| { t: "hello"; proto: number; lead?: SessionAddress; host?: string }
	| { t: "launch"; record: LaunchRecord }
	| { t: "staged"; token: string }
	| { t: "claim"; token: string; child: SessionAddress }
	| { t: "claimed"; token: string }
	| { t: "mail"; env: Envelope }
	| { t: "receipt"; receipt: MailReceipt }
	| { t: "error"; reason: string; ref?: string };

/** One line off the wire as a frame, or null when it is none. */
export function parseRelayFrame(line: string): RelayFrame | null {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return null;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const frame = value as {
		t?: unknown;
		proto?: unknown;
		lead?: unknown;
		host?: unknown;
		record?: unknown;
		token?: unknown;
		child?: unknown;
		env?: unknown;
		receipt?: unknown;
		reason?: unknown;
		ref?: unknown;
	};
	const token = typeof frame.token === "string" && LAUNCH_TOKEN.test(frame.token) ? frame.token : null;
	switch (frame.t) {
		case "hello": {
			if (typeof frame.proto !== "number" || !Number.isSafeInteger(frame.proto)) return null;
			const lead = typeof frame.lead === "string" && isSessionAddress(frame.lead) ? frame.lead : undefined;
			const host = typeof frame.host === "string" ? frame.host.slice(0, 255) : undefined;
			return {
				t: "hello",
				proto: frame.proto,
				...(lead !== undefined ? { lead } : {}),
				...(host !== undefined ? { host } : {}),
			};
		}
		case "launch": {
			const record = parseLaunchRecord(frame.record);
			return record === null ? null : { t: "launch", record };
		}
		case "staged":
			return token === null ? null : { t: "staged", token };
		case "claimed":
			return token === null ? null : { t: "claimed", token };
		case "claim":
			return token === null || typeof frame.child !== "string" || !isSessionAddress(frame.child)
				? null
				: { t: "claim", token, child: frame.child };
		case "mail": {
			const parsed = parseEnvelope(frame.env);
			return parsed.ok ? { t: "mail", env: parsed.value } : null;
		}
		case "receipt": {
			const receipt = parseMailReceipt(frame.receipt);
			return receipt === null ? null : { t: "receipt", receipt };
		}
		case "error":
			return typeof frame.reason !== "string"
				? null
				: {
						t: "error",
						reason: frame.reason.slice(0, 400),
						...(typeof frame.ref === "string" && LAUNCH_TOKEN.test(frame.ref) ? { ref: frame.ref } : {}),
					};
		default:
			return null;
	}
}

/**
 * Split a byte stream into lines for `onLine`. A line over the bound is never buffered whole: `onOverflow` is
 * called once and the reader takes nothing more.
 */
export function relayLineReader(onLine: (line: string) => void, onOverflow: () => void): (chunk: Buffer) => void {
	let pending: Buffer[] = [];
	let size = 0;
	let dead = false;
	return (chunk) => {
		let rest = chunk;
		while (!dead) {
			const end = rest.indexOf(0x0a);
			if (size + (end === -1 ? rest.length : end) > RELAY_LINE_MAX_BYTES) {
				dead = true;
				pending = [];
				onOverflow();
				return;
			}
			if (end === -1) {
				if (rest.length > 0) {
					pending.push(rest);
					size += rest.length;
				}
				return;
			}
			const line = Buffer.concat([...pending, rest.subarray(0, end)]).toString("utf8");
			pending = [];
			size = 0;
			rest = rest.subarray(end + 1);
			if (line.trim().length > 0) onLine(line);
		}
	};
}

function refusedReceipt(id: string, reason: string): MailReceipt {
	return { v: 1, id, status: "refused", reason: reason.slice(0, 400), at: new Date().toISOString() };
}

/**
 * Hand one envelope that came over the relay to its receiver's own mailbox and wait for that host's admission.
 * `peerId` is the session the other end speaks for. Null when the receiver has not answered yet: the sender keeps
 * the envelope and sends it again, and the receiver's ledger takes an id once.
 */
export async function deliverRelayed(envelope: Envelope, peerId: string, root: string): Promise<MailReceipt | null> {
	const to = addressedSession(envelope.to);
	if (envelope.operator === true)
		return refusedReceipt(envelope.id, "a relay carries agent mail only, never operator mail");
	if (addressedSession(envelope.from) !== peerId || mailRoute(peerId, to, root) === null)
		return refusedReceipt(envelope.id, `no mail route between ${envelope.from} and ${envelope.to}`);
	const problem = postEnvelope(envelope, root);
	if (problem !== null) return refusedReceipt(envelope.id, problem);
	return awaitReceipt(to, envelope.id, RELAY_ADMISSION_WAIT_MS, root);
}

interface RelayPump {
	/** Send the oldest waiting envelope of each peer that has none in flight. */
	tick(): void;
	/** The other end answered one. */
	receipt(receipt: MailReceipt): void;
	/** The link dropped: what was in flight is sent again on the next one. */
	reset(): void;
}

/**
 * Carry routed outboxes over a relay, one envelope at a time per peer. An envelope leaves its outbox only when the
 * receipt is written; one that may not travel (malformed, operator mail, not this route's pair) is refused here.
 */
export function createRelayPump(options: {
	root: string;
	/** The routed peers this end sends for. */
	peers(): string[];
	/** False when the link is down. */
	send(frame: RelayFrame): boolean;
}): RelayPump {
	const { root } = options;
	const inflight = new Map<string, { id: string; at: number }>();
	const tick = (): void => {
		for (const peerId of options.peers()) {
			const flying = inflight.get(peerId);
			if (flying !== undefined && Date.now() - flying.at < RELAY_RESEND_MS) continue;
			for (const entry of routedOutbox(peerId, root)) {
				const parsed = parseEnvelope(entry.value);
				const refusal = !parsed.ok
					? `malformed envelope: ${parsed.reason}`
					: parsed.value.id !== entry.id || parsed.value.to !== `session:${peerId}`
						? "the envelope is not addressed to this route's peer"
						: parsed.value.operator === true
							? "a relay carries agent mail only, never operator mail"
							: mailRoute(peerId, addressedSession(parsed.value.from), root) === null
								? `no mail route between ${parsed.value.from} and ${parsed.value.to}`
								: null;
				if (refusal !== null || !parsed.ok) {
					settleRouted(peerId, refusedReceipt(entry.id, refusal ?? "malformed envelope"), root);
					continue;
				}
				if (options.send({ t: "mail", env: parsed.value })) inflight.set(peerId, { id: entry.id, at: Date.now() });
				break;
			}
		}
	};
	return {
		tick,
		receipt(receipt) {
			for (const peerId of options.peers()) {
				if (!routedOutbox(peerId, root).some((entry) => entry.id === receipt.id)) continue;
				settleRouted(peerId, receipt, root);
				if (inflight.get(peerId)?.id === receipt.id) inflight.delete(peerId);
			}
			tick();
		},
		reset() {
			inflight.clear();
		},
	};
}

/**
 * The host end of a relay, as `pancode worker --mail` runs it: frames on stdin, frames on stdout, until stdin ends.
 * It stages the launches its lead sends, reports each claim until the lead acknowledges it, delivers the lead's mail
 * to its children here, and carries what those children post to their lead.
 */
export function runMailRelayHost(
	io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream } = process,
	root: string = mailboxRoot(),
): Promise<number> {
	return new Promise((resolve) => {
		let leadId: string | null = null;
		let done = false;
		const claimsSent = new Map<string, number>();
		let kept = Date.now();
		const send = (frame: RelayFrame): boolean => {
			if (done) return false;
			io.stdout.write(`${JSON.stringify(frame)}\n`);
			return true;
		};
		const pump = createRelayPump({ root, peers: () => (leadId === null ? [] : [leadId]), send });
		const finish = (code: number): void => {
			if (done) return;
			done = true;
			clearInterval(timer);
			resolve(code);
		};
		const fail = (reason: string): void => {
			send({ t: "error", reason });
			finish(1);
		};
		const tick = (): void => {
			if (leadId === null || done) return;
			try {
				if (Date.now() - kept > RELAY_KEEP_MS) {
					// A relay serves these routes: the week-old sweep leaves them.
					kept = Date.now();
					const lead = `session:${leadId}`;
					touchMailRoutes(
						mailRoutes(root).filter((route) => route.peer === lead),
						root,
					);
				}
				for (const token of routedLaunches(leadId, root)) {
					const child = launchedSession(token, root);
					const last = claimsSent.get(token);
					if (child === null || (last !== undefined && Date.now() - last < RELAY_RESEND_MS)) continue;
					const address: SessionAddress = `session:${child}`;
					if (!isSessionAddress(address)) continue;
					if (mailRoute(leadId, child, root) === null) continue;
					claimsSent.set(token, Date.now());
					send({ t: "claim", token, child: address });
				}
				pump.tick();
			} catch {
				// A file another process holds at this instant is read again on the next tick.
			}
		};
		const timer = setInterval(tick, RELAY_TICK_MS);
		const serve = (lead: string, frame: RelayFrame): void => {
			switch (frame.t) {
				case "launch": {
					const { record } = frame;
					if (record.createdBy !== `session:${lead}`) {
						send({ t: "error", reason: "a relay stages only its own lead's launches", ref: record.token });
						return;
					}
					try {
						// A launch sent again after a drop is staged once: a claimed one is only reported.
						if (launchedSession(record.token, root) === null) stageLaunch(record, root);
						expectRoutedLaunch(lead, record.token, root);
					} catch (err) {
						const reason = err instanceof Error ? err.message : String(err);
						send({ t: "error", reason: reason.slice(0, 400), ref: record.token });
						return;
					}
					send({ t: "staged", token: frame.record.token });
					return;
				}
				case "claimed":
					claimsSent.delete(frame.token);
					settleRoutedLaunch(lead, frame.token, root);
					return;
				case "mail":
					void deliverRelayed(frame.env, lead, root).then(
						(receipt) => {
							if (receipt !== null) send({ t: "receipt", receipt });
						},
						() => undefined,
					);
					return;
				case "receipt":
					pump.receipt(frame.receipt);
					return;
				default:
					return;
			}
		};
		const onLine = (line: string): void => {
			if (done) return;
			const frame = parseRelayFrame(line);
			if (frame === null) {
				fail("not a mail relay frame");
				return;
			}
			if (leadId === null) {
				if (frame.t !== "hello" || frame.lead === undefined) {
					fail("a mail relay starts with hello");
					return;
				}
				send({ t: "hello", proto: RELAY_PROTOCOL, host: hostname() });
				if (frame.proto !== RELAY_PROTOCOL) {
					fail(`this host speaks mail relay protocol ${RELAY_PROTOCOL}, the lead ${frame.proto}`);
					return;
				}
				leadId = addressedSession(frame.lead);
				try {
					sweepMailRoutes(root);
					touchMailRoutes(
						mailRoutes(root).filter((route) => route.peer === frame.lead),
						root,
					);
				} catch {
					// Housekeeping only.
				}
				tick();
				return;
			}
			try {
				serve(leadId, frame);
			} catch (err) {
				send({ t: "error", reason: (err instanceof Error ? err.message : String(err)).slice(0, 400) });
			}
		};
		const read = relayLineReader(onLine, () => fail(`a mail relay frame is at most ${RELAY_LINE_MAX_BYTES} bytes`));
		io.stdin.on("data", (chunk: Buffer | string) => read(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
		io.stdin.on("end", () => finish(0));
		io.stdin.on("error", () => finish(1));
		io.stdout.on("error", () => finish(1));
	});
}
