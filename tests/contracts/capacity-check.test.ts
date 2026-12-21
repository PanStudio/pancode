// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type CapacityObservations,
	type CapacitySnapshot,
	evaluateCapacity,
	type HostObservation,
	type RouteObservation,
} from "../../src/domains/dispatch/capacity-check.js";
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
	answeredAt: at(0),
	allowance: { pool: "p" },
	endpoint: { key: "https://a", limit: 4, used: 0, assumed: false },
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
		const alias = route({ connection: "b", endpoint: { key: "https://b", limit: 4, used: 0, assumed: false } });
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
			routes: [route({ endpoint: { key: "https://a", limit: 4, used: 4, assumed: false } })],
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
});
