// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ok, strictEqual } from "node:assert/strict";
import { it } from "node:test";
import { redactTelemetryValue } from "../../src/domains/telemetry/objects.js";
import { createRedactionTally } from "../../src/lib/secrets/redact.js";

it("a settings snapshot keeps the apiKeyEnvVar name and still withholds credential values", () => {
	const settings = {
		connections: [
			{
				id: "proxy",
				auth: { apiKeyEnvVar: "OPENAI_API_KEY", apiKey: "plain-words-passphrase" },
				headers: { Authorization: "Bearer abc" },
			},
		],
	};
	const out = redactTelemetryValue(settings, createRedactionTally(), true);
	const connection = out.connections[0];
	strictEqual(connection?.auth.apiKeyEnvVar, "OPENAI_API_KEY");
	ok(connection?.auth.apiKey.startsWith("[redacted:"));
	strictEqual(connection?.headers.Authorization, "[redacted:headers]");
});
