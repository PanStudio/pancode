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
	let startEngine: (() => void) | null = null;
	// Prompts held for the engine, by session: a plain session/cancel answers them `cancelled` and they never run.
	const heldPrompts = new Map<string, Set<() => void>>();
	const cancelHeldPrompts = (params: unknown): void => {
		const sessionId = plainCancelSessionId(params);
		if (sessionId === undefined) return;
		for (const cancel of heldPrompts.get(sessionId) ?? []) cancel();
		heldPrompts.delete(sessionId);
	};
	transport.onNotification("session/cancel", cancelHeldPrompts);
	// Every held request races the engine against the same kind of promise, so they resume in arrival order.
	const engineGate = async (
		pending: Promise<void>,
		method: string,
		params: unknown,
	): Promise<{ result: unknown } | undefined> => {
		if (method === ACP_SESSION_CANCEL_METHOD) cancelHeldPrompts(params);
		const sessionId =
			method === "session/prompt" && isRecord(params) && typeof params.sessionId === "string" ? params.sessionId : null;
		if (sessionId === null) {
			await Promise.race([pending]);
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
			return (await Promise.race([pending, cancelled])) === "cancelled"
				? { result: { stopReason: "cancelled" } }
				: undefined;
		} finally {
			held.delete(cancel);
			if (held.size === 0 && heldPrompts.get(sessionId) === held) heldPrompts.delete(sessionId);
		}
	};
	const bootGate: AcpRequestGate = async (method, params) => {
		await ready;
		return engine === null ? undefined : await engineGate(engine, method, params);
	};
	const loadedGate: AcpRequestGate = async (method, params) =>
		engine === null ? undefined : await engineGate(engine, method, params);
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
				if (loadDispatchEngine === undefined) transport.setRequestGate(null);
				else {
					let settle: { resolve(): void; reject(error: unknown): void } | null = null;
					engine = new Promise<void>((resolveEngine, rejectEngine) => {
						settle = { resolve: resolveEngine, reject: rejectEngine };
					});
					// Held and later requests observe the failure through the gate; nothing else awaits it.
					void engine.catch(() => undefined);
					startEngine = () => {
						startEngine = null;
						loadDispatchEngine().then(
							() => {
								transport.setRequestGate(null);
								settle?.resolve();
							},
							(error: unknown) => {
								options.diagnostic?.(`dispatch engine failed to load: ${acpErrorMessage(error)}`);
								settle?.reject(engineLoadFailure(error));
							},
						);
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
		try {
			return await transport.invokeRegistered(method, params);
		} finally {
			// The transport writes this answer synchronously once the handler settles; the load starts after it.
			if (startEngine !== null) setImmediate(() => startEngine?.());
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
		return await transport.invokeRegistered(method, params);
	});
	if (transport.closed) return 0;
	await new Promise<void>((resolveClosed) => transport.onClose(resolveClosed));
	return bootResult === null ? 0 : await bootResult;
}
