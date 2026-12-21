// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	type CapacityObservations,
	type CapacitySnapshot,
	evaluateCapacity,
	type HostObservation,
	type QuotaLogin,
	type RouteObservation,
	readingIsOfLogin,
} from "../../src/domains/dispatch/capacity-check.js";
import { observeCapacityUse } from "../../src/domains/dispatch/capacity-lease.js";
import type { QuotaReading } from "../../src/domains/quota/index.js";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const at = (msAgo: number): string => new Date(NOW - msAgo).toISOString();
const GIB = 1024 ** 3;
const HOUR = 60 * 60_000;

const host = (over: Partial<HostObservation> = {}): HostObservation => ({
	id: "local",
	observedAt: at(0),
	project: { eligible: true, reason: null },
	reachable: { value: true, at: at(0) },
	slots: { limit: 8, used: 0 },
	resources: {
		disk: { total: 100 * GIB, free: 50 * GIB },
		memory: { total: 32 * GIB, free: 16 * GIB },
		cpu: { total: 16, free: 12 },
		gpu: { total: null, free: null },
		vram: { total: null, free: null },
	},
	...over,
});

const route = (over: Partial<RouteObservation> = {}): RouteObservation => ({
	connection: "a",
	model: "m",
	refusal: null,
	doubt: null,
	answered: [{ at: at(0), models: ["m"] }],
	elsewhere: new Map(),
	allowance: { pool: "p" },
	endpoint: { key: "https://a", limit: 4, used: 0, basis: "measured" },
	...over,
});

const reading = (windows: QuotaReading["windows"]): QuotaReading => ({
	provider: "copilot",
	connectionId: "copilot",
	source: "poll",
	observedAt: at(60_000),
	validUntil: at(-60_000),
	windows,
	displayName: "Copilot",
	status: "ok",
	access: "unknown",
	overage: "unknown",
});
const HALF_USED = reading([{ key: "weekly", usedPct: { kind: "measured", value: 50, source: "provider" } }]);

const check = (over: Partial<CapacityObservations> = {}): CapacitySnapshot =>
	evaluateCapacity({
		nowMs: NOW,
		project: "/work",
		unsettled: null,
		target: "/work",
		need: { workers: 1, resources: {} },
		placement: (over.hosts ?? [host()]).map((entry) => entry.id),
		admission: { limit: 16, used: 0, draining: null },
		hosts: [host()],
		routes: [route()],
		unrouted: null,
		readings: new Map([["p", HALF_USED]]),
		...over,
	});

const answer = (snapshot: CapacitySnapshot, requirement: string) => {
	const found = snapshot.requirements.find((entry) => entry.requirement === requirement);
	return [found?.status, found?.reason ?? ""] as const;
};

describe("fleet capacity check (#107)", () => {
	it("answers unknown for a host whose check is older than a day, whatever that check found", () => {
		const resources = { disk: 10 * GIB };
		strictEqual(check({ need: { workers: 1, resources } }).status, "fits");
		const old = host({ id: "blade", observedAt: at(25 * HOUR), reachable: { value: true, at: at(25 * HOUR) } });
		const snapshot = check({ hosts: [old], need: { workers: 1, resources } });
		strictEqual(snapshot.status, "unknown");
		for (const requirement of ["project", "reachable", "disk"]) {
			const [status, reason] = answer(snapshot, requirement);
			strictEqual(status, "unknown");
			match(reason, /last checked 25h00m ago/);
		}
	});

	it("counts two aliases on one quota once", () => {
		const alias = route({ connection: "b", endpoint: { key: "https://b", limit: 4, used: 0, basis: "measured" } });
		const need = { workers: 5, resources: {} };
		const shared = check({ need, routes: [route(), alias] });
		deepStrictEqual(
			shared.inference.pools.map((pool) => [pool.id, pool.connections, pool.allowance]),
			[["p", ["a", "b"], "finite"]],
		);
		deepStrictEqual(answer(shared, "inference"), ["blocked", "needs 5 inference requests at once; 4 free"]);
		const readings = new Map([
			["p", HALF_USED],
			["q", HALF_USED],
		]);
		const separate = check({ need, readings, routes: [route(), { ...alias, allowance: { pool: "q" } }] });
		strictEqual(answer(separate, "inference")[0], "fits");
	});

	it("blocks an unlimited entitlement whose inference slots are full", () => {
		const unlimited = reading([{ key: "chat", usedPct: { kind: "absent", reason: "not-applicable" }, unlimited: true }]);
		const snapshot = check({
			readings: new Map([["p", unlimited]]),
			routes: [route({ endpoint: { key: "https://a", limit: 4, used: 4, basis: "measured" } })],
		});
		strictEqual(snapshot.inference.pools[0]?.allowance, "unlimited");
		strictEqual(snapshot.inference.pools[0]?.status, "fits");
		deepStrictEqual(answer(snapshot, "inference"), ["blocked", "a: 0 of 4 inference slots free"]);
		strictEqual(snapshot.status, "blocked");
	});

	it("blocks a workload that needs more disk than the target volume has free", () => {
		const snapshot = check({ need: { workers: 1, resources: { disk: 60 * GIB } } });
		deepStrictEqual(answer(snapshot, "disk"), ["blocked", "needs 60.0 GiB; 50.0 GiB disk free on this host"]);
		strictEqual(snapshot.status, "blocked");
	});

	it("answers unknown for a GPU nobody measured, and never blends two hosts into one that fits", () => {
		const need = { workers: 1, resources: { disk: 10 * GIB, gpu: 1 } };
		const snapshot = check({ need });
		deepStrictEqual(answer(snapshot, "gpu"), ["unknown", "needs 1; gpu is not measured on this host"]);
		strictEqual(snapshot.status, "unknown");
		const full = { ...host().resources, disk: { total: 100 * GIB, free: GIB }, gpu: { total: 1, free: 1 } };
		const pair = check({ need, hosts: [host(), host({ id: "blade", resources: full })] });
		strictEqual(pair.status, "unknown");
		strictEqual(pair.grantsAuthority, false);
	});

	it("judges a loopback address on a remote host by that host's own check alone", () => {
		const blade = host({ id: "blade" });
		const from = (found: { at: string; serves: boolean } | null, basis: "measured" | "stated" = "stated") =>
			answer(
				check({
					hosts: [blade],
					routes: [
						route({
							elsewhere: new Map([["blade", found]]),
							endpoint: { key: "http://127.0.0.1:1", limit: 4, used: 0, basis },
						}),
					],
				}),
				"inference",
			)[0];
		strictEqual(from({ at: at(HOUR), serves: false }), "blocked");
		strictEqual(from(null), "unknown");
		strictEqual(from({ at: at(25 * HOUR), serves: true }), "unknown");
		strictEqual(from({ at: at(HOUR), serves: true }), "fits");
		// This machine's slot count says nothing about the other server.
		strictEqual(from({ at: at(HOUR), serves: true }, "measured"), "unknown");
	});

	it("takes a streamed quota reading only for the login that made the call", () => {
		const login: QuotaLogin = {
			provider: "codex",
			connections: ["main"],
			storedAt: at(2 * 60_000),
			account: "b",
			pseudonym: null,
		};
		const streamed: QuotaReading = {
			...HALF_USED,
			provider: "codex",
			connectionId: "main",
			source: "stream-event",
			account: "b",
		};
		strictEqual(readingIsOfLogin(streamed, login), true);
		strictEqual(readingIsOfLogin({ ...streamed, provider: "codex-cli" }, login), false);
		strictEqual(readingIsOfLogin({ ...streamed, observedAt: at(3 * 60_000) }, login), false);
		strictEqual(readingIsOfLogin({ ...streamed, account: "a" }, login), false);
	});

	it("answers unknown for a model no sighting covers, and for an allowance nothing reports", () => {
		const other = check({ routes: [route({ answered: [{ at: at(0), models: ["other"] }] })] });
		strictEqual(answer(other, "inference")[0], "unknown");
		strictEqual(answer(check({ routes: [route({ allowance: null })] }), "inference")[0], "unknown");
	});

	it("never fits an account the provider says reached its limit", () => {
		const snapshot = check({ readings: new Map([["p", { ...HALF_USED, limitReached: true }]]) });
		strictEqual(answer(snapshot, "inference")[0], "unknown");
	});

	it("does not count the expired reservation of a dead owner, and leaves the store as it was", (t) => {
		const state = mkdtempSync(join(tmpdir(), "pancode-capacity-check-"));
		const before = process.env.PANCODE_STATE_DIR;
		process.env.PANCODE_STATE_DIR = state;
		t.after(() => {
			if (before === undefined) delete process.env.PANCODE_STATE_DIR;
			else process.env.PANCODE_STATE_DIR = before;
		});
		const reservation = (ownerId: string, ownerPid: number) => ({
			ownerId,
			ownerPid,
			host: hostname(),
			topology: "parallel",
			status: "active",
			createdAt: at(2 * HOUR),
			expiresAt: at(HOUR),
			settledAt: null,
			members: [
				{
					memberId: "m",
					wave: 0,
					hostId: "local",
					costUpperBoundUsd: 0,
					status: "held",
					consumedAt: null,
					releasedAt: null,
				},
			],
		});
		const store = join(state, "dispatch-admission.json");
		// No platform gives a process this id; the other owner is alive, so its plan still holds its slot.
		const reservations = [reservation("dead", 2 ** 30), reservation("alive", process.pid)];
		const saved = JSON.stringify({ version: 2, draining: null, leases: [], reservations });
		writeFileSync(store, saved);
		strictEqual(observeCapacityUse(NOW).hosts.local, 1);
		strictEqual(readFileSync(store, "utf8"), saved);
	});
});
