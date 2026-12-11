// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { processAlive } from "../../src/core/process-identity.js";
import { killRemoteWorkerGroup } from "../../src/domains/dispatch/transport.js";
import { approvedIdentityForSpec, verifyWorkerAttestation } from "../../src/domains/dispatch/worker-protocol.js";
import type { SafetyDecision } from "../../src/domains/safety/contract.js";
import { workerPermissionCacheKey } from "../../src/engine/worker-escalation.js";
import { emitEvent, onStdoutFailure } from "../../src/lib/worker-wire/ndjson.js";
import {
	CONTROL_FRAME_PREFIX,
	WORKER_PROTOCOL_VERSION,
	WORKER_STDOUT_INCOMPLETE_MARKER,
} from "../../src/lib/worker-wire/protocol.js";
import { guardControlLane } from "../../src/worker/control-lane-guard.js";
import { openWorkerDetachSpool } from "../../src/worker/detach-spool.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("worker boundary", () => {
	it("reuses permission answers only for the exact call and unchanged permission conditions", () => {
		const call = { tool: "bash", args: { command: "custom-check", cwd: "/repo" } };
		const decision: SafetyDecision = {
			kind: "ask",
			classification: { actionClass: "execute", reasons: [] },
			rejection: { short: "approval required", detail: "", hints: [] },
		};
		const key = workerPermissionCacheKey(call, decision, "autonomy:default");
		for (const answer of ["approve", "deny"] as const) {
			const remembered = new Map([[key, answer]]);
			strictEqual(
				remembered.get(
					workerPermissionCacheKey(
						{ tool: "bash", args: { cwd: "/repo", command: "custom-check" } },
						decision,
						"autonomy:default",
					),
				),
				answer,
			);
			for (const changed of [
				workerPermissionCacheKey(call, decision, "net:project-verifier-confirm"),
				workerPermissionCacheKey(call, decision, "autonomy:yolo"),
				workerPermissionCacheKey(
					call,
					{ ...decision, classification: { actionClass: "system_modify", reasons: [] } },
					"autonomy:default",
				),
				workerPermissionCacheKey({ ...call, args: { ...call.args, command: "other-check" } }, decision, "autonomy:default"),
				workerPermissionCacheKey({ ...call, args: { ...call.args, cwd: "/other" } }, decision, "autonomy:default"),
			])
				strictEqual(remembered.has(changed), false);
		}
	});

	it("binds transport admission to the entire approved worker identity", () => {
		const workerSpec = {
			specVersion: 5,
			settingsFingerprint: "settings-digest",
			runtimeId: "openai",
			wireModelId: "gpt-5",
			connection: { id: "frontier", url: "https://api.example/v1/" },
			envelope: { tools: { direct: ["read", "verify"], gateway: [] } },
		};
		const approved = approvedIdentityForSpec(workerSpec);
		const attestation = { protocolVersion: WORKER_PROTOCOL_VERSION, ...approved };
		deepStrictEqual(verifyWorkerAttestation(attestation as never, approved), { ok: true });
		const drift = verifyWorkerAttestation({ ...attestation, toolSignature: "changed" } as never, approved);
		strictEqual(drift.ok, false);
		// FL-21: same tool names under different schemas (another build on a fleet host) is drift too.
		match(approved.toolSchemaSignature ?? "", /^[0-9a-f]{64}$/u);
		const schemaDrift = verifyWorkerAttestation(
			{ ...attestation, toolSchemaSignature: "0".repeat(64) } as never,
			approved,
		);
		strictEqual(schemaDrift.ok, false);
		// A peer from before the schema field announces names only and is still admitted on the name check.
		const { toolSchemaSignature: _omitted, ...namesOnly } = attestation;
		deepStrictEqual(verifyWorkerAttestation(namesOnly as never, approved), { ok: true });
	});
});

describe("worker lanes", () => {
	it("indents worker stderr that would read as a control frame, including a marker split across writes", () => {
		const original = process.stderr.write;
		const written: string[] = [];
		process.stderr.write = ((chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			guardControlLane();
			process.stderr.write(`${CONTROL_FRAME_PREFIX}{"kind":"heartbeat"}\n`);
			process.stderr.write("ordinary diagnostic\n");
			process.stderr.write(CONTROL_FRAME_PREFIX.slice(0, 3));
		} finally {
			process.stderr.write = original;
		}
		deepStrictEqual(written, [
			` ${CONTROL_FRAME_PREFIX}{"kind":"heartbeat"}\n`,
			"ordinary diagnostic\n",
			` ${CONTROL_FRAME_PREFIX.slice(0, 3)}`,
		]);
	});

	it("stops the run and writes no further stdout frame after the first frame it could not write", () => {
		const stdoutWrite = process.stdout.write;
		const stderrWrite = process.stderr.write;
		const stdout: string[] = [];
		const stderr: string[] = [];
		const stops: string[] = [];
		process.stdout.write = ((chunk: string | Uint8Array) => {
			stdout.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			onStdoutFailure((reason) => stops.push(reason));
			emitEvent({ type: "first" });
			emitEvent({ type: "unserializable", value: 1n });
			emitEvent({ type: "after" });
		} finally {
			process.stdout.write = stdoutWrite;
			process.stderr.write = stderrWrite;
		}
		deepStrictEqual(stdout, ['{"type":"first"}\n']);
		strictEqual(stops.length, 1);
		match(stops[0] ?? "", /could not be serialized/u);
		ok(
			stderr.some((text) => text.startsWith(WORKER_STDOUT_INCOMPLETE_MARKER)),
			JSON.stringify(stderr),
		);
	});

	it("refuses a detach run id that is not a plain id before it creates any spool path", async () => {
		const env = await isolatePancodeEnv("pancode-spool-id-");
		try {
			const stateDir = join(env.dir, "remote-state");
			const token = "abcdef0123456789abcdef0123456789";
			for (const runId of ["../../escape", "run/../../escape", "abc", "r".repeat(65)]) {
				throws(() => openWorkerDetachSpool({ runId, token, pid: process.pid, stateDir }), /invalid detach runId/u);
			}
			strictEqual(existsSync(join(stateDir, "runs")), false);
		} finally {
			env.restore();
		}
	});
});

describe("worker channel facts", () => {
	const DETACH_SPOOL_MOD = fileURLToPath(new URL("../../src/worker/detach-spool.ts", import.meta.url));
	const TSX_LOADER_PATH = fileURLToPath(import.meta.resolve("tsx"));

	const writeDetachRunner = (
		dir: string,
		name: string,
		fn: "runWorkerAttach" | "runWorkerReap",
		stateDir: string,
	): string => {
		const script = join(dir, `${name}.mts`);
		writeFileSync(
			script,
			`import { ${fn} } from ${JSON.stringify(DETACH_SPOOL_MOD)}; process.exit(await ${fn}(${JSON.stringify(stateDir)}));\n`,
		);
		return script;
	};

	it("rejects pgid <= 1, guards reap by meta.json freshness (no PID-reuse kill), and expires unattached spools (219b)", {
		timeout: 15_000,
		skip: process.platform === "win32",
	}, async () => {
		const env = await isolatePancodeEnv("pancode-reap-guard-");
		const otherWorker = spawn(
			process.execPath,
			["-e", 'process.title="pancode-worker:other"; setInterval(() => {}, 1000);'],
			{ detached: true, stdio: "ignore" },
		);
		try {
			// pgid <= 1 or non-integer must be refused before invoking ssh (never kill -TERM -1).
			for (const badPgid of [1, 0, -5, 1.5]) {
				const err = await killRemoteWorkerGroup({ id: "ws", host: "ws.invalid" }, 5000, badPgid, "/nonexistent/ssh");
				match(err ?? "", /invalid remote pid or process group/i);
			}

			const remoteState = join(env.dir, "remote-state");
			const runId = "reap-stale-pid-reuse";
			const token = "abcdef0123456789abcdef0123456789";
			ok(otherWorker.pid !== undefined && otherWorker.pid > 1);
			await sleep(100);
			const reusedSpool = openWorkerDetachSpool({ runId, token, pid: otherWorker.pid, stateDir: remoteState });
			// Backdate meta.json > 5 s to simulate an OOM/SIGKILLed worker whose PID was reused by another pancode-worker.
			const staleAt = new Date(Date.now() - 10_000);
			utimesSync(join(reusedSpool.dir, "meta.json"), staleAt, staleAt);

			const reapScript = writeDetachRunner(env.dir, "reap-runner", "runWorkerReap", remoteState);
			const reapPayload = { type: "reap", runId, pid: otherWorker.pid, processGroupId: otherWorker.pid };
			const runReap = (): Promise<number | null> =>
				new Promise((resolve) => {
					const child = spawn(process.execPath, ["--import", TSX_LOADER_PATH, reapScript], {
						stdio: ["pipe", "pipe", "pipe"],
					});
					child.stdin.end(`${JSON.stringify(reapPayload)}\n`);
					child.once("close", resolve);
				});

			// 1. Stale meta.json + live pancode-worker PID -> incomplete (exit 1), other worker NOT signalled!
			strictEqual(await runReap(), 1);
			strictEqual(
				processAlive(otherWorker.pid),
				true,
				"reap must never kill another run's worker when meta.json is stale",
			);

			// 2. Fresh meta.json + live attach (fresh inbox.ndjson mtime) -> refused (exit 1), worker NOT signalled.
			reusedSpool.touchHeartbeat();
			const nowAt = new Date();
			utimesSync(join(reusedSpool.dir, "inbox.ndjson"), nowAt, nowAt);
			strictEqual(await runReap(), 1);
			strictEqual(existsSync(reusedSpool.dir), true);

			// 3. Fresh meta.json + no live attach (stale inbox.ndjson mtime) -> reaped (exit 0) and spool removed.
			utimesSync(join(reusedSpool.dir, "inbox.ndjson"), 0, 0);
			strictEqual(await runReap(), 0);
			strictEqual(processAlive(otherWorker.pid), false, "live worker with fresh meta.json must be reaped");
			strictEqual(existsSync(reusedSpool.dir), false);

			// 4. Unattached exited spool expires and removes itself after waitForAttachOrExpire.
			const expiredSpool = openWorkerDetachSpool({ runId: "expire-1", token, pid: process.pid, stateDir: remoteState });
			expiredSpool.finish(0, true);
			ok(existsSync(expiredSpool.dir));
			await expiredSpool.waitForAttachOrExpire(60);
			strictEqual(existsSync(expiredSpool.dir), false, "unattached exited spool must expire and remove itself");
		} finally {
			try {
				if (otherWorker.pid) process.kill(-otherWorker.pid, "SIGKILL");
			} catch {}
			env.restore();
		}
	});
});
