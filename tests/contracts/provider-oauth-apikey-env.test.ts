// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { InMemoryAuthStorageBackend } from "../../src/domains/providers/auth/backend-memory.js";
import {
	AuthStorage,
	type RuntimeAuthMetadata,
	resolveAuthConnection,
} from "../../src/domains/providers/auth/storage.js";
import type { ConnectionDescriptor } from "../../src/domains/providers/types/connection-descriptor.js";

// A target's own key variable outranks a stored login, so on an OAuth target it would hand an API key to a
// runtime that refuses anything but OAuth and leave the target unusable. The OAuth login must take effect.
test("an OAuth target that also names apiKeyEnvVar resolves through its OAuth login", () => {
	const runtime: RuntimeAuthMetadata = { id: "openai-codex", tier: "cloud", auth: "oauth" };
	const connection = {
		id: "codex",
		runtime: "openai-codex",
		auth: { apiKeyEnvVar: "CODEX_KEY" },
	} as unknown as ConnectionDescriptor;
	const authConnection = resolveAuthConnection(connection, runtime);
	strictEqual(authConnection.connectionEnvVar, undefined);
	strictEqual(authConnection.explicitEnvVar, undefined);
	strictEqual(authConnection.providerId, "openai-codex");
});

test("an api-key target keeps its apiKeyEnvVar", () => {
	const runtime: RuntimeAuthMetadata = { id: "openai", tier: "cloud", auth: "api-key" };
	const connection = { id: "o", runtime: "openai", auth: { apiKeyEnvVar: "MY_KEY" } } as unknown as ConnectionDescriptor;
	const authConnection = resolveAuthConnection(connection, runtime);
	strictEqual(authConnection.connectionEnvVar, "MY_KEY");
	strictEqual(authConnection.explicitEnvVar, "MY_KEY");
});

// The desktop app's service cannot see the shell, so setup may store a copy of a target's key variable. Every
// target of a runtime shares the runtime's slot (and `auth login` writes it), so the copy must not land there.
test("a key stored for the desktop app is its variable's own, for two targets on one runtime", async () => {
	const runtime: RuntimeAuthMetadata = { id: "openai-compat", tier: "cloud", auth: "api-key" };
	const connection = (id: string, envVar?: string) =>
		resolveAuthConnection(
			{
				id,
				runtime: "openai-compat",
				url: `https://${id}.example`,
				...(envVar ? { auth: { apiKeyEnvVar: envVar } } : {}),
			} as unknown as ConnectionDescriptor,
			runtime,
		);
	const saved = { A_KEY: process.env.A_KEY, B_KEY: process.env.B_KEY };
	const auth = new AuthStorage(new InMemoryAuthStorageBackend());
	try {
		auth.setApiKey("openai-compat", "sk-login");
		auth.storeEnvKeyCopy(connection("a", "A_KEY"), "sk-a");
		auth.storeEnvKeyCopy(connection("b", "B_KEY"), "sk-b");
		delete process.env.A_KEY;
		delete process.env.B_KEY;

		strictEqual((await auth.resolveForConnection(connection("a", "A_KEY"))).apiKey, "sk-a");
		strictEqual((await auth.resolveForConnection(connection("b", "B_KEY"))).apiKey, "sk-b");
		strictEqual((await auth.resolveForConnection(connection("c"))).apiKey, "sk-login", "the auth login key is kept");
		strictEqual(auth.statusForConnection(connection("a", "A_KEY")).detail, "A_KEY is not set; using its stored copy");

		process.env.A_KEY = "sk-a-rotated";
		strictEqual(
			(await auth.resolveForConnection(connection("a", "A_KEY"))).apiKey,
			"sk-a-rotated",
			"the variable comes first",
		);
	} finally {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});
