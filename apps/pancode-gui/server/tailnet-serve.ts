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
const STARTUP_TIMEOUT_MS = 10_000;
const OUTPUT_LIMIT = 4096;

type TailnetStartResult = { ok: true; access: TailnetAccess } | { ok: false; reason: string };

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
		if (this.starting || this.child || this.retryTimer)
			return { ok: false, reason: "Tailscale publish already in progress." };
		this.starting = true;
		let result: TailnetStartResult;
		try {
			result = await this.attempt(localPort);
		} catch (error) {
			result = { ok: false, reason: error instanceof Error ? error.message : String(error) };
		} finally {
			this.starting = false;
		}
		if (!result.ok && !this.closed) {
			this.lastError = result.reason;
			if (retryOnFailure) this.retry(localPort, `Cannot publish tailnet address: ${result.reason}`);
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

	private retry(localPort: number, message: string): void {
		if (this.closed || this.retryTimer !== null) return;
		if (this.reportedError !== message) {
			this.reportedError = message;
			this.onLog("error", `${message} Retrying every 5 seconds.`);
		}
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			void this.start(localPort, true).then((result) => {
				if (result.ok && !this.closed) this.onLog("info", `Also available on Tailscale at ${result.access.origin}.`);
			});
		}, RETRY_INTERVAL_MS);
		this.retryTimer.unref();
	}

	private async attempt(localPort: number): Promise<TailnetStartResult> {
		const result = await readTailscaleStatus(this.env);
		if (!result.ok) return result;
		if (this.closed) return { ok: false, reason: "Server is shutting down." };
		const { executable, dnsName, ownerLogin, httpsEnabled } = result.status;
		if (!httpsEnabled)
			return {
				ok: false,
				reason: "HTTPS is turned off for your tailnet; enable HTTPS certificates in Tailscale's DNS settings.",
			};
		const port = await readTailscaleServePort(executable, this.env);
		if (!port.ok) return port;
		if (this.closed) return { ok: false, reason: "Server is shutting down." };
		const origin = tailscaleOrigin(dnsName, port.port);
		const access = { host: new URL(origin).host, origin, ownerLogin };
		const publisher = startTailscaleServe(executable, port.port, localPort, this.env);
		this.child = publisher;
		const { child } = publisher;
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			if (stderr.length < OUTPUT_LIMIT) stderr += chunk.slice(0, OUTPUT_LIMIT - stderr.length);
		});
		// The foreground CLI prints the published URL on its own line. A live process can still be waiting
		// for setup, or the computer may have changed names since the status read.
		const failure = await new Promise<string | null>((resolve) => {
			const timer = setTimeout(() => finish(tailscaleServeFailureReason(stderr)), STARTUP_TIMEOUT_MS);
			const finish = (reason: string | null) => {
				clearTimeout(timer);
				child.stdout.off("data", read);
				resolve(reason);
			};
			let output = "";
			const read = (chunk: string) => {
				output += chunk.slice(0, OUTPUT_LIMIT - output.length);
				const url = output.match(/^https:\/\/[^\s]+(?=\r?\n)/imu)?.[0]?.toLowerCase();
				if (url) finish(url === origin || url === `${origin}/` ? null : "Tailscale published a different address.");
				else if (output.length === OUTPUT_LIMIT) finish(tailscaleServeFailureReason(stderr));
			};
			child.stdout.setEncoding("utf8").on("data", read);
			child.once("error", (error) => finish(error.message));
			child.once("close", () => {
				this.child = null;
				const reason = tailscaleServeFailureReason(stderr);
				if (!this.active) return finish(reason);
				this.active = null;
				this.lastError = reason;
				this.retry(localPort, `Tailscale address stopped (${reason}).`);
			});
		});
		if (failure || this.closed) {
			await publisher.stop();
			return { ok: false, reason: failure ?? "Server is shutting down." };
		}
		this.active = access;
		this.lastError = null;
		this.reportedError = null;
		return { ok: true, access };
	}
}
