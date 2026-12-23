// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runTelemetryShare } from "../../src/cli/telemetry-share.js";
import type { TelemetryContext } from "../../src/core/telemetry/context.js";
import { newAttemptId, newCallId } from "../../src/core/telemetry/ids.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { isFixedPoint } from "../../src/domains/report/body.js";
import { newReportId } from "../../src/domains/report/draft.js";
import {
	type LocalIdentity,
	maskSummary,
	openShare,
	planReport,
	REPORT_SHARING_OFF,
	type ReportDraft,
	rememberIdentity,
	renderReport,
	type SealedShare,
	type SharePlaintext,
	scrubText,
	sealShare,
} from "../../src/domains/report/index.js";
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";

describe("report share", () => {
	const vector = JSON.parse(readFileSync(new URL("../fixtures/share-seal-vector.json", import.meta.url), "utf8")) as {
		recipient: { seed: string; publicKey: string; kid: string };
		nonce: string;
		plaintext: SharePlaintext;
		envelope: SealedShare;
	};

	async function sealedSession(stateDir: string, sessionId: string): Promise<void> {
		const context: TelemetryContext = { sessionId, agent: { role: "main", id: sessionId } };
		const journal = await openCallJournal({
			directory: telemetrySessionDirectory(stateDir, sessionId),
			context,
			writer: { pancodeVersion: "0.0.0-test", piVersion: "test" },
		});
		const records = [
			{ kind: "session.opened", data: {} },
			{ kind: "tool.settled", data: { tool: "read", outcome: "ok", durationMs: 3 } },
			{ kind: "tool.settled", data: { tool: "read", outcome: "blocked", durationMs: 0, blocked: "refused" } },
			{ kind: "tool.settled", data: { tool: "ledger_private_lookup", outcome: "error", durationMs: 1 } },
			{
				kind: "turn.settled",
				data: { stopReason: "stop", terminal: { cause: null, stage: null, retries: 0, callIds: [] } },
			},
		];
		for (const { kind, data } of records)
			journal.enqueue({ kind, data, ctx: context, wallMs: Date.now(), mono: performance.now() } as Parameters<
				typeof journal.enqueue
			>[0]);
		const callId = newCallId();
		const attemptId = newAttemptId();
		const usage = { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 };
		journal.enqueue({
			kind: "call.settled",
			ctx: { ...context, callId, attemptId },
			wallMs: Date.now(),
			mono: performance.now(),
			data: {
				...callSettlementFromMessage({ stopReason: "stop", usage }, "none"),
				callId,
				attemptId,
				attempt: 0,
				stages: { settle: 1 },
				roundKind: "normal",
				toolChoice: "auto",
				connection: {
					connectionId: "fixture",
					runtimeId: "fixture",
					api: "fixture",
					requestedModel: "qwen3-coder",
					reportedModel: { kind: "unknown", reason: "not-observed" },
				},
			},
		});
		await journal.flush();
		ok(await journal.seal());
		await journal.close();
	}

	it("a fresh seal opens with the recipient key and names only its key id, share id and kind", () => {
		const sealed = sealShare(vector.plaintext, { recipient: { publicKey: vector.recipient.publicKey } });
		deepStrictEqual(Object.keys(sealed).sort(), ["ct", "enc", "format", "kid", "kind", "nonce", "shareId", "v"]);
		strictEqual(sealed.v, 2);
		strictEqual(sealed.kid, vector.recipient.kid);
		ok(!JSON.stringify(sealed).includes(vector.plaintext.archive));
		deepStrictEqual(openShare(sealed, vector.recipient.seed), vector.plaintext);
		// The fixed cross-language v2 vector (IETF draft-connolly-cfrg-xwing-kem-11 Appendix C vector 1) opens directly.
		deepStrictEqual(openShare(vector.envelope, vector.recipient.seed), vector.plaintext);
		// Without a compiled recipient key, default sealing stays off.
		throws(() => sealShare(vector.plaintext), /no share recipient/u);
		// Multi-MiB archives round-trip without overflowing base64 validation.
		const largePlain: SharePlaintext = {
			...vector.plaintext,
			archive: Buffer.alloc(5 * 1024 * 1024, 0x5a).toString("base64"),
		};
		const largeSealed = sealShare(largePlain, { recipient: { publicKey: vector.recipient.publicKey } });
		deepStrictEqual(openShare(largeSealed, vector.recipient.seed), largePlain);
	});

	it("a key past its notAfter seals nothing (SF-20)", () => {
		const expired = { publicKey: vector.recipient.publicKey, notAfter: "2026-01-01" };
		const lastDay = new Date("2026-01-01T23:59:59.999Z");
		strictEqual(sealShare(vector.plaintext, { recipient: expired, now: lastDay }).kid, vector.recipient.kid);
		throws(() => sealShare(vector.plaintext, { recipient: expired, now: new Date("2026-01-02T00:00:00Z") }), /too old/u);
		// Leap days honor the full UTC day; impossible calendar days fail closed rather than normalizing.
		const leap = { publicKey: vector.recipient.publicKey, notAfter: "2028-02-29" };
		strictEqual(
			sealShare(vector.plaintext, { recipient: leap, now: new Date("2028-02-29T23:59:59.999Z") }).kid,
			vector.recipient.kid,
		);
		throws(
			() =>
				sealShare(vector.plaintext, {
					recipient: { publicKey: vector.recipient.publicKey, notAfter: "2026-02-29" },
					now: new Date("2026-01-15T00:00:00Z"),
				}),
			/too old/u,
		);
		throws(
			() =>
				sealShare(vector.plaintext, {
					recipient: { publicKey: vector.recipient.publicKey, notAfter: "2026-04-31" },
					now: new Date("2026-01-15T00:00:00Z"),
				}),
			/too old/u,
		);
	});

	it("an altered envelope does not open", () => {
		const seed = vector.recipient.seed;
		const ct = Buffer.from(vector.envelope.ct, "base64");
		ct[0] = (ct[0] ?? 0) ^ 1;
		throws(() => openShare({ ...vector.envelope, ct: ct.toString("base64") }, seed), /does not authenticate/u);
		const enc = Buffer.from(vector.envelope.enc, "base64");
		enc[0] = (enc[0] ?? 0) ^ 1;
		throws(() => openShare({ ...vector.envelope, enc: enc.toString("base64") }, seed), /does not authenticate/u);
		// The share id is authenticated: moving the ciphertext under another id fails.
		throws(() => openShare({ ...vector.envelope, shareId: "shr_ffffffffffffffff" }, seed), /does not authenticate/u);
		throws(() => openShare({ ...vector.envelope, kind: "report-bundle" }, seed), /does not authenticate/u);
		throws(() => openShare({ ...vector.envelope, kid: "0000000000000000" }, seed), /sealed to key/u);
		// Version 1 (classical X25519) envelopes are refused unconditionally.
		throws(() => openShare({ ...vector.envelope, v: 1 }, seed), /not a version 2/u);
		const { enc: _drop, ...withoutEnc } = vector.envelope;
		throws(
			() => openShare({ ...withoutEnc, v: 1, epk: "t5W8RdqHanNNTdkqZ+Tbzvq0S7mejRWvtSrq6Awpagw=" }, seed),
			/not a version 2/u,
		);
	});

	it("telemetry share --send is turned off", async () => {
		const root = await mkdtemp(join(tmpdir(), "telemetry-share-send-"));
		try {
			const stateDir = join(root, "state");
			await sealedSession(stateDir, "ses_send");
			let out = "";
			let err = "";
			const code = await runTelemetryShare(["--session", "ses_send", "--send", "--consent", "debug", "--yes"], {
				stateDir,
				interactive: false,
				stdout: (text) => {
					out += text;
				},
				stderr: (text) => {
					err += text;
				},
			});
			strictEqual(code, 2);
			strictEqual(err, `${REPORT_SHARING_OFF}\n`);
			strictEqual(out, "");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("report draft", () => {
	const identity: LocalIdentity = {
		packageRoot: "/opt/pkgs/node_modules/pancode",
		paths: ["/home/alice", "/home/alice/work/acme-app"],
		remotes: [],
		names: [
			{ kind: "host", value: "lab-node7" },
			{ kind: "user", value: "alice" },
			{ kind: "project", value: "acme-app" },
		],
	};

	function draft(happened: string): ReportDraft {
		return {
			id: newReportId(Date.parse("2026-11-09T00:00:00Z")),
			createdAt: "2026-11-09T00:00:00.000Z",
			kind: "bug",
			origin: "operator",
			title: "fix: the loop stopped early on lab-node7",
			sections: { happened, operatorWords: "it just stopped", expected: "", reproduce: "", notKnown: [] },
			observed: [{ code: "turn-ended", values: { stopReason: "error", cause: "internal", stage: "send", retries: 2 } }],
			environment: {
				pancode: "0.7.1-dev",
				platform: "linux-x64",
				node: "24.1",
				install: "installer",
				surface: "tui",
				autonomy: "default",
				runtime: null,
				model: null,
			},
			includeModel: false,
			area: "dispatch",
			trigger: "operator",
			cause: "internal",
			fingerprint: null,
			links: [445],
			sessionId: null,
			unmasked: [],
		};
	}

	it("the scrubber masks this machine's path, host, remote, e-mail and a token, and one mask can be let through", () => {
		const token = `ghp_${"a1B2".repeat(9)}`;
		const text = `In /home/alice/work/acme-app/src/x.ts on lab-node7, remote git@github.com:org/private.git, mail alice.s@example.org, key ${token}.`;
		const scrubbed = scrubText(text, identity);
		ok(!scrubbed.text.includes("alice") && !scrubbed.text.includes("lab-node7") && !scrubbed.text.includes(token));
		for (const marker of ["<path>", "<host>", "<remote>", "<email>", "[redacted:github-token]"])
			ok(scrubbed.text.includes(marker), marker);
		deepStrictEqual(scrubbed.masks.map((mask) => mask.kind).sort(), ["email", "host", "path", "remote", "secret"]);

		const host = scrubbed.masks.find((mask) => mask.kind === "host")?.id ?? "";
		const unmasked = scrubText(text, identity, [host, "secret"]);
		strictEqual(unmasked.text, scrubbed.text.replace("<host>", "lab-node7"));
	});

	it("the scrubber masks a key this process holds by value, and provider key prefixes by shape (R2-safety-secrets-04)", () => {
		const held = "Zq8vLm3Kp0Rt7Wx2Yb5Nc9Hd";
		const saved = process.env.GROQ_API_KEY;
		process.env.GROQ_API_KEY = held;
		try {
			const scrubbed = scrubText(`request failed with key ${held} from groq`, identity);
			strictEqual(scrubbed.text, "request failed with key [redacted:known] from groq");
		} finally {
			if (saved === undefined) delete process.env.GROQ_API_KEY;
			else process.env.GROQ_API_KEY = saved;
		}
		for (const prefix of ["gsk_", "hf_", "xai-", "nvapi-", "csk-", "pplx-", "r8_", "npm_"]) {
			const key = `${prefix}AbCdEfGh1234IjKlMn5678OpQr`;
			ok(!scrubText(`token ${key} rejected`, identity).text.includes(key), prefix);
		}
		strictEqual(maskSummary([]), "Nothing needed masking. No secrets recognized.");
	});

	it("names beside . _ - and escapes, spaced and non-ASCII path tails, flagged paths and IPv6 are masked (R2-safety-secrets-10)", () => {
		const cases: Array<[string, string]> = [
			["host lab-node7.local and alice.pem", "host <host>.local and <user>.pem"],
			["/home/alice/My Secret Project/plan.md is gone", "<path> is gone"],
			["/home/alice/Plan B/src/x.ts:3 broke", "<path>:3 broke"],
			["acme-app_test and id_alice", "<project>_test and id_<user>"],
			['{"log":"user\\nalice\\tok"}', '{"log":"user\\n<user>\\tok"}'],
			["see %2Fsrv%2Falice%2Fwork", "see %2Fsrv%2F<user>%2Fwork"],
			["~bob/secret-proj/x.ts and -I/opt/inc/x", "<path> and -I<path>"],
			["C:\\Users\\Bob Smith\\Documents\\secret.txt", "<path>"],
			["/srv/josé/notes/x.md", "<path>"],
			["fe80::1ff:fe23:4567:890a and 2001:db8::7, not ::1 or 10:30:00", "<ip> and <ip>, not ::1 or 10:30:00"],
		];
		for (const [raw, expected] of cases) strictEqual(scrubText(raw, identity).text, expected, raw);
	});

	it("a draft resumed elsewhere still masks the machine it was composed on (R2-safety-secrets-11)", () => {
		const elsewhere: LocalIdentity = {
			packageRoot: null,
			paths: ["/home/alice", "/home/alice/other"],
			remotes: [],
			names: [{ kind: "project", value: "other-repo" }],
		};
		const composed = rememberIdentity(draft("acme-app at /home/alice/work/acme-app/src/x.ts stopped"), identity);
		const saved: ReportDraft = JSON.parse(JSON.stringify(composed));
		const plan = planReport(saved, { identity: elsewhere, transport: { kind: "file" } });
		strictEqual(plan.rendered.title, "fix(dispatch): the loop stopped early on <host>");
		ok(plan.rendered.body.includes("<project> at <path> stopped"), plan.rendered.body);
		deepStrictEqual(plan.gates, []);
		strictEqual(renderReport(draft("acme-app"), elsewhere).body.includes("acme-app"), true);
	});

	it("a rendered report is a fixed point of the scrubber, hostile prose included", () => {
		const hostile = [
			"see https://example.com/home/alice/x?p=/home/alice/y and https://github.com/panmorphic/pancode/issues/445.",
			"(/home/alice/a.ts:12), path:/srv/data/x, ~/notes/today.md; C:\\Users\\alice\\x.txt",
			"alicewonder kept, alice's name and Alice masked, acme-app/src kept as project, 10.1.2.3:8080 and 127.0.0.1",
			"/opt/pkgs/node_modules/pancode/dist/cli/index.js crashed; user@host.example:team/repo.git",
		].join("\n");
		const rendered = renderReport(draft(hostile), identity);
		ok(isFixedPoint(rendered, identity));
		ok(rendered.body.includes("alicewonder kept"));
		ok(rendered.body.includes("pancode/dist/cli/index.js crashed"));
		ok(rendered.body.includes("https://github.com/panmorphic/pancode/issues/445."));
		ok(!/alice\b|lab-node7|10\.1\.2\.3|\/srv\/data/u.test(rendered.body.replace("alicewonder", "")));
		ok(rendered.body.includes("The last turn ended (`error`) on `internal` at stage `send` after 2 retries."));
		strictEqual(rendered.title, "fix(dispatch): the loop stopped early on <host>");
	});

	it("a target named with product vocabulary is not masked in report text; a private target name is", () => {
		const withConnections: LocalIdentity = {
			...identity,
			names: [...identity.names, { kind: "connection", value: "copilot" }, { kind: "connection", value: "lab-gpu" }],
		};
		const { text } = scrubText("the copilot-sdk runtime on copilot failed, then lab-gpu did", withConnections);
		strictEqual(text, "the copilot-sdk runtime on copilot failed, then <connection> did");
	});
});
