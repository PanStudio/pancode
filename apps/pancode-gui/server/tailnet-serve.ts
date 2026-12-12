// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TailnetAccess } from "./http/auth.js";
import {
	readTailscaleServePort,
	readTailscaleStatus,
	tailscaleOrigin,
	tailscaleServeFailureReason,
} from "./pancode/http-shims.js";
import { startTailscaleServe } from "./process-policy.js";

type TailscaleServeChild = ReturnType<typeof startTailscaleServe>;

const RETRY_INTERVAL_MS = 5_000;
const STARTUP_SETTLE_MS = 300;
const MAX_STDERR_BYTES = 4096;

export type TailnetStartResult = { ok: true; access: TailnetAccess } | { ok: false; reason: string };

/**
 * Runs foreground `tailscale serve` for the lifetime of this server and retries every 5 seconds
 * the way the `--listen` listener does. Never modifies other Tailscale serve entries.
 */
export class TailnetServeManager {
	private active: TailnetAccess | null = null;
	private lastError: string | null = null;
	private reportedError: string | null = null;
	private child: TailscaleServeChild | null = null;
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	private closed = false;
	private starting = false;

	constructor(
		private readonly env: NodeJS.ProcessEnv = process.env,
		private readonly onLog: (level: "info" | "error", message: string) => void = (level, message) => {
			if (level === "error") console.error(`[pancode:gui] ${message}`);
			else console.log(`[pancode:gui] ${message}`);
		},
	) {}

	get access(): TailnetAccess | null {
		return this.active;
	}

	get error(): string | null {
		return this.lastError;
	}

	async start(localPort: number, retryOnFailure: boolean): Promise<TailnetStartResult> {
		if (this.closed) return { ok: false, reason: "Server is shutting down." };
		const result = await this.attempt(localPort);
		if (!result.ok && retryOnFailure && !this.closed) {
			this.reportErrorOnce(`Cannot publish tailnet address: ${result.reason} Retrying every 5 seconds.`);
			this.scheduleRetry(localPort);
		}
		return result;
	}

	async stop(): Promise<void> {
		this.closed = true;
		if (this.retryTimer !== null) {
			clearTimeout(this.retryTimer);
			this.retryTimer = null;
		}
		this.active = null;
		await this.child?.stop();
	}

	private reportErrorOnce(message: string): void {
		if (this.reportedError === message) return;
		this.reportedError = message;
		this.onLog("error", message);
	}

	private scheduleRetry(localPort: number): void {
		if (this.closed || this.retryTimer !== null) return;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			if (this.closed || this.active !== null || this.starting) return;
			void this.attempt(localPort).then((result) => {
				if (this.closed) return;
				if (result.ok) {
					this.onLog("info", `Also available on Tailscale at ${result.access.origin}.`);
				} else {
					this.reportErrorOnce(`Cannot publish tailnet address: ${result.reason} Retrying every 5 seconds.`);
					this.scheduleRetry(localPort);
				}
			});
		}, RETRY_INTERVAL_MS);
		this.retryTimer.unref();
	}

	private async attempt(localPort: number): Promise<TailnetStartResult> {
		if (this.closed || this.starting) return { ok: false, reason: "Tailscale publish already in progress." };
		this.starting = true;
		try {
			const status = await readTailscaleStatus(this.env);
			if (this.closed) return { ok: false, reason: "Server is shutting down." };
			if (!status.ok) {
				this.lastError = status.reason;
				return { ok: false, reason: status.reason };
			}
			if (!status.status.httpsEnabled) {
				const reason = "HTTPS is turned off for your tailnet; enable HTTPS certificates in Tailscale's DNS settings.";
				this.lastError = reason;
				return { ok: false, reason };
			}
			const portResult = await readTailscaleServePort(status.status.executable, this.env);
			if (!portResult.ok) {
				this.lastError = portResult.reason;
				return { ok: false, reason: portResult.reason };
			}
			if (this.closed) return { ok: false, reason: "Server is shutting down." };
			const origin = tailscaleOrigin(status.status.dnsName, portResult.port);
			const access: TailnetAccess = {
				host: new URL(origin).host.toLowerCase(),
				origin,
				ownerLogin: status.status.ownerLogin,
			};
			const publisher = startTailscaleServe(status.status.executable, portResult.port, localPort, this.env);
			this.child = publisher;
			const { child } = publisher;
			let stderr = "";
			child.stderr?.on("data", (chunk: Buffer) => {
				if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString("utf8");
			});
			child.stdout?.resume();
			const earlyExit = await new Promise<string | null>((resolve) => {
				const timer = setTimeout(() => resolve(null), STARTUP_SETTLE_MS);
				timer.unref();
				const failEarly = (message?: string) => {
					clearTimeout(timer);
					resolve(message ?? tailscaleServeFailureReason(stderr));
				};
				child.once("error", (error) => failEarly(error.message));
				child.once("exit", () => failEarly());
			});
			if (earlyExit !== null || this.closed) {
				await publisher.stop();
				this.child = null;
				const reason = earlyExit ?? "Server is shutting down.";
				this.lastError = reason;
				return { ok: false, reason };
			}
			this.active = access;
			this.lastError = null;
			this.reportedError = null;
			child.once("exit", () => {
				if (this.child !== publisher) return;
				this.child = null;
				this.active = null;
				if (this.closed) return;
				const reason = tailscaleServeFailureReason(stderr);
				this.lastError = reason;
				this.reportErrorOnce(`Tailscale address stopped (${reason}); retrying every 5 seconds.`);
				this.scheduleRetry(localPort);
			});
			return { ok: true, access };
		} finally {
			this.starting = false;
		}
	}
}
