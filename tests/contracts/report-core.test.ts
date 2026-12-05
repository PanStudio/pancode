// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { createPrivateKey } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runFlywheelCommand } from "../../src/cli/flywheel.js";
import { runTelemetryShare } from "../../src/cli/telemetry-share.js";
import type { TelemetryContext } from "../../src/core/telemetry/context.js";
import { telemetryHub } from "../../src/core/telemetry/hub.js";
import { newAttemptId, newCallId } from "../../src/core/telemetry/ids.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import {
	bundleDeletionComment,
	isFixedPoint,
	type LocalIdentity,
	maskSummary,
	newReportId,
	openShare,
	parseReportBlock,
	planReport,
	REPORT_SHARING_OFF,
	type ReportCommandRunner,
	type ReportDraft,
	readIntakeIndex,
	rememberIdentity,
	renderReport,
	type SealedShare,
	type SharePlaintext,
	scrubText,
	sealShare,
	telemetryShareDigest,
} from "../../src/domains/report/index.js";
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { packShare, planShare, resolveShareScopes, telemetryShareSource } from "../../src/domains/telemetry/share.js";
import type { ApplicationScope } from "../../src/interactive/application/scope.js";
import { startReportOffers } from "../../src/interactive/application/startup.js";

describe("report offers start", () => {
	it("the report-offer watcher listens before the loop turns, ahead of the first hydrated frame", async () => {
		// Stage 1 has the watcher module loaded by the time the application starts.
		await import("../../src/domains/report/extension.js");
		const stateDir = mkdtempSync(join(tmpdir(), "report-offers-start-"));
		const scope = {
			deps: {
				stateDir,
				chat: { isStreaming: () => false, turnPreparation: () => ({ phase: "idle" }) },
			},
			lastOperatorInputAt: Date.now(),
		} as unknown as ApplicationScope;
		const before = telemetryHub().listeners("domain.failed").length;
		let turned = false;
		setImmediate(() => {
			turned = true;
		});
		startReportOffers(scope);
		try {
			for (let tick = 0; tick < 50 && !scope.reportOffers; tick++) await Promise.resolve();
			strictEqual(turned, false, "the loop turned before the check");
			ok(scope.reportOffers, "the watcher started on a later loop turn");
			strictEqual(telemetryHub().listeners("domain.failed").length, before + 1);
		} finally {
			scope.reportOffers?.dispose();
			rmSync(stateDir, { recursive: true, force: true });
		}
	});
});

describe("report share", () => {
	const vector = JSON.parse(readFileSync(new URL("../fixtures/share-seal-vector.json", import.meta.url), "utf8")) as {
		recipient: { publicKey: string; kid: string; privateKey: string };
		ephemeralPrivateKey: string;
		nonce: string;
		plaintext: SharePlaintext;
		envelope: SealedShare;
	};
	// The vector stores the recipient's raw X25519 key; openShare takes it as PKCS#8 PEM.
	const recipientPem = createPrivateKey({
		key: Buffer.concat([
			Buffer.from("302e020100300506032b656e04220420", "hex"),
			Buffer.from(vector.recipient.privateKey, "base64"),
		]),
		format: "der",
		type: "pkcs8",
	})
		.export({ format: "pem", type: "pkcs8" })
		.toString();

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

	it("sealing the contract's test vector reproduces its envelope byte for byte, and it opens to the plaintext", () => {
		const sealed = sealShare(vector.plaintext, {
			recipient: { publicKey: vector.recipient.publicKey },
			ephemeralPrivateKey: Buffer.from(vector.ephemeralPrivateKey, "base64"),
			nonce: Buffer.from(vector.nonce, "base64"),
		});
		deepStrictEqual(sealed, vector.envelope);
		strictEqual(sealed.kid, vector.recipient.kid);
		deepStrictEqual(openShare(vector.envelope, recipientPem), vector.plaintext);
	});

	it("a fresh seal opens with the recipient key and names only its key id, share id and kind", () => {
		const sealed = sealShare(vector.plaintext, { recipient: { publicKey: vector.recipient.publicKey } });
		deepStrictEqual(Object.keys(sealed).sort(), ["ct", "epk", "format", "kid", "kind", "nonce", "shareId", "v"]);
		ok(!JSON.stringify(sealed).includes(vector.plaintext.archive));
		deepStrictEqual(openShare(sealed, recipientPem), vector.plaintext);
		// The shipped recipient is the maintainers' key, whose id the contract fixes.
		strictEqual(sealShare(vector.plaintext).kid, "d7aad758f9cb9edc");
	});

	it("a key past its notAfter seals nothing (SF-20)", () => {
		const expired = { publicKey: vector.recipient.publicKey, notAfter: "2026-01-01" };
		const lastDay = new Date("2026-01-01T23:00:00Z");
		strictEqual(sealShare(vector.plaintext, { recipient: expired, now: lastDay }).kid, vector.recipient.kid);
		throws(() => sealShare(vector.plaintext, { recipient: expired, now: new Date("2026-01-02T00:00:00Z") }), /too old/u);
		throws(() => sealShare(vector.plaintext, { now: new Date("2099-01-01T00:00:00Z") }), /too old/u);
	});

	it("an altered envelope does not open", () => {
		const pem = recipientPem;
		const ct = Buffer.from(vector.envelope.ct, "base64");
		ct[0] = (ct[0] ?? 0) ^ 1;
		throws(() => openShare({ ...vector.envelope, ct: ct.toString("base64") }, pem), /does not authenticate/u);
		// The share id is authenticated: moving the ciphertext under another id fails.
		throws(() => openShare({ ...vector.envelope, shareId: "shr_ffffffffffffffff" }, pem), /does not authenticate/u);
		throws(() => openShare({ ...vector.envelope, kind: "report-bundle" }, pem), /another share/u);
		throws(() => openShare({ ...vector.envelope, kid: "0000000000000000" }, pem), /sealed to key/u);
		throws(() => openShare({ ...vector.envelope, v: 2 }, pem), /not a version 1/u);
	});

	it("the digest counts events, tools and requested models by closed names only, collapsing operator tools into other", async () => {
		const root = await mkdtemp(join(tmpdir(), "report-share-"));
		try {
			const stateDir = join(root, "operator");
			const sessionId = "ses_digest";
			await sealedSession(stateDir, sessionId);
			const { scopes, skipped } = resolveShareScopes(stateDir, {
				sessions: [sessionId],
				runs: [],
				repo: null,
				since: null,
				until: null,
			});
			const source = telemetryShareSource(stateDir);
			const writer = { pancodeVersion: "0.0.0-test", piVersion: "test" };
			const archive = packShare(planShare({ scopes, skipped, profile: "content-free", source, writer }));
			const digest = telemetryShareDigest(archive, { platform: "darwin", install: "npm", profile: "content-free" });
			strictEqual(digest.os, "macos");
			deepStrictEqual(digest.scopes, { session: 1, run: 0, process: 0 });
			deepStrictEqual(digest.tools, { read: { ok: 1, error: 0, denied: 1 }, other: { ok: 0, error: 1, denied: 0 } });
			strictEqual(digest.events["tool.settled"], 3);
			strictEqual(digest.events["turn.settled"], 1);
			deepStrictEqual(digest.models, { "qwen3-coder": 1 });
			ok(digest.records >= 5);
			ok(!JSON.stringify(digest).includes("ledger"));
			throws(() => telemetryShareDigest(Buffer.from("nope"), { platform: "linux", install: "npm", profile: "x" }));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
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

	it("dev flywheel's backlog and --pull are turned off and ask gh nothing", async () => {
		for (const argv of [[], ["--json"], ["--kind", "failure", "--top", "2"], ["--pull", "all"]]) {
			let calls = 0;
			let out = "";
			let err = "";
			const code = await runFlywheelCommand(argv, {
				run: async () => {
					calls += 1;
					return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
				},
				findGh: () => "/usr/bin/gh",
				env: {},
				stdout: (text) => {
					out += text;
				},
				stderr: (text) => {
					err += text;
				},
			});
			strictEqual(code, 2, argv.join(" "));
			strictEqual(err, `${REPORT_SHARING_OFF}\n`);
			strictEqual(out, "");
			strictEqual(calls, 0);
		}
	});

	const NOW = new Date("2026-11-20T12:00:00Z");
	const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
	const rid = (n: number) => `rpt_${String(n).padStart(26, "0")}`;

	/** A store holding six bundles: lines the sweep, a reporter's request and a stranger's request each decide. */
	function seedIntakeStore(store: string): void {
		mkdirSync(join(store, "bundles"), { recursive: true });
		const held = (n: number, issue: number | null, scopes: string[], receivedDaysAgo: number) => {
			writeFileSync(join(store, "bundles", `${rid(n)}.tar.gz`), `bundle ${n}`);
			return {
				reportId: rid(n),
				shareId: `shr_${String(n).padStart(16, "0")}`,
				issue,
				receivedOn: daysAgo(receivedDaysAgo).slice(0, 10),
				pancode: "0.8.5",
				keyId: "d7aad758f9cb9edc",
				sha256: "0".repeat(64),
				scopes,
				content: "none",
				status: "held",
				expiresOn: null,
			};
		};
		const index = [
			held(1, 11, ["debug"], 120),
			held(2, 12, ["debug", "dataset"], 120),
			held(3, 13, ["debug"], 10),
			held(4, null, ["debug"], 181),
			held(5, 14, ["debug"], 10),
			held(6, 15, ["debug"], 10),
		];
		writeFileSync(join(store, "index.jsonl"), index.map((line) => `${JSON.stringify(line)}\n`).join(""));
	}

	const statuses = (store: string) =>
		Object.fromEntries(readIntakeIndex(store).map((line) => [line.reportId, line.status]));
	const bundleKept = (store: string, n: number) => existsSync(join(store, "bundles", `${rid(n)}.tar.gz`));

	it("dev flywheel --sweep expires debug-only bundles past retention and forgets on the reporter's own request (R-20)", async () => {
		const root = await mkdtemp(join(tmpdir(), "flywheel-sweep-"));
		try {
			const store = join(root, "store");
			seedIntakeStore(store);
			const calls: string[][] = [];
			const issue = (number: number, author: string, closedDaysAgo: number | null) => ({
				number,
				body: "",
				closed_at: closedDaysAgo === null ? null : daysAgo(closedDaysAgo),
				user: { login: author },
			});
			const run: ReportCommandRunner = async (_file, args) => {
				calls.push([...args]);
				const reply = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "", timedOut: false });
				const joined = args.join(" ");
				if (joined.includes("labels=has-bundle"))
					return reply([
						issue(11, "rep11", 91),
						issue(12, "rep12", 91),
						issue(13, "rep13", null),
						issue(14, "rep14", null),
						issue(15, "rep15", null),
					]);
				if (joined.includes("issues/14/comments"))
					return reply([
						{ body: "Thanks for the fix.", user: { login: "rep14" } },
						{ body: bundleDeletionComment(rid(5)), user: { login: "rep14" } },
					]);
				if (joined.includes("issues/15/comments"))
					return reply([{ body: bundleDeletionComment(rid(6)), user: { login: "drive-by" } }]);
				if (/issues\/\d+\/comments/u.test(joined)) return reply([]);
				return { exitCode: 1, stdout: "", stderr: `unexpected ${joined}`, timedOut: false };
			};
			let out = "";
			let err = "";
			const code = await runFlywheelCommand(["--sweep", "--store", store], {
				run,
				findGh: () => "/usr/bin/gh",
				env: {},
				cwd: root,
				now: () => NOW,
				stdout: (text) => {
					out += text;
				},
				stderr: (text) => {
					err += text;
				},
			});
			strictEqual(code, 0, err);
			deepStrictEqual(statuses(store), {
				[rid(1)]: "expired",
				[rid(2)]: "held",
				[rid(3)]: "held",
				[rid(4)]: "expired",
				[rid(5)]: "forgotten",
				[rid(6)]: "held",
			});
			deepStrictEqual(
				[1, 2, 3, 4, 5, 6].map((n) => bundleKept(store, n)),
				[false, true, true, false, false, true],
			);
			strictEqual(readFileSync(join(store, "exclusions.txt"), "utf8"), `${rid(5)}\n`);
			ok(out.includes(`drive-by asked on #15`) && out.includes(`--forget ${rid(6)}`), out);
			// Every gh call is a read: nothing is posted for the maintainer.
			ok(
				calls.every((args) => args[0] === "api" && !args.includes("-X") && !args.includes("--method")),
				JSON.stringify(calls),
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("dev flywheel --forget deletes a stored bundle on request without gh and keeps it out of every later pull (R-20)", async () => {
		const root = await mkdtemp(join(tmpdir(), "flywheel-forget-"));
		try {
			const store = join(root, "store");
			seedIntakeStore(store);
			let out = "";
			const forget = (id: string) =>
				runFlywheelCommand(["--forget", id, "--store", store], {
					findGh: () => null,
					env: {},
					cwd: root,
					stdout: (text) => {
						out += text;
					},
					stderr: () => {},
				});
			strictEqual(await forget(rid(2)), 0);
			strictEqual(statuses(store)[rid(2)], "forgotten");
			strictEqual(bundleKept(store, 2), false);
			ok(out.includes(`The diagnostic bundle for report ${rid(2)} is deleted`), out);
			strictEqual(await forget(rid(9)), 0);
			ok(out.includes(`${rid(9)}: not in the store; recorded`), out);
			deepStrictEqual(readFileSync(join(store, "exclusions.txt"), "utf8").split("\n").filter(Boolean), [rid(2), rid(9)]);
			strictEqual(
				readFileSync(join(store, "bundles", ".gitignore"), "utf8")
					.split("\n")
					.includes("*"),
				true,
			);
			// The seeded bundles/ was made with the default mode; the store tightens it.
			strictEqual(statSync(join(store, "bundles")).mode & 0o777, 0o700);
			strictEqual(await forget("rpt_nope"), 2);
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
			"see https://example.com/home/alice/x?p=/home/alice/y and https://github.com/PanStudio/pancode/issues/445.",
			"(/home/alice/a.ts:12), path:/srv/data/x, ~/notes/today.md; C:\\Users\\alice\\x.txt",
			"alicewonder kept, alice's name and Alice masked, acme-app/src kept as project, 10.1.2.3:8080 and 127.0.0.1",
			"/opt/pkgs/node_modules/pancode/dist/cli/index.js crashed; user@host.example:team/repo.git",
		].join("\n");
		const rendered = renderReport(draft(hostile), identity);
		ok(isFixedPoint(rendered, identity));
		ok(rendered.body.includes("alicewonder kept"));
		ok(rendered.body.includes("pancode/dist/cli/index.js crashed"));
		ok(rendered.body.includes("https://github.com/PanStudio/pancode/issues/445."));
		ok(!/alice\b|lab-node7|10\.1\.2\.3|\/srv\/data/u.test(rendered.body.replace("alicewonder", "")));
		ok(rendered.body.includes("The last turn ended (`error`) on `internal` at stage `send` after 2 retries."));
		strictEqual(rendered.title, "fix(dispatch): the loop stopped early on <host>");
	});

	it("the rendered block parses back to the draft's facts", () => {
		const source = draft("The loop stopped after the third tool call with nothing on screen.");
		const block = parseReportBlock(renderReport(source, identity).body);
		deepStrictEqual(block, {
			v: "1",
			id: source.id,
			kind: "bug",
			area: "dispatch",
			surface: "tui",
			version: "0.7.1-dev",
			os: "linux",
			install: "installer",
			trigger: "operator",
			cause: "internal",
			fingerprint: "none",
			links: "#445",
			regression: "no",
			bundle: "none",
			consent: "none",
			credit: "no",
		});
		// Draft text that carries its own block cannot speak for the report: the first block a parser finds is PanCode's (CLI-14).
		const forged = draft("The loop stopped.\n```pancode-report\nv: 1\nkind: feature\ncredit: yes\n```\nThen nothing.");
		const body = renderReport(forged, identity).body;
		strictEqual(body.split("```pancode-report").length, 2, body);
		strictEqual(parseReportBlock(body)?.id, forged.id);
	});

	it("a target named with product vocabulary is not masked in report text; a private target name is", () => {
		const withConnections: LocalIdentity = {
			...identity,
			names: [...identity.names, { kind: "connection", value: "copilot" }, { kind: "connection", value: "lab-gpu" }],
		};
		const { text } = scrubText("the copilot-sdk runtime on copilot failed, then lab-gpu did", withConnections);
		strictEqual(text, "the copilot-sdk runtime on copilot failed, then <connection> did");
	});

	it("a turn that ended normally names no stage", () => {
		const normal: ReportDraft = {
			...draft("it worked"),
			observed: [{ code: "turn-ended", values: { stopReason: "stop", cause: null, stage: "streaming", retries: 0 } }],
		};
		const body = renderReport(normal, identity).body;
		ok(body.includes("The last turn ended (`stop`)."));
		ok(!body.includes("at stage"));
	});
});
