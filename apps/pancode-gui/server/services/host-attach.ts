// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { createAdaptorServer } from "@hono/node-server";
import type { HostAttachment } from "../../contracts/hosts.js";
import type { HostAttachmentsApi, HostRoute } from "../http/routes-hosts.js";
import { attachPipe } from "../launcher/attach-pipe.js";
import { type LaunchIdentity, type RemoteServerMeta, remoteServerMeta } from "../local-server.js";
import { AI_AGENT_NAME, startedUnderPancodeAgent } from "../pancode/http-shims.js";
import { startSshCommand, startSshForward, stopPancodeCommand } from "../process-policy.js";
import {
	type BuildIdentity,
	FORWARD_HELD_LINE,
	parseReadyLine,
	REMOTE_GUI_IDLE_MS,
	reconnectDelayMs,
	remoteGuiCommand,
	versionGate,
} from "../ssh-model.js";
import type { HostEndpoint } from "../worker/protocol.js";
import type { EventHub } from "./event-hub.js";
import { fingerprint } from "./operations.js";
import { AppProblem } from "./problem.js";

export interface HostAttachDeps {
	/** The registry's SSH destinations, read each time so a host added meanwhile can be opened. */
	endpoints(): Promise<HostEndpoint[]>;
	/** This server's own version and build, which the host's must match. */
	local(): BuildIdentity;
	hub: EventHub;
	env?: NodeJS.ProcessEnv;
	idleMs?: number;
	readyTimeoutMs?: number;
	metaTimeoutMs?: number;
}

/** Both channels are owned children started by process-policy, the one module that may spawn. */
type ChildProcess = ReturnType<typeof startSshCommand>["child"] | ReturnType<typeof startSshForward>["child"];
type Owned = { child: ChildProcess; birthToken: string | null };
type Live = {
	endpoint: HostEndpoint;
	identity: LaunchIdentity;
	closePipe?: () => void;
	command: Owned | null;
	forward: Owned | null;
	localPort: number | null;
	remotePort: number | null;
};
type Entry = {
	attachment: HostAttachment;
	live: Live | null;
	timer: ReturnType<typeof setTimeout> | null;
	/** Consecutive failed connections since the operator last opened the machine. */
	failures: number;
};

const READY_OUTPUT_LIMIT = 64 * 1024;

/** A free loopback port for the forward's local end; the only listener this app opens besides its own. */
function freeLoopbackPort(): Promise<number> {
	const probe = createAdaptorServer({ fetch: () => new Response(null, { status: 404 }) });
	return new Promise((resolve, reject) => {
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as AddressInfo;
			probe.close(() => resolve(port));
		});
	});
}

/** The remote port from the command channel's ready line; rejects when ssh ends or stays silent first. */
class UnsupportedAttach extends Error {}
type Ready = { port: number; borrowed: boolean };
export function readyPort(
	child: ChildProcess,
	timeoutMs: number,
	subject = "PanCode on the host",
	channel = "ssh",
): Promise<Ready> {
	return new Promise((resolve, reject) => {
		let pending = "";
		let received = 0;
		let diagnostic = "";
		const onStderr = (chunk: Buffer) => {
			diagnostic = (diagnostic + chunk.toString("utf8")).slice(-2048);
		};
		const finish = (result: Ready | Error) => {
			clearTimeout(timer);
			child.stderr?.off("data", onStderr);
			child.stdout?.removeListener("data", onData);
			child.removeListener("exit", onExit);
			child.removeListener("error", onError);
			if (result instanceof Error) reject(result);
			else resolve(result);
		};
		const timer = setTimeout(
			() => finish(new Error(`${subject} did not report ready within ${Math.round(timeoutMs / 1000)} s.`)),
			timeoutMs,
		);
		timer.unref();
		const onData = (chunk: Buffer) => {
			received += chunk.length;
			if (received > READY_OUTPUT_LIMIT) {
				finish(new Error(`${subject} printed too much before reporting ready.`));
				return;
			}
			pending += chunk.toString("utf8");
			const lines = pending.split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) {
				if (line === "[pancode:gui] ambiguous") {
					finish(new Error("Multiple live GUI servers share the remote state root. Stop the extra apps and retry."));
					return;
				}
				const borrowed = /^\[pancode:gui\] borrowed ([1-9]\d{0,4})$/u.exec(line);
				const port = borrowed ? Number(borrowed[1]) : parseReadyLine(line);
				if (port !== null && port <= 65535) {
					finish({ port, borrowed: !!borrowed });
					return;
				}
			}
		};
		const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
			finish(
				diagnostic.includes("Unknown option '--attach-running'")
					? new UnsupportedAttach()
					: new Error(`${channel} ended (${code ?? signal ?? "unknown"}) before ${subject} was ready.`),
			);
		};
		const onError = (error: Error) => finish(new Error(`${channel} could not start: ${error.message}`));
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onStderr).resume();
		child.once("exit", onExit);
		child.once("error", onError);
	});
}

/**
 * Resolves once ssh says it holds the forward's local port. Until then whatever answers on that port
 * may be another account's listener, which must never see this app's proof or the host's credential.
 */
function forwardHeld(child: ChildProcess, timeoutMs: number): Promise<void> {
	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		const finish = (error?: Error) => {
			clearTimeout(timer);
			child.stdout?.removeListener("data", onData);
			child.removeListener("exit", onExit);
			child.removeListener("error", onError);
			if (error) reject(error);
			else resolve();
		};
		const timer = setTimeout(
			() => finish(new Error(`The SSH forward did not take its local port within ${Math.round(timeoutMs / 1000)} s.`)),
			timeoutMs,
		);
		timer.unref();
		const onData = (chunk: Buffer) => {
			stdout = (stdout + chunk.toString("utf8")).slice(-4096);
			if (stdout.split(/\r?\n/).includes(FORWARD_HELD_LINE)) finish();
		};
		const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
			const last = stderr.trim().split("\n").at(-1) ?? "";
			finish(
				new Error(
					`The SSH forward ended (${code ?? signal ?? "unknown"}) before it held its local port${last ? `: ${last}` : "."}`,
				),
			);
		};
		const onError = (error: Error) => finish(new Error(`ssh could not start: ${error.message}`));
		child.stdout?.on("data", onData);
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-4096);
		});
		child.once("exit", onExit);
		child.once("error", onError);
	});
}

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

function exited(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function sleep(ms: number) {
	await new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
}

/**
 * One attachment per registered host: borrow its verified GUI or launch a private one on demand.
 * This app owns the SSH channels, never the borrowed listener.
 */
export class HostAttachments implements HostAttachmentsApi {
	private readonly entries = new Map<string, Entry>();
	private readonly startedAt = new Date().toISOString();
	private reading: Promise<HostEndpoint[]> | null = null;
	private stopped = false;
	constructor(private readonly deps: HostAttachDeps) {}

	async list(): Promise<HostAttachment[]> {
		const endpoints = await this.registry();
		return endpoints.map((endpoint) => this.entries.get(endpoint.id)?.attachment ?? this.detached(endpoint));
	}

	async attach(id: string, expectedKey?: string): Promise<HostAttachment> {
		if (this.stopped) throw new AppProblem("unavailable", "PanCode is stopping.");
		// An Open must not authorize against a registry read already in flight before the click.
		if (this.reading) await this.reading;
		const endpoint = (await this.registry()).find((candidate) => candidate.id === id);
		if (this.stopped) throw new AppProblem("unavailable", "PanCode is stopping.");
		if (!endpoint) throw new AppProblem("not_found", `No fleet host is registered as ${id}.`);
		if (expectedKey !== undefined && fingerprint(endpoint) !== expectedKey)
			throw new AppProblem("conflict", "The registered SSH destination changed. Refresh Hosts before opening it.");
		const current = this.entries.get(id);
		if (current && (current.attachment.state === "ready" || current.attachment.state === "connecting"))
			return current.attachment;
		// An explicit open starts over, whatever the earlier run ended in, and resets the backoff.
		return this.start(endpoint, 0).attachment;
	}

	/**
	 * Stop and drop the attachment of a host that left the registry, so the proxy refuses it from now
	 * on. The GUI's own remove calls this at once; a removal made elsewhere lands at the next read.
	 */
	forget(id: string): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		if (entry.timer) clearTimeout(entry.timer);
		entry.timer = null;
		this.teardown(entry);
		this.entries.delete(id);
		entry.attachment = {
			...entry.attachment,
			state: "detached",
			since: new Date().toISOString(),
			detail: null,
			attempt: 0,
			retryAt: null,
			remote: null,
		};
		this.publish(entry);
	}

	/** Inspection alone exposes state, never a forward or its identity. */
	route(id: string): Pick<HostRoute, "kind"> | null;
	route(id: string, expected: string | null): HostRoute | null;
	route(id: string, expected?: string | null): HostRoute | Pick<HostRoute, "kind"> | null {
		const entry = this.entries.get(id);
		if (!entry || this.stopped) return null;
		if (expected !== undefined && entry.attachment.endpointKey !== expected)
			throw new AppProblem("conflict", "The registered destination changed. Select the host again before continuing.");
		const state = entry.attachment.state;
		if (state !== "ready") return { kind: "pending", state };
		const live = entry.live;
		if (live?.localPort && live.remotePort && live.forward && live.command) {
			if (running(live.forward.child) && running(live.command.child)) {
				if (expected === undefined) return { kind: "ready" };
				return { kind: "ready", port: live.localPort, remotePort: live.remotePort, token: live.identity };
			}
		}
		return { kind: "pending", state: "connecting" };
	}

	async stopAll(): Promise<void> {
		this.stopped = true;
		const children: ChildProcess[] = [];
		for (const entry of this.entries.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.timer = null;
			children.push(...this.teardown(entry));
		}
		await Promise.race([Promise.all(children.map(exited)), sleep(2_000)]);
		for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}

	/** Overlapping reads share the same inventory lookup, never a previously settled result. */
	private registry(): Promise<HostEndpoint[]> {
		this.reading ??= this.deps
			.endpoints()
			.then((endpoints) => {
				const registered = new Map(endpoints.map((endpoint) => [endpoint.id, endpoint]));
				for (const [id, entry] of this.entries) {
					if (!isDeepStrictEqual(registered.get(id), entry.live?.endpoint)) this.forget(id);
				}
				return endpoints;
			})
			.finally(() => {
				this.reading = null;
			});
		return this.reading;
	}

	private detached(endpoint: HostEndpoint): HostAttachment {
		return {
			id: endpoint.id,
			endpointKey: fingerprint(endpoint),
			destination: `${endpoint.user ? `${endpoint.user}@` : ""}${endpoint.host}${endpoint.port !== null ? ` · port ${endpoint.port}` : ""}`,
			host: endpoint.host,
			state: "detached",
			since: this.startedAt,
			detail: null,
			attempt: 0,
			retryAt: null,
			remote: null,
		};
	}

	private start(endpoint: HostEndpoint, failures: number): Entry {
		const previous = this.entries.get(endpoint.id);
		if (previous?.timer) clearTimeout(previous.timer);
		const entry: Entry = {
			attachment: {
				...this.detached(endpoint),
				state: "connecting",
				since: new Date().toISOString(),
				attempt: failures,
			},
			live: {
				endpoint: { ...endpoint },
				// Fresh per attachment, delivered on stdin and kept only here; it never reaches a log or the browser.
				identity: randomBytes(32).toString("base64url"),
				command: null,
				forward: null,
				localPort: null,
				remotePort: null,
			},
			timer: null,
			failures,
		};
		this.entries.set(endpoint.id, entry);
		this.publish(entry);
		void this.connect(entry).catch((error: unknown) => {
			if (!this.current(entry)) return;
			if (error instanceof UnsupportedAttach)
				this.mismatch(
					entry,
					`The host does not support GUI attachment. Install this build there with: pancode fleet hosts install ${endpoint.id} --yes`,
					null,
				);
			else this.fail(entry, error instanceof Error ? error.message : String(error));
		});
		return entry;
	}

	private current(entry: Entry) {
		return !this.stopped && this.entries.get(entry.attachment.id) === entry;
	}

	private async connect(entry: Entry): Promise<void> {
		const live = entry.live;
		if (!live || typeof live.identity !== "string") return;
		const env = this.deps.env ?? process.env;
		const serve = remoteGuiCommand(live.endpoint.pancodeEntry, this.deps.idleMs ?? REMOTE_GUI_IDLE_MS, true);
		// The remote server judges its own start, so it is told when an agent started this one.
		const command = startSshCommand(
			live.endpoint,
			startedUnderPancodeAgent() ? `AI_AGENT=${AI_AGENT_NAME} ${serve}` : serve,
			env,
		);
		live.command = command;
		// A channel that dies before reading its token raises EPIPE here; the exit itself is what gets reported.
		command.child.stdin?.on("error", () => {});
		command.child.stdin?.write(`${live.identity}\n`);
		const { port: remotePort, borrowed } = await readyPort(command.child, this.deps.readyTimeoutMs ?? 30_000);
		if (!this.current(entry)) return;
		if (borrowed) {
			if (!command.child.stdin || !command.child.stdout) throw new Error("Missing SSH command pipe.");
			const pipe = attachPipe(remotePort, command.child.stdout, command.child.stdin);
			live.identity = pipe.identity;
			live.closePipe = pipe.close;
		}
		live.remotePort = remotePort;
		// Keep the channel's pipes draining so the remote never blocks on a full pipe.
		command.child.stdout?.on("data", () => {});
		command.child.once("exit", (code) => this.channelExited(entry, "command", code));
		const localPort = await freeLoopbackPort();
		if (!this.current(entry)) return;
		live.localPort = localPort;
		const forward = startSshForward(live.endpoint, localPort, remotePort, env);
		live.forward = forward;
		const held = forwardHeld(forward.child, this.deps.readyTimeoutMs ?? 30_000);
		forward.child.stdout?.on("data", () => {});
		forward.child.stderr?.on("data", () => {});
		forward.child.once("exit", (code) => this.channelExited(entry, "forward", code));
		await held;
		if (!this.current(entry)) return;
		const remote = await this.waitForMeta(entry, localPort, remotePort, live.identity, forward.child);
		if (!this.current(entry)) return;
		// A forward gone meanwhile left the port to whoever takes it, so no answer there counts.
		if (!running(command.child)) throw new Error("The SSH command ended during attachment.");
		if (!running(forward.child)) throw new Error("The SSH forward ended before PanCode on the host answered through it.");
		if (!remote) throw new Error("PanCode on the host did not answer through the SSH forward.");
		const gate = versionGate(entry.attachment.id, this.deps.local(), remote);
		if (!gate.ok) return this.mismatch(entry, gate.detail, remote);
		// A successful open leaves nothing of an earlier failure or idle exit behind.
		entry.failures = 0;
		entry.attachment = {
			...entry.attachment,
			state: "ready",
			since: new Date().toISOString(),
			detail: null,
			attempt: 0,
			retryAt: null,
			remote,
		};
		this.publish(entry);
	}

	private mismatch(entry: Entry, detail: string, remote: RemoteServerMeta | null) {
		this.teardown(entry);
		entry.attachment = {
			...entry.attachment,
			state: "version-mismatch",
			since: new Date().toISOString(),
			detail,
			retryAt: null,
			remote,
		};
		this.publish(entry);
	}

	private async waitForMeta(
		entry: Entry,
		port: number,
		listenerPort: number,
		token: LaunchIdentity,
		forward: ChildProcess,
	): Promise<RemoteServerMeta | null> {
		const deadline = performance.now() + (this.deps.metaTimeoutMs ?? 10_000);
		while (performance.now() < deadline && this.current(entry) && running(forward)) {
			const meta = await remoteServerMeta(port, listenerPort, token);
			if (meta) return meta;
			await sleep(200);
		}
		return null;
	}

	private channelExited(entry: Entry, channel: "command" | "forward", code: number | null) {
		if (!this.current(entry) || entry.attachment.state !== "ready") return;
		// The host's GUI stopping itself after idling is the normal end; the next open starts it again.
		if (channel === "command" && code === 0 && typeof entry.live?.identity === "string") {
			this.teardown(entry);
			entry.attachment = {
				...entry.attachment,
				state: "detached",
				since: new Date().toISOString(),
				detail: null,
				retryAt: null,
				remote: null,
			};
			this.publish(entry);
			return;
		}
		this.fail(entry, `The SSH ${channel} channel to ${entry.attachment.host} ended (${code ?? "signal"}).`);
	}

	private fail(entry: Entry, detail: string) {
		this.teardown(entry);
		const failures = entry.failures + 1;
		entry.failures = failures;
		const delay = reconnectDelayMs(failures);
		entry.attachment = {
			...entry.attachment,
			state: "failed",
			since: new Date().toISOString(),
			detail: delay === null ? `${detail} Reconnecting stopped; open the host again to retry.` : detail,
			attempt: failures,
			retryAt: delay === null ? null : new Date(Date.now() + delay).toISOString(),
			remote: null,
		};
		this.publish(entry);
		if (delay === null) return;
		entry.timer = setTimeout(() => {
			entry.timer = null;
			if (!this.current(entry)) return;
			void this.registry()
				.then((endpoints) => {
					const endpoint = endpoints.find(({ id }) => id === entry.attachment.id);
					if (endpoint && this.current(entry)) this.start(endpoint, failures);
				})
				.catch(() => {
					if (this.current(entry)) this.forget(entry.attachment.id);
				});
		}, delay);
		entry.timer.unref();
	}

	/** EOF stops the remote helper or private server. A borrowed listener has no channel to tear down. */
	private teardown(entry: Entry): ChildProcess[] {
		const live = entry.live;
		if (!live) return [];
		live.closePipe?.();
		delete live.closePipe;
		const children: ChildProcess[] = [];
		for (const owned of [live.command, live.forward]) {
			if (!owned) continue;
			children.push(owned.child);
			owned.child.stdin?.end();
			stopPancodeCommand(owned.child, owned.birthToken, "SIGTERM");
			const child = owned.child,
				birthToken = owned.birthToken;
			setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) stopPancodeCommand(child, birthToken, "SIGKILL");
			}, 1_000).unref();
		}
		live.command = null;
		live.forward = null;
		live.localPort = null;
		live.remotePort = null;
		return children;
	}

	private publish(entry: Entry) {
		this.deps.hub.publish({ type: "host.attach", payload: entry.attachment });
	}
}
