// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parseArgs } from "node:util";
import { MAX_TIMER_DELAY_MS, parseDuration } from "./pancode/http-shims.js";

export type OpenMode = "always" | "never" | "auto";
export type ReuseMode = "required" | "preferred" | "never";

/**
 * The one address besides loopback a server listens on, so a browser on another machine of a tailnet, a LAN or
 * a cluster reaches it. An IP literal of this machine and never a name: a server's own name commonly resolves
 * to loopback on the server itself (`127.0.1.1` on Debian), and a guessed interface is exposure nobody chose.
 */
export function listenAddress(value: string): string {
	// Read as a URL host, so every way to write the wildcard, loopback or an IPv4-mapped address is one string,
	// and without `node:net`, which only the listener itself may import.
	let address = "";
	try {
		const host = new URL(`http://${value.includes(":") ? `[${value}]` : value}`).hostname;
		if (host.startsWith("[")) address = host.slice(1, -1);
		else if (host === value && /^\d+(\.\d+){3}$/.test(value)) address = host;
	} catch {
		// Not an address; refused below with the rest.
	}
	if (address === "" || /^(127\.|0\.0\.0\.0$|::1?$|::ffff:)/.test(address))
		throw new Error(
			"--listen takes one IP address of this machine other than loopback, such as its tailnet address (tailscale ip -4).",
		);
	return address;
}
/** The origin a browser on another machine uses for a server that listens on `listen`. */
export const networkOrigin = (listen: string, port: number | string) =>
	`http://${listen.includes(":") ? `[${listen}]` : listen}:${port}`;

export function serverOptions(args: string[]) {
	const { values } = parseArgs({
		args,
		options: {
			port: { type: "string" },
			listen: { type: "string" },
			tailnet: { type: "boolean", default: false },
			fixture: { type: "boolean", default: false },
			open: { type: "boolean", default: false },
			"no-open": { type: "boolean", default: false },
			"new-window": { type: "boolean", default: false },
			"idle-exit": { type: "string" },
			"token-stdin": { type: "boolean", default: false },
			"attach-running": { type: "boolean", default: false },
			"log-file": { type: "string" },
			persistent: { type: "string" },
			path: { type: "string" },
			"reuse-background": { type: "boolean", default: false },
			foreground: { type: "boolean", default: false },
		},
	});
	const integer = (name: string, value: string, min: number, max: number) => {
		const number = Number(value);
		if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max)
			throw new Error(`--${name} must be an integer from ${min} to ${max}.`);
		return number;
	};
	// Private SSH command mode: borrowing may replace only the usual scoped private launch.
	if (
		values["attach-running"] &&
		(!values["token-stdin"] ||
			!values.foreground ||
			!values["no-open"] ||
			values.port !== "0" ||
			values.listen !== undefined ||
			values.tailnet ||
			values.persistent !== undefined ||
			values.fixture ||
			values["idle-exit"] === undefined ||
			values.open ||
			values["new-window"] ||
			values["log-file"] !== undefined ||
			values.path !== undefined)
	)
		throw new Error("An attachment requires a private token-stdin command channel.");
	if (values["log-file"] === "") throw new Error("--log-file must name a file.");
	const path = values.path ?? "/";
	let decoded: string;
	try {
		decoded = decodeURIComponent(path);
	} catch {
		throw new Error("--path must be an absolute PanCode page path, such as /settings.");
	}
	if (
		!path.startsWith("/") ||
		decoded.startsWith("//") ||
		/[\\?#]/.test(decoded) ||
		[...decoded].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
		decoded.split("/").some((part) => part === "." || part === "..") ||
		new URL(path, "http://pancode.invalid").pathname !== path
	)
		throw new Error("--path must be an absolute PanCode page path, such as /settings.");
	if (values["reuse-background"] && values.foreground)
		throw new Error("--reuse-background and --foreground ask for opposite servers; choose one.");
	// Any flag that configures this process's own listener asks for a private foreground server.
	const configuresForeground =
		values.port !== undefined ||
		values.listen !== undefined ||
		values.tailnet ||
		values["token-stdin"] ||
		values.fixture ||
		values.persistent !== undefined ||
		values["idle-exit"] !== undefined ||
		values["log-file"] !== undefined;
	if (values["reuse-background"] && configuresForeground)
		throw new Error("--reuse-background cannot be combined with foreground server configuration flags.");
	if (
		values.persistent !== undefined &&
		(!values.persistent ||
			values.port !== undefined ||
			values.listen !== undefined ||
			values.tailnet ||
			values["token-stdin"] ||
			values["idle-exit"] !== undefined ||
			values.fixture ||
			values.open ||
			values["new-window"])
	)
		throw new Error(
			"--persistent requires a configuration file and cannot be combined with --port, --listen, --tailnet, --token-stdin, --idle-exit, --fixture, --open or --new-window.",
		);
	let idleMs: number | undefined;
	let idleLabel: string | undefined;
	if (values["idle-exit"] !== undefined) {
		const raw = values["idle-exit"];
		const parsed = parseDuration(raw, { bareUnit: "ms" });
		if (!parsed.ok) throw new Error(`--idle-exit: ${parsed.message}`);
		if (parsed.ms > MAX_TIMER_DELAY_MS) throw new Error(`--idle-exit must be at most ${MAX_TIMER_DELAY_MS}ms.`);
		idleMs = parsed.ms;
		// Keep the operator's unit when given (e.g. `10m`); add `ms` for bare numbers so logs never print a unitless value.
		idleLabel = /[a-z]$/u.test(raw) ? raw : `${parsed.ms}ms`;
	}
	return {
		port: integer("port", values.port ?? "0", 0, 65535),
		/** Undefined for the loopback-only server every launch without `--listen` is. */
		listen: values.listen === undefined ? undefined : listenAddress(values.listen),
		/** Publish this server over Tailscale HTTPS via foreground `tailscale serve`. */
		tailnet: values.tailnet,
		idleMs,
		idleLabel,
		fixture: values.fixture,
		/** `auto` opens a browser only for a person at a desktop terminal; see `autoOpenBrowser`. */
		open: values["no-open"] || values.persistent !== undefined ? "never" : values.open ? "always" : ("auto" as OpenMode),
		/** Ask the browser opener for a separate window instead of focusing or reusing an existing one. */
		newWindow: values["new-window"],
		/** The token arrives as the first line of stdin, and stdin's end tells the server its parent is gone. */
		tokenStdin: values["token-stdin"],
		attachRunning: values["attach-running"],
		logFile: values["log-file"],
		persistent: values.persistent,
		path,
		/**
		 * `required` fails rather than start a second server; `preferred` reuses this installation's own
		 * background app when it is installed and verifiable, and otherwise starts a foreground server.
		 */
		reuse: values["reuse-background"]
			? "required"
			: values.foreground || configuresForeground
				? "never"
				: ("preferred" as ReuseMode),
	};
}
