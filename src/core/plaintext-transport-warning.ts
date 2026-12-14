// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { BlockList, isIP } from "node:net";
import { isLoopbackHost } from "./project-connection-urls.js";

type PlainHttpScope = "private" | "shared" | "remote";

interface AddressScopes {
	loopback: BlockList;
	shared: BlockList;
	private: BlockList;
}

let cachedScopes: AddressScopes | null = null;

function addressScopes(): AddressScopes {
	if (cachedScopes !== null) return cachedScopes;
	const loopback = new BlockList();
	loopback.addSubnet("127.0.0.0", 8, "ipv4");
	loopback.addAddress("0.0.0.0", "ipv4");
	loopback.addAddress("::1", "ipv6");
	const shared = new BlockList();
	shared.addSubnet("100.64.0.0", 10, "ipv4");
	const privateNet = new BlockList();
	for (const [net, prefix] of [
		["10.0.0.0", 8],
		["172.16.0.0", 12],
		["192.168.0.0", 16],
		["169.254.0.0", 16],
	] as const) {
		privateNet.addSubnet(net, prefix, "ipv4");
	}
	privateNet.addSubnet("fc00::", 7, "ipv6");
	privateNet.addSubnet("fe80::", 10, "ipv6");
	cachedScopes = { loopback, shared, private: privateNet };
	return cachedScopes;
}

function classifyPlainTransport(url: string): { protocol: "http:" | "ws:"; scope: PlainHttpScope } | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "ws:") return null;
	const rawHost = parsed.hostname.toLowerCase();
	// Strip a trailing DNS root dot for the notice only (without broadening isLoopbackUrl's trust policy).
	const dnsHost = rawHost.replace(/\.+$/u, "");
	if (isLoopbackHost(dnsHost)) return null;
	const host = dnsHost.replace(/^\[|\]$/gu, "");
	const family = isIP(host);
	if (family === 4 || family === 6) {
		const type = family === 4 ? "ipv4" : "ipv6";
		const scopes = addressScopes();
		if (scopes.loopback.check(host, type)) return null;
		if (scopes.shared.check(host, type)) return { protocol: parsed.protocol, scope: "shared" };
		if (scopes.private.check(host, type)) return { protocol: parsed.protocol, scope: "private" };
	}
	return { protocol: parsed.protocol, scope: "remote" };
}

/**
 * Plaintext transport notice for a connection URL (`http://` or `ws://`), or null
 * for `https://`, `wss://`, and loopback. Never echoes the URL itself; classifies
 * RFC 6598 shared space (100.64.0.0/10) without claiming public exposure or
 * guaranteed tunnel encryption.
 */
export function plainHttpWarning(url: string | undefined, subject?: string): string | null {
	if (url === undefined) return null;
	const hit = classifyPlainTransport(url);
	if (hit === null) return null;
	const actor = subject ? subject : "This endpoint";
	const transport = hit.protocol === "ws:" ? "plain ws://" : "plain HTTP";
	const secure = hit.protocol === "ws:" ? "wss://" : "https://";
	if (hit.scope === "shared") {
		return `${actor} (${transport}, 100.64/10): prompts/keys unencrypted unless tunneled (Tailscale/SSH)`;
	}
	if (hit.scope === "private") {
		return `${actor} (${transport}, private/LAN): prompts/keys unencrypted unless tunneled (use ${secure})`;
	}
	return `${actor} (${transport}, non-loopback): prompts/keys unencrypted unless tunneled (use ${secure})`;
}
