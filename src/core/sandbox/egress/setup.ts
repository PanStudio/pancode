// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes, randomInt } from "node:crypto";

/**
 * The loopback port the proxy listens on inside a proxied sandbox. Every launch
 * has its own network namespace, so one fixed port never collides.
 */
export const EGRESS_PROXY_PORT = 3128;

/** The loopback port an isolated worker reaches its provider on: the host's model route (D14). */
export const MODEL_ROUTE_PORT = 3129;

/**
 * The loopback port an isolated worker's typed web_fetch tunnels through: a host proxy admitting public origins
 * only, apart from the children's grants on `EGRESS_PROXY_PORT`.
 */
export const WEB_FETCH_PROXY_PORT = 3130;

/** Exit code of a launch whose egress setup failed; the command never ran. */
export const EGRESS_SETUP_FAILED_EXIT = 125;

/** The proxy's reason for an origin outside the launch's grants, the one denial a grant can lift. */
export const EGRESS_UNGRANTED = "not in this shell's egress grants";

/**
 * Where a launch sees the setup helper: bwrap binds the verified host file read-only onto its own /dev tmpfs, which
 * every launch has and no host path or private /tmp hides, so the package directory itself stays out of view.
 */
export const EGRESS_SETUP_SANDBOX_PATH = "/dev/pancode-egress-setup";

/** What an invocation builder needs to wire the egress bridge ahead of the command (#32). */
export type EgressBridgeSetup =
	| {
			kind: "namespace";
			/** The verified host path of the native setup helper, from `egressSetupHelper()`. */
			helper: string;
			port: number;
			/** More loopback ports bound and handed over the same way (the isolated worker's model route). */
			extraPorts?: ReadonlyArray<number>;
	  }
	| {
			kind: "loopback";
			port: number;
	  };

/**
 * Ephemeral loopback port and per-launch proxy token for a proxied seatbelt
 * launch (#32): the host listens on 127.0.0.1:<port> and requires the token as
 * proxy auth, so other users' programs on the shared loopback cannot use it.
 */
export function loopbackEgressSetup(): { setup: { kind: "loopback"; port: number }; token: string } {
	return {
		setup: { kind: "loopback", port: randomInt(49152, 65536) },
		token: randomBytes(24).toString("base64url"),
	};
}

/**
 * The shell that runs the native setup helper (assets/egress-setup/egress-setup.c) inside the sandbox's network
 * namespace on the IPC descriptor the exec seam opened. The helper binds each loopback port, hands every listening
 * socket to the host, waits for the host's ready and exits 0; it gives up after 15 seconds. The shell then closes
 * the channel descriptor and drops Node's channel variables before it execs the command, so the command holds no
 * control channel. A failed setup exits without running the command.
 */
const SETUP_SH = [
	`"$1" "$2" || exit ${EGRESS_SETUP_FAILED_EXIT}`,
	"exec 3>&-",
	"unset NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE",
	"shift 2",
	'exec "$@"',
].join("\n");

/**
 * The shell that gates a proxied seatbelt launch (#32): reads the host's ready
 * line and per-launch proxy token from the IPC descriptor on fd 3, exports the
 * proxy environment with that token, closes fd 3 and drops Node's channel
 * variables before exec'ing the command. Reading the token over fd 3 keeps it
 * out of argv; a failed or malformed ready line exits without running the command.
 */
function loopbackSetupSh(port: number): string {
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`sandbox: invalid loopback egress port ${String(port)}`);
	}
	const exports = Object.entries(egressProxyEnv(port, "pancode:$pancode_egress_token")).map(
		([k, v]) => `export ${k}="${v}"`,
	);
	return [
		`IFS= read -r pancode_egress_line <&3 || exit ${EGRESS_SETUP_FAILED_EXIT}`,
		`case $pancode_egress_line in *'"pancode-egress-ready"'*) ;; *) exit ${EGRESS_SETUP_FAILED_EXIT} ;; esac`,
		`case $pancode_egress_line in *'"token":"'*'"'*) ;; *) exit ${EGRESS_SETUP_FAILED_EXIT} ;; esac`,
		`pancode_egress_token=\${pancode_egress_line#*\\"token\\":\\"}`,
		`pancode_egress_token=\${pancode_egress_token%%\\"*}`,
		`[ -n "$pancode_egress_token" ] || exit ${EGRESS_SETUP_FAILED_EXIT}`,
		...exports,
		"exec 3>&-",
		"unset NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE",
		"unset pancode_egress_line pancode_egress_token",
		'exec "$@"',
	].join("\n");
}

/** The argv that goes ahead of the command, running the helper at `helperPath` (the bound path inside bwrap). */
export function egressSetupArgv(
	setup: Extract<EgressBridgeSetup, { kind: "namespace" }>,
	helperPath: string = setup.helper,
): string[] {
	const ports = [setup.port, ...(setup.extraPorts ?? [])].join(",");
	return ["/bin/sh", "-c", SETUP_SH, "pancode-egress", helperPath, ports];
}

/** The argv that goes ahead of a proxied seatbelt command, reading the proxy token from fd 3 (#32). */
export function loopbackSetupArgv(port: number): string[] {
	return ["/bin/sh", "-c", loopbackSetupSh(port), "pancode-egress"];
}

/**
 * Proxy variables set inside a proxied launch. Every client this covers sees
 * only the loopback proxy, and the bypass list replaces the parent's with the
 * sandbox's own loopback, where a server the command started is reachable
 * directly; a parent's proxy and bypass hosts never pass through. When
 * `credential` is given (seatbelt loopback, #32), it is placed as URL userinfo.
 */
export function egressProxyEnv(port: number, credential?: string): Record<string, string> {
	const auth = credential !== undefined && credential.length > 0 ? `${credential}@` : "";
	const http = `http://${auth}127.0.0.1:${port}`;
	const loopback = "localhost,127.0.0.1,::1";
	return {
		HTTP_PROXY: http,
		HTTPS_PROXY: http,
		http_proxy: http,
		https_proxy: http,
		// HTTP CONNECT proxy works with stock HTTP clients (e.g. Python httpx without socksio);
		// the egress proxy still accepts explicit SOCKS5 connections on the same port.
		ALL_PROXY: http,
		all_proxy: http,
		NO_PROXY: loopback,
		no_proxy: loopback,
		npm_config_proxy: http,
		npm_config_https_proxy: http,
		npm_config_noproxy: loopback,
		NODE_USE_ENV_PROXY: "1",
	};
}
