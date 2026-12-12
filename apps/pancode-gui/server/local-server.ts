// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setTimeout } from "node:timers/promises";
import { launcherProof, sameSecret, serverProof } from "./launch-proof.js";
import { listenPorts } from "./launcher/ports.js";
import type { WindowAnswer } from "./relaunch-model.js";

/** What a ready background app reports about itself; `pancode` is the version its process loaded. */
export interface LocalServerMeta {
	pancode: string;
	idle?: boolean;
	/** The build id its process loaded, when it reports one; one version string can name two builds. */
	build?: string | null;
	/** The port that answered, which is the fallback port when the configured one was busy. */
	port?: number;
	/** The published HTTPS tailnet origin when `--tailnet` is active, or null. */
	tailnetOrigin?: string | null;
	/** One plain sentence explaining why `--tailnet` could not publish, or null. */
	tailnetError?: string | null;
}

/** Readiness checks are the sole app-owned socket client: fixed loopback, fixed path, no redirects. */
export async function localServerReady(port: number, token: string) {
	return (await findLocalServer(port, token)) !== null;
}

/** The app configured for `port`, wherever it is listening: its own port first, then the documented fallback. */
export async function findLocalServer(port: number, token: string) {
	for (const candidate of listenPorts(port)) {
		const meta = await localServerMeta(candidate, token);
		if (meta) return meta;
	}
	return null;
}

export interface PipeIdentity {
	readonly id: string;
	readonly port: number;
	proof(challenge: string): Promise<{ launcher: string; server: string } | null>;
}
export type LaunchIdentity = string | PipeIdentity;

function identity(port: number, token: LaunchIdentity) {
	if (
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65535 ||
		(typeof token === "string" && !/^[\w-]{32,256}$/.test(token))
	)
		throw new Error("Invalid local server identity.");
}

interface JsonAnswer {
	status: number;
	value: Record<string, unknown> | null;
	/** The client an authenticated answer names (`X-Pancode-Client`); only the app that issued the credential knows it. */
	client: string | null;
}

/**
 * One small JSON exchange with an app listener: fixed loopback, no redirects, a bounded body. Each exchange opens
 * its own connection: a keep-alive pool can hand Node 22's request the socket of an app that has since closed, which
 * fails the exchange instead of asking whatever listens on the port now.
 */
function exchange(
	port: number,
	listenerPort: number,
	method: "GET" | "POST",
	path: string,
	bearer: string | null,
	body?: unknown,
	authority = listenerPort === 80 ? "127.0.0.1" : `127.0.0.1:${listenerPort}`,
): Promise<JsonAnswer | null> {
	const payload = body === undefined ? undefined : JSON.stringify(body);
	return new Promise((resolve) => {
		const req = request(
			{
				hostname: "127.0.0.1",
				port,
				path,
				method,
				agent: false,
				// Set before the socket connects, so a connect nothing answers is bounded too.
				timeout: 1000,
				headers: {
					...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }),
					Host: authority,
					...(payload === undefined
						? {}
						: {
								"Content-Type": "application/json",
								"Content-Length": Buffer.byteLength(payload),
								"Idempotency-Key": randomUUID(),
							}),
				},
			},
			(response) => {
				let text = "";
				response.on("data", (chunk: Buffer) => {
					text += chunk.toString("utf8");
					if (text.length > 8192) req.destroy();
				});
				response.on("error", () => resolve(null));
				response.on("end", () => {
					let value: unknown = null;
					try {
						value = JSON.parse(text);
					} catch {
						// A body that is not JSON answers with its status alone.
					}
					const client = response.headers["x-pancode-client"];
					resolve({
						status: response.statusCode ?? 0,
						value: value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null,
						client: typeof client === "string" ? client : null,
					});
				});
			},
		);
		// A peer trickling bytes must not stretch a proof exchange indefinitely.
		const deadline = globalThis.setTimeout(() => req.destroy(), 1500);
		req.once("close", () => globalThis.clearTimeout(deadline));
		req.on("error", () => resolve(null));
		req.on("timeout", () => {
			req.destroy();
			resolve(null);
		});
		req.end(payload);
	});
}

interface Held {
	clientId: string;
	credential: string;
	refreshAt: number;
}
/** Credentials this process holds on app listeners, by listener, launch token and caller. */
const held = new Map<string, Held>();
const opening = new Map<string, Promise<Held | null>>();
const HELD_MAX = 512;

/**
 * This process's own credential on the app at `port`, opened with a proof of its launch token bound to
 * `listenerPort` and rotated when the app says to. The launch token itself is never sent: whatever owns the port
 * (another user's listener included) sees only a proof the real app on any other port refuses, and a
 * listener that cannot prove the token back is not this app. Null when nothing answers as this app.
 */
export async function clientCredential(
	port: number,
	listenerPort: number,
	token: LaunchIdentity,
	label: string,
	caller = "",
): Promise<string | null> {
	return (await openCredential(port, listenerPort, token, label, caller))?.credential ?? null;
}
function credentialKey(port: number, listenerPort: number, token: LaunchIdentity, caller: string) {
	return `${port}:${listenerPort}:${typeof token === "string" ? token : `pipe:${token.id}`}:${caller}`;
}
async function openCredential(
	port: number,
	listenerPort: number,
	token: LaunchIdentity,
	label: string,
	caller: string,
): Promise<Held | null> {
	identity(port, token);
	identity(listenerPort, token);
	if (typeof token !== "string" && token.port !== listenerPort) return null;
	const key = credentialKey(port, listenerPort, token, caller);
	const current = held.get(key);
	if (current && performance.now() < current.refreshAt) return current;
	const pending = opening.get(key);
	if (pending) return pending;
	if (opening.size >= HELD_MAX) return null;
	const work = acquireCredential(key, current, port, listenerPort, token, label).finally(() => {
		if (opening.get(key) === work) opening.delete(key);
	});
	opening.set(key, work);
	return work;
}
async function acquireCredential(
	key: string,
	current: Held | undefined,
	port: number,
	listenerPort: number,
	token: LaunchIdentity,
	label: string,
): Promise<Held | null> {
	if (current) {
		const rotated = await exchange(port, listenerPort, "POST", "/api/auth/rotate", current.credential, {});
		// A rotation keeps the client id; an answer naming another came from a listener this credential never opened.
		const next =
			rotated?.status === 200 && rotated.value?.clientId === current.clientId ? adopt(key, rotated.value) : null;
		if (next) return next;
	}
	const issued = await exchange(port, listenerPort, "POST", "/api/auth/challenge", null, {});
	const challenge = issued?.status === 200 ? issued.value?.challenge : undefined;
	if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
		held.delete(key);
		return null;
	}
	const proofs =
		typeof token === "string"
			? { launcher: launcherProof(token, challenge, listenerPort), server: serverProof(token, challenge, listenerPort) }
			: await token.proof(challenge);
	if (!proofs) return null;
	const opened = await exchange(port, listenerPort, "POST", "/api/auth/clients", null, {
		label,
		...(current ? { resume: current.clientId } : {}),
		challenge,
		proof: proofs.launcher,
	});
	held.delete(key);
	const answer = opened?.status === 200 ? opened.value?.serverProof : undefined;
	return typeof answer === "string" && sameSecret(proofs.server, answer) ? adopt(key, opened?.value ?? null) : null;
}
function adopt(key: string, value: Record<string, unknown> | null): Held | null {
	const { clientId, credential, rotateIn } = value ?? {};
	if (typeof clientId !== "string" || typeof credential !== "string" || typeof rotateIn !== "number") return null;
	held.delete(key);
	if (held.size >= HELD_MAX) held.delete(held.keys().next().value as string);
	const next = { clientId, credential, refreshAt: performance.now() + rotateIn * 1000 };
	held.set(key, next);
	return next;
}
/** Forget a credential the app refused, so the next call exchanges the launch token again. */
export function dropClientCredential(port: number, listenerPort: number, token: LaunchIdentity, caller = "") {
	const key = credentialKey(port, listenerPort, token, caller);
	held.delete(key);
	opening.delete(key);
}
/**
 * The meta document of the app reached on `port`, or null when nothing answers as this app with this
 * token. A listener authenticates on its own Host, so a probe through a forward names the listener's
 * port rather than the forward's.
 */
function readMeta(port: number, token: LaunchIdentity, listenerPort = port, label = "Launcher") {
	return appAnswer(port, listenerPort, token, label, "GET", "/api/meta");
}
/**
 * The JSON value of a 200 answer on this process's credential, or null. A proof authenticates only its own
 * exchange, and a program that took the port since answers whatever it likes, so an answer counts only when it
 * names the client the proving app issued (`X-Pancode-Client`, set on every authenticated answer). A refusal or an
 * answer naming no such client drops the credential and exchanges the launch token once more.
 */
async function appAnswer(
	port: number,
	listenerPort: number,
	token: LaunchIdentity,
	label: string,
	method: "GET" | "POST",
	path: string,
	body?: unknown,
	authority?: string,
) {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const held = await openCredential(port, listenerPort, token, label, "");
		if (held === null) return null;
		const answer = await exchange(port, listenerPort, method, path, held.credential, body, authority);
		if (answer?.status === 200 && answer.client === held.clientId) return answer.value;
		if (answer?.status !== 401 && answer?.status !== 200) return null;
		dropClientCredential(port, listenerPort, token);
	}
	return null;
}

/** A bound network listener admits its authority on the same app; the probe itself stays on loopback. */
export async function networkListenerReady(port: number, token: string, authority: string) {
	const meta = await appAnswer(port, port, token, "Launcher", "GET", "/api/meta", undefined, authority);
	return meta?.apiVersion === 1 && meta.pwa === true;
}

/** The background app's own report, or null when nothing ready answers as this app with this token. */
async function localServerMeta(port: number, token: string): Promise<LocalServerMeta | null> {
	const value = await readMeta(port, token);
	return value && value.apiVersion === 1 && value.pwa === true
		? {
				pancode: typeof value.pancode === "string" ? value.pancode.slice(0, 64) : "unknown",
				...(typeof value.idle === "boolean" ? { idle: value.idle } : {}),
				...(typeof value.build === "string" ? { build: value.build.slice(0, 128) } : {}),
				...(typeof value.tailnetOrigin === "string"
					? { tailnetOrigin: value.tailnetOrigin.slice(0, 300) }
					: value.tailnetOrigin === null
						? { tailnetOrigin: null }
						: {}),
				...(typeof value.tailnetError === "string"
					? { tailnetError: value.tailnetError.slice(0, 300) }
					: value.tailnetError === null
						? { tailnetError: null }
						: {}),
				port,
			}
		: null;
}

/** What a fleet host's own GUI reports about itself through its forward; the version gate reads it. */
export interface RemoteServerMeta {
	pancode: string;
	build: string | null;
	host: string;
	tailnetOrigin?: string | null;
}
export async function remoteServerMeta(
	port: number,
	listenerPort: number,
	token: LaunchIdentity,
): Promise<RemoteServerMeta | null> {
	const value = await readMeta(port, token, listenerPort, "Fleet attach");
	if (value?.apiVersion !== 1 || typeof value.pancode !== "string") return null;
	return {
		pancode: value.pancode.slice(0, 64),
		build: typeof value.build === "string" ? value.build.slice(0, 128) : null,
		host: typeof value.host === "string" ? value.host.slice(0, 253) : "",
		...(typeof value.tailnetOrigin === "string"
			? { tailnetOrigin: value.tailnetOrigin.slice(0, 300) }
			: value.tailnetOrigin === null
				? { tailnetOrigin: null }
				: {}),
	};
}

export interface UpstreamRequest {
	method: string;
	/** Path and query as the remote server should see them. */
	path: string;
	/** Lower-cased names; the caller has already removed what must not travel. */
	headers: Record<string, string>;
	body: ReadableStream<Uint8Array> | null;
	signal?: AbortSignal;
}
export interface UpstreamResponse {
	status: number;
	headers: [string, string][];
	body: ReadableStream<Uint8Array>;
}

/**
 * One request to a fleet host's GUI through its SSH forward on `port`, answered as soon as its headers
 * arrive so a stream is piped rather than buffered. The remote listener authenticates on its own Host
 * and Origin, which name `listenerPort`, and on `credential`, this app's own client credential there;
 * the browser's own never reach it.
 */
export function proxyRequest(
	port: number,
	listenerPort: number,
	credential: string,
	init: UpstreamRequest,
): Promise<UpstreamResponse> {
	identity(port, credential);
	identity(listenerPort, credential);
	if (init.signal?.aborted) return Promise.reject(init.signal.reason ?? new Error("Request aborted."));
	const origin = new URL(`http://127.0.0.1:${listenerPort}`);
	return new Promise((resolve, reject) => {
		const req = request(
			{
				hostname: "127.0.0.1",
				port,
				path: init.path,
				method: init.method,
				headers: {
					...init.headers,
					host: origin.host,
					origin: origin.origin,
					authorization: `Bearer ${credential}`,
				},
			},
			(response) => {
				const cleanup = () => init.signal?.removeEventListener("abort", onAbort);
				response.once("end", cleanup);
				response.once("close", cleanup);
				const headers: [string, string][] = [];
				for (let index = 0; index + 1 < response.rawHeaders.length; index += 2)
					headers.push([response.rawHeaders[index] as string, response.rawHeaders[index + 1] as string]);
				resolve({
					status: response.statusCode ?? 502,
					headers,
					body: Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>,
				});
			},
		);
		const onAbort = () => req.destroy(init.signal?.reason instanceof Error ? init.signal.reason : undefined);
		req.on("error", (error) => {
			init.signal?.removeEventListener("abort", onAbort);
			reject(error);
		});
		init.signal?.addEventListener("abort", onAbort, { once: true });
		if (init.body) {
			const upstreamBody = Readable.fromWeb(init.body as unknown as NodeReadableStream<Uint8Array>);
			upstreamBody.on("error", (error) => req.destroy(error));
			upstreamBody.pipe(req);
		} else req.end();
	});
}
/**
 * Ask the app whether a window is open to hear a launch and, with a path, to show that page in the
 * window a launch just brought forward. "unknown" when the app did not take the request.
 */
export async function showPage(port: number, token: string, path?: string): Promise<WindowAnswer> {
	identity(port, token);
	const answer = await appAnswer(
		port,
		port,
		token,
		"Launcher",
		"POST",
		"/api/launch",
		path === undefined ? {} : { path },
	);
	if (answer === null || typeof answer.shown !== "boolean") return "unknown";
	return answer.shown ? "shown" : "no-window";
}
/**
 * A single-use, short-lived ticket for the URL a launcher opens, so the launch token never sits in an
 * opener's argv or the page's storage. Null when the app did not issue one.
 */
export async function launchTicket(port: number, token: string, authority?: string, network = false) {
	identity(port, token);
	const ticket = (
		await appAnswer(
			port,
			port,
			token,
			"Launcher",
			"POST",
			"/api/auth/launch-ticket",
			network ? { network: true } : {},
			authority,
		)
	)?.ticket;
	return typeof ticket === "string" && /^[\w-]{43}$/.test(ticket) ? ticket : null;
}
/** With `current`, each attempt proves the token the app published last, since a starting app rotates it. */
export async function waitForLocalServer(
	port: number,
	token: string,
	current?: () => Promise<string>,
): Promise<LocalServerMeta> {
	const deadline = performance.now() + 15_000;
	while (performance.now() < deadline) {
		const meta = await findLocalServer(port, current ? await current() : token);
		if (meta) return meta;
		await setTimeout(200);
	}
	throw new Error(
		`PanCode did not become ready on port ${listenPorts(port).join(" or ")}. Check pancode gui background status; another application may be using those ports.`,
	);
}
