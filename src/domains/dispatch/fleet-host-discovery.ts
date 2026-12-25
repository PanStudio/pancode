// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { FleetHostSettings } from "../../core/defaults.js";
import { sshHostAliases } from "../../core/ssh-hosts.js";
import type { TailscalePeerSnapshotResult } from "../../core/tailscale.js";
import { readTailscalePeerSnapshot } from "../../core/tailscale.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";

export interface MyComputer {
	name: string;
	address: string;
	os: string | null;
	online: boolean | null;
	source: "tailscale" | "ssh-config";
	registeredAs: string | null;
	note: string | null;
}

export interface MyMachines {
	self: { dnsName: string | null; os: string | null } | null;
	computers: MyComputer[];
	phones: number;
	tailscale: "ok" | Extract<TailscalePeerSnapshotResult, { ok: false }>["code"];
	reason: string | null;
}

const OS_DISPLAY_NAMES: Readonly<Record<string, string>> = {
	linux: "Linux",
	macos: "macOS",
	windows: "Windows",
	freebsd: "FreeBSD",
	openbsd: "OpenBSD",
	netbsd: "NetBSD",
};

function displayOs(raw: string | null): string | null {
	if (raw === null) return null;
	const clean = sanitizeCallTargetText(raw).trim();
	if (clean.length === 0) return null;
	return OS_DISPLAY_NAMES[clean.toLowerCase()] ?? clean;
}

function normalizeHostKey(value: string): string {
	return value.toLowerCase().replace(/\.$/u, "");
}

function registeredHostFor(
	hosts: ReadonlyArray<FleetHostSettings>,
	candidates: ReadonlyArray<string | null | undefined>,
): string | null {
	const keys = new Set<string>();
	for (const candidate of candidates) {
		if (typeof candidate !== "string") continue;
		const key = normalizeHostKey(candidate);
		if (key.length > 0) keys.add(key);
	}
	const match = hosts.find((host) => keys.has(normalizeHostKey(host.host)));
	return match?.id ?? null;
}

/** List your own computers from Tailscale and SSH config without probing SSH or worker readiness. */
export async function findMyMachines(options: {
	home: string | null;
	hosts: ReadonlyArray<FleetHostSettings>;
	signal?: AbortSignal;
}): Promise<MyMachines> {
	if (options.home === null) {
		return {
			self: null,
			computers: [],
			phones: 0,
			tailscale: "unavailable",
			reason: "Machine discovery is disabled.",
		};
	}

	let sshAliases: string[] = [];
	let sshWarning: string | null = null;
	try {
		sshAliases = sshHostAliases(options.home);
	} catch (error) {
		sshWarning = `Cannot list SSH aliases: ${sanitizeCallTargetText(error instanceof Error ? error.message : String(error))}`;
	}

	let tailscaleResult: TailscalePeerSnapshotResult;
	try {
		tailscaleResult = await readTailscalePeerSnapshot({
			timeoutMs: 10_000,
			...(options.signal !== undefined ? { signal: options.signal } : {}),
		});
	} catch {
		tailscaleResult = {
			ok: false,
			code: "unavailable",
			reason: "Fresh local Tailscale peer status is unavailable.",
		};
	}

	const computers: MyComputer[] = [];
	const addedSshKeys = new Set<string>();
	// Keep SSH config aliases ahead of Tailscale peers so custom User, Port, or ProxyJump options are preserved.
	for (const alias of sshAliases) {
		const cleanAlias = sanitizeCallTargetText(alias).trim();
		if (cleanAlias.length === 0) continue;
		const key = normalizeHostKey(cleanAlias);
		if (key.length === 0 || addedSshKeys.has(key)) continue;
		addedSshKeys.add(key);
		computers.push({
			name: cleanAlias,
			address: cleanAlias,
			os: null,
			online: null,
			source: "ssh-config",
			registeredAs: registeredHostFor(options.hosts, [cleanAlias]),
			note: null,
		});
	}

	let self: { dnsName: string | null; os: string | null } | null = null;
	let phones = 0;
	let tailscale: MyMachines["tailscale"];
	let tailscaleReason: string | null = null;

	if (tailscaleResult.ok) {
		tailscale = "ok";
		const { snapshot } = tailscaleResult;
		self = { dnsName: snapshot.self.dnsName, os: displayOs(snapshot.self.os) };
		if (snapshot.self.userId === null) {
			tailscaleReason = "Tailscale did not report this computer's owner.";
		} else {
			for (const peer of snapshot.peers) {
				if (
					peer.id === snapshot.self.id ||
					peer.userId === null ||
					peer.userId !== snapshot.self.userId ||
					peer.tagged ||
					peer.shareeNode
				) {
					continue;
				}
				if (peer.os !== null && /^(android|ios)$/iu.test(peer.os)) {
					phones += 1;
					continue;
				}
				const address = peer.dnsName ?? peer.tailscaleIps[0];
				if (!address) continue;
				const shortDns = peer.dnsName?.split(".")[0];
				const name = sanitizeCallTargetText(peer.hostName ?? "").trim() || shortDns || address;
				const os = displayOs(peer.os);
				const note =
					peer.os !== null && /^windows$/iu.test(peer.os) ? "Windows can send work but cannot run workers" : null;
				const matchCandidates = [name, peer.hostName, peer.dnsName, shortDns, ...peer.tailscaleIps];
				if (
					matchCandidates.some((candidate) => typeof candidate === "string" && addedSshKeys.has(normalizeHostKey(candidate)))
				) {
					continue;
				}
				const registeredAs = registeredHostFor(options.hosts, matchCandidates);
				computers.push({
					name,
					address,
					os,
					online: peer.online,
					source: "tailscale",
					registeredAs,
					note,
				});
			}
		}
	} else {
		tailscale = tailscaleResult.code;
		tailscaleReason = tailscaleResult.reason;
	}

	computers.sort(
		(a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.address.localeCompare(b.address),
	);

	const reasons = [tailscaleReason, sshWarning].filter((item): item is string => item !== null);
	return {
		self,
		computers,
		phones,
		tailscale,
		reason: reasons.length > 0 ? reasons.join(" ") : null,
	};
}
