// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FileAuthStorageBackend } from "../../src/domains/providers/auth/backend-file.js";
import { AuthStorage } from "../../src/domains/providers/auth/storage.js";
import { isConnectionEligibleRuntime, isFleetDefaultEligibleRuntime } from "../../src/domains/providers/index.js";
import antigravityRuntime from "../../src/domains/providers/runtimes/antigravity.js";
import openAICompatRuntime from "../../src/domains/providers/runtimes/protocol/openai-compat.js";
import { registerPancodeOAuthProviders } from "../../src/engine/oauth.js";
import { jsonResponse } from "../harness/quota-fetch.js";

describe("auth oauth refresh", () => {
	registerPancodeOAuthProviders();
	const realFetch = globalThis.fetch;
	const globusResponse = (access: string, refresh = "refresh-new", expiresIn = 3600) =>
		jsonResponse({
			access_token: "root-token-not-gateway",
			resource_server: "auth.globus.org",
			other_tokens: [
				{
					resource_server: "681c10cc-f684-4540-bcd7-0b4df3bc26ef",
					access_token: access,
					refresh_token: refresh,
					expires_in: expiresIn,
				},
			],
		});

	let root: string;
	let path: string;
	let calls: Array<{ url: string; body: string }>;
	const open = () => new AuthStorage(new FileAuthStorageBackend(path));
	const mockFetch = (fn: (url: string, init?: RequestInit) => Promise<Response>) => {
		globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
			calls.push({ url: String(url), body: String(init?.body) });
			return fn(String(url), init);
		}) as typeof fetch;
	};
	const seed = (expiresInMs: number, provider = "alcf", access = "old-access", withMistral = provider === "alcf") => {
		const lines = [
			"version: 2",
			"entries:",
			`  ${provider}:`,
			"    type: oauth",
			`    access: ${access}`,
			"    refresh: refresh-old",
			`    expires: ${Date.now() + expiresInMs}`,
			"    updatedAt: 2026-01-01T00:00:00.000Z",
			...(withMistral ? ["  mistral:", "    type: api_key", '    key: "sk-keep"'] : []),
			"",
		];
		writeFileSync(path, lines.join("\n"), "utf8");
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pancode-oauth-refresh-"));
		path = join(root, "credentials.yaml");
		calls = [];
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
		rmSync(root, { recursive: true, force: true });
	});

	it("preserves credentials on rejection, network error, and write failure, and propagates abort", async () => {
		seed(-1000);
		const before = readFileSync(path, "utf8");
		mockFetch(async () => new Response("invalid_grant", { status: 400 }));
		const rejectedStore = open();
		const rejected = await rejectedStore.resolveApiKey("alcf");
		deepStrictEqual(
			[rejected.apiKey, rejected.available, rejected.source, rejectedStore.status("alcf").available],
			[undefined, false, "stored-oauth", false],
		);
		strictEqual(readFileSync(path, "utf8"), before);

		mockFetch(async () => {
			throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
		});
		const net = await open().resolveApiKey("alcf");
		strictEqual(net.available, false);
		ok(/network error/.test(net.detail ?? "") && !/again\./.test(net.detail ?? ""), String(net.detail));
		strictEqual(readFileSync(path, "utf8"), before);

		mockFetch(async () => globusResponse("access-unwritable"));
		const backend = new FileAuthStorageBackend(path);
		const unwritable = new AuthStorage({
			read: () => backend.read(),
			withLock: (fn) => backend.withLock(fn),
			withLockAsync: (fn, options) =>
				backend.withLockAsync(async (cur) => {
					const out = await fn(cur);
					if (out.next !== undefined) throw new Error("ENOSPC: no space left on device");
					return out;
				}, options),
		});
		strictEqual((await unwritable.resolveApiKey("alcf")).apiKey, undefined);
		strictEqual(readFileSync(path, "utf8"), before);
		const kept = unwritable.get("alcf");
		ok(kept?.type === "oauth" && kept.access === "old-access");

		const controller = new AbortController();
		globalThis.fetch = ((_u: unknown, init?: RequestInit) =>
			new Promise((_res, rej) => {
				init?.signal?.addEventListener("abort", () => rej(init.signal?.reason));
				controller.abort(new Error("operator cancelled"));
			})) as typeof fetch;
		await rejects(open().resolveApiKey("alcf", { signal: controller.signal }), /operator cancelled/);
	});
});

describe("fleet default eligibility", () => {
	it("an ACP agent connection serves the agents routed to it but never becomes the fleet default", () => {
		strictEqual(isConnectionEligibleRuntime(antigravityRuntime), true);
		strictEqual(isFleetDefaultEligibleRuntime(antigravityRuntime), false);
		strictEqual(isFleetDefaultEligibleRuntime(openAICompatRuntime), true);
	});
});
