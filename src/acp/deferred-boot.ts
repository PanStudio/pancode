// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { incompleteInstallationAcpAdvice } from "../core/incomplete-installation.js";
import { isRecord } from "../core/type-guards.js";
import { AcpRequestError, acpErrorMessage } from "./errors.js";
import type { AcpHandshake } from "./server-options.js";
import type { AcpBootablePeerTransport, AcpRequestGate } from "./transport.js";
import { ACP_CONTEXT_META_KEY, ACP_SESSION_CANCEL_METHOD } from "./types.js";

interface DeferredAcpOptions {
	transport: AcpBootablePeerTransport;
	handshake: AcpHandshake;
	launchCwd: string;
	/**
	 * True when the launch directory is the operator's `--cwd`: the first workspace
	 * request must name it, as an eager boot always required. Otherwise the first
	 * request chooses the root.
	 */
	pinned?: boolean;
	/**
	 * The normal orchestrator installs every handler before calling ready. A boot that deferred its dispatch engine
	 * hands ready the engine load: it starts once the binding request is answered, and every request after that
	 * binding waits for it.
	 */
	boot(cwd: string, ready: (loadDispatchEngine?: () => Promise<void>) => void): Promise<number>;
	/** Where the cause of a failed engine load goes; the wire carries only host text. */
	diagnostic?: (line: string) => void;
}

/** A session/cancel that stops a whole prompt turn, not one context operation (server-control.ts). */
function plainCancelSessionId(params: unknown): string | undefined {
	if (!isRecord(params) || typeof params.sessionId !== "string") return undefined;
	if (params._meta === undefined) return params.sessionId;
	if (!isRecord(params._meta) || Object.hasOwn(params._meta, ACP_CONTEXT_META_KEY)) return undefined;
	return params.sessionId;
}

function engineLoadFailure(error: unknown): AcpRequestError {
	const advice = incompleteInstallationAcpAdvice(error);
	if (advice)
		return new AcpRequestError(-32603, advice.message, { code: "incomplete_installation", reason: advice.reason });
	return new AcpRequestError(-32603, "the dispatch engine failed to load; restart the agent from your editor", {
		code: "dispatch_engine_failed",
	});
}

function closedTransportError(): AcpRequestError {
	return new AcpRequestError(-32000, "ACP transport closed", { code: "transport_closed" });
}

function canonicalDirectory(value: unknown): string {
	if (typeof value !== "string" || !isAbsolute(value)) {
		throw new AcpRequestError(-32602, "session cwd must be an absolute existing directory", { code: "invalid_params" });
	}
	try {
		const canonical = realpathSync(resolve(value));
		if (statSync(canonical).isDirectory()) return canonical;
	} catch {
		// A missing or unreadable directory is an invalid client request.
	}
	throw new AcpRequestError(-32602, "session cwd must be an absolute existing directory", { code: "invalid_params" });
}

/** Keep the JSON-RPC channel open while the first workspace selects its boot root. */
export async function serveDeferredAcp(options: DeferredAcpOptions): Promise<number> {
	const { transport, handshake } = options;
	const launchCwd = canonicalDirectory(options.launchCwd);
	let boundRoot: string | null = options.pinned === true ? launchCwd : null;
	let readyResolve: (() => void) | null = null;
	let readyReject: ((error: unknown) => void) | null = null;
	let bootStarted = false;
	let bootReady = false;
	let bootResult: Promise<number> | null = null;
	const ready = new Promise<void>((resolveReady, rejectReady) => {
		readyResolve = resolveReady;
		readyReject = rejectReady;
	});
	// The deferred dispatch engine: null until ready hands over its load, then settled once that load does.
	let engine: Promise<void> | null = null;
	let settleEngine: { resolve(): void; reject(error: unknown): void } | null = null;
	let startEngine: (() => void) | null = null;
	let engineStartTimer: ReturnType<typeof setImmediate> | null = null;
	let markClosed: (() => void) | null = null;
	const closed = new Promise<"closed">((resolveClosed) => {
		markClosed = () => resolveClosed("closed");
	});
	// Prompts held for boot or the engine, by session: a plain session/cancel answers them `cancelled` and they never run.
	const heldPrompts = new Map<string, Set<() => void>>();
	const cancelHeldPrompts = (params: unknown): void => {
		const sessionId = plainCancelSessionId(params);
		if (sessionId === undefined) return;
		for (const cancel of heldPrompts.get(sessionId) ?? []) cancel();
		heldPrompts.delete(sessionId);
	};
	const unsubscribeCancel = transport.onNotification("session/cancel", cancelHeldPrompts);
	const cancelEngineStart = (): void => {
		startEngine = null;
		if (engineStartTimer !== null) {
			clearImmediate(engineStartTimer);
			engineStartTimer = null;
		}
		heldPrompts.clear();
		unsubscribeCancel();
		markClosed?.();
		settleEngine?.reject(closedTransportError());
		settleEngine = null;
	};
	transport.onClose(cancelEngineStart);
	// Every held request races each pending stage against the same kind of promise, so they resume in arrival order.
	// A prompt registers in heldPrompts before awaiting ready so a pipelined session/cancel is never dropped during boot.
	const holdRequest = async (
		waitReady: boolean,
		method: string,
		params: unknown,
	): Promise<{ result: unknown } | undefined> => {
		if (transport.closed) throw closedTransportError();
		if (method === ACP_SESSION_CANCEL_METHOD) cancelHeldPrompts(params);
		const sessionId =
			method === "session/prompt" && isRecord(params) && typeof params.sessionId === "string" ? params.sessionId : null;
		if (sessionId === null) {
			if (waitReady && (await Promise.race([ready, closed])) === "closed") throw closedTransportError();
			if (transport.closed) throw closedTransportError();
			if (engine !== null && (await Promise.race([engine, closed])) === "closed") throw closedTransportError();
			if (transport.closed) throw closedTransportError();
			return undefined;
		}
		let cancel = (): void => {};
		const cancelled = new Promise<"cancelled">((resolveCancelled) => {
			cancel = () => resolveCancelled("cancelled");
		});
		const held = heldPrompts.get(sessionId) ?? new Set<() => void>();
		held.add(cancel);
		heldPrompts.set(sessionId, held);
		try {
			if (waitReady) {
				const stage = await Promise.race([ready, cancelled, closed]);
				if (stage === "cancelled") return { result: { stopReason: "cancelled" } };
				if (stage === "closed" || transport.closed) throw closedTransportError();
			}
			if (engine === null) return undefined;
			const stage = await Promise.race([engine, cancelled, closed]);
			if (stage === "cancelled") return { result: { stopReason: "cancelled" } };
			if (stage === "closed" || transport.closed) throw closedTransportError();
			return undefined;
		} finally {
			held.delete(cancel);
			if (held.size === 0 && heldPrompts.get(sessionId) === held) heldPrompts.delete(sessionId);
		}
	};
	const bootGate: AcpRequestGate = (method, params) => holdRequest(true, method, params);
	const loadedGate: AcpRequestGate = (method, params) => holdRequest(false, method, params);
	transport.setRequestGuard((method, params) => {
		if (boundRoot === null) return;
		if (!["session/new", "session/load", "session/resume", "session/list"].includes(method)) return;
		const requested = isRecord(params) ? params.cwd : undefined;
		if (method === "session/list" && (requested === undefined || requested === null)) return;
		const root = canonicalDirectory(requested);
		if (root !== boundRoot) {
			throw new AcpRequestError(-32602, `session cwd does not match bound workspace root ${boundRoot}`, {
				code: "session_cwd_mismatch",
			});
		}
	});
	// The first binding request has already entered its handler when this gate
	// is installed. Later requests wait and resume in arrival order.
	const beginBoot = (root: string): void => {
		if (bootStarted) return;
		bootStarted = true;
		boundRoot = root;
		transport.setRequestGate(bootGate);
		try {
			process.chdir(root);
		} catch {
			readyReject?.(new AcpRequestError(-32602, "session cwd cannot be entered", { code: "invalid_params" }));
			return;
		}
		bootResult = options
			.boot(root, (loadDispatchEngine) => {
				bootReady = true;
				transport.setFallbackRequestHandler(null);
				if (loadDispatchEngine === undefined) {
					transport.setRequestGate(null);
					unsubscribeCancel();
				} else if (transport.closed) {
					transport.setRequestGate(null);
					cancelEngineStart();
				} else {
					engine = new Promise<void>((resolveEngine, rejectEngine) => {
						settleEngine = { resolve: resolveEngine, reject: rejectEngine };
					});
					// Held and later requests observe the failure through the gate; nothing else awaits it.
					void engine.catch(() => undefined);
					const failEngine = (error: unknown): void => {
						unsubscribeCancel();
						if (!transport.closed) {
							options.diagnostic?.(`dispatch engine failed to load: ${acpErrorMessage(error)}`);
						}
						settleEngine?.reject(transport.closed ? closedTransportError() : engineLoadFailure(error));
						settleEngine = null;
					};
					startEngine = () => {
						startEngine = null;
						if (transport.closed) return;
						let pending: Promise<void>;
						try {
							pending = loadDispatchEngine();
						} catch (error) {
							failEngine(error);
							return;
						}
						pending.then(() => {
							transport.setRequestGate(null);
							unsubscribeCancel();
							if (transport.closed) settleEngine?.reject(closedTransportError());
							else settleEngine?.resolve();
							settleEngine = null;
						}, failEngine);
					};
					transport.setRequestGate(loadedGate);
				}
				readyResolve?.();
			})
			.then((code) => {
				if (!bootReady) {
					readyReject?.(new AcpRequestError(-32603, "workspace boot failed", { code: "internal_error" }));
				}
				return code;
			})
			.catch((error: unknown) => {
				readyReject?.(error);
				throw error;
			});
		// The request handler receives the boot error through ready. The serve
		// promise observes this rejection separately, so it never goes unhandled.
		void bootResult.catch(() => undefined);
	};
	const workspaceRequest = async (method: string, params: unknown): Promise<unknown> => {
		if (!handshake.initialized) {
			throw new AcpRequestError(-32600, "initialize must be called first", { code: "not_initialized" });
		}
		const requested = isRecord(params) ? params.cwd : undefined;
		const root =
			method === "session/new" || method === "session/load" || method === "session/resume"
				? canonicalDirectory(requested)
				: method === "session/list" && requested !== undefined && requested !== null
					? canonicalDirectory(requested)
					: launchCwd;
		if (boundRoot !== null && root !== boundRoot) {
			throw new AcpRequestError(-32602, `session cwd does not match bound workspace root ${boundRoot}`, {
				code: "session_cwd_mismatch",
			});
		}
		beginBoot(root);
		await ready;
		if (transport.closed) return undefined;
		try {
			return await transport.invokeRegistered(method, params);
		} finally {
			// The transport writes this answer synchronously once the handler settles; the load starts after it.
			if (startEngine !== null && !transport.closed && engineStartTimer === null) {
				engineStartTimer = setImmediate(() => {
					engineStartTimer = null;
					if (!transport.closed) startEngine?.();
				});
			}
		}
	};
	transport.onRequest("initialize", (params) => handshake.initialize(params));
	transport.onRequest("authenticate", (params) => handshake.authenticate(params));
	for (const method of ["session/new", "session/load", "session/resume", "session/list", "session/delete"] as const) {
		transport.onRequest(method, (params) => workspaceRequest(method, params));
	}
	transport.setFallbackRequestHandler(async (method, params) => {
		if (!bootStarted) {
			if (method.startsWith("session/") || method.startsWith("_pancode/")) {
				return await workspaceRequest(method, params);
			}
			throw new AcpRequestError(-32601, "method not found", { code: "method_not_found" });
		}
		await ready;
		if (transport.closed) return undefined;
		return await transport.invokeRegistered(method, params);
	});
	if (transport.closed) {
		cancelEngineStart();
		return 0;
	}
	await closed;
	return bootResult === null ? 0 : await bootResult;
}
