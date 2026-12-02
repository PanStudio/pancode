// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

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

/** What the bwrap argv builder needs to put the setup ahead of the command. */
export interface EgressBridgeSetup {
	/** The verified host path of the native setup helper, from `egressSetupHelper()`. */
	helper: string;
	port: number;
	/** More loopback ports bound and handed over the same way (the isolated worker's model route). */
	extraPorts?: ReadonlyArray<number>;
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

/** The argv that goes ahead of the command, running the helper at `helperPath` (the bound path inside bwrap). */
export function egressSetupArgv(setup: EgressBridgeSetup, helperPath: string = setup.helper): string[] {
	const ports = [setup.port, ...(setup.extraPorts ?? [])].join(",");
	return ["/bin/sh", "-c", SETUP_SH, "pancode-egress", helperPath, ports];
}

/**
 * Proxy variables set inside a proxied launch. Every client this covers sees
 * only the loopback proxy, and the bypass list replaces the parent's with the
 * sandbox's own loopback, where a server the command started is reachable
 * directly; a parent's proxy and bypass hosts never pass through.
 */
export function egressProxyEnv(port: number): Record<string, string> {
	const http = `http://127.0.0.1:${port}`;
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
