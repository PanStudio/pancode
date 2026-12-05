// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	deepStrictEqual,
	doesNotMatch,
	match,
	notStrictEqual,
	ok,
	rejects,
	strictEqual,
	throws,
} from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it, test } from "node:test";
import type { StoreRecord } from "@pancode/store";
import {
	appendRecord,
	currentState,
	driftOf,
	readBlobHistory,
	storeLockId,
	storeProjectKey,
	storeProjectKeyForId,
	summarizeRecords,
} from "@pancode/store";
import type { StoreBackend } from "@pancode/store/backend";
import { StoreRefusal } from "@pancode/store/backend";
import { runStoreBackendConformance } from "@pancode/store/testing";
import {
	storePut as cliPut,
	storeAdopt,
	storeCommandResult,
	storePut,
	storeRemoveTag,
	storeTags,
	storeVerify,
	storeWhere,
} from "../../src/cli/store.js";
import { settingsPath, validateSettingsFile } from "../../src/core/config.js";
import { sha256Hex } from "../../src/core/hash.js";
import { runRecordsDir } from "../../src/core/run-records.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import {
	decodeTagSegment,
	encodeTagSegment,
	isRecordsTag,
	provideStoreSettings,
	recordsTag,
	STORE_REPLACES_ARG,
	storeBlobPath,
	storeGrantBoundaries,
	storeProjectDir,
	storeProjectKeyFor,
	storeProjectRoot,
	storeReadRoots,
	storeRoot,
	storeRootSpecs,
	storeTagDir,
	storeWriteSet,
	storeWriteTarget,
	validateBlobName,
	validateTagName,
} from "../../src/core/store-paths.js";
import type { SharedStoreGrant } from "../../src/core/store-shared-grant.js";
import { prepareSharedStoreGrant, verifySharedStoreGrant } from "../../src/core/store-shared-grant.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { pancodeCachePath } from "../../src/core/xdg.js";
import { stopSisterRepositoryRefreshes } from "../../src/domains/context/sister-repository.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { isDispatchIntent, normalizeDispatchIntent } from "../../src/domains/dispatch/intent.js";
import { resolveDispatchPathScope } from "../../src/domains/dispatch/path-scope.js";
import type { RunHostIdentity } from "../../src/domains/dispatch/types.js";
import {
	confineGrantOnlyWriters,
	overlappingWriteRootsWarning,
	writeRootsOverlap,
} from "../../src/domains/dispatch/writer-set.js";
import { classify } from "../../src/domains/safety/action-classifier.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { isSubset, WORKSPACE_SCOPE } from "../../src/domains/safety/scope.js";
import { openStoreBackend } from "../../src/domains/store/index.js";
import { buildPutRecord, findProducingRun } from "../../src/domains/store/provenance.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { parseWorkerSpec } from "../../src/lib/worker-wire/spec-contract.js";
import { dispatchRequestsFromArgs } from "../../src/tools/dispatch-arguments.js";
import { createGatewayTool } from "../../src/tools/gateway/index.js";
import { createRegistry } from "../../src/tools/registry.js";
import { createStoreTool, storeAdmissionFacts } from "../../src/tools/store/store-tool.js";
import { prepareStoreAdmissionArguments, prepareStoreArguments } from "../../src/tools/store/surface.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { headlessScratch, runCli } from "../harness/headless-run.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

async function withTempStore(prefix: string, run: (root: string, dir: string) => Promise<void>): Promise<void> {
	const env = await isolatePancodeEnv(`pancode-store-${prefix}-`);
	try {
		const root = join(env.dir, "workspace");
		mkdirSync(root, { recursive: true });
		await run(root, env.dir);
	} finally {
		env.restore();
	}
}

function seedSummary(root: string): void {
	mkdirSync(join(root, "out"), { recursive: true });
	writeFileSync(join(root, "out", "summary.csv"), "a,b\n1,2\n");
}

describe("paths", () => {
	test("store names follow the tag and blob rules and every refusal names its rule", () => {
		for (const ok of ["sim/run7", "out/summary.parquet"]) {
			strictEqual(validateTagName(ok), null, ok);
			strictEqual(validateBlobName(ok), null, ok);
		}
		const tagCases: Array<[string, RegExp]> = [
			["/abs", /start with "\/"/u],
			["a//b", /empty segment/u],
			["a/../b", /"\.\." segment/u],
			[".records/x", /must not start with "\."/u],
			["x#1", /may contain only/u],
			["t".repeat(201), /at most 200 bytes/u],
		];
		for (const [tag, rule] of tagCases) strictEqual(rule.test(validateTagName(tag) ?? ""), true, tag);
		const blobCases: Array<[string, RegExp]> = [
			["/abs", /start with "\/"/u],
			["a//b", /empty segment/u],
			["a/../b", /"\.\." segment/u],
			["x#1", /other than '#'/u],
			["b".repeat(481), /at most 480 bytes/u],
		];
		for (const [blob, rule] of blobCases) strictEqual(rule.test(validateBlobName(blob) ?? ""), true, blob);
		strictEqual(isRecordsTag(recordsTag("sim")), true);
		notStrictEqual(validateTagName(recordsTag("sim")), null);
		strictEqual(validateTagName(recordsTag("sim"), { allowRecords: true }), null);
		notStrictEqual(validateTagName(recordsTag("../x"), { allowRecords: true }), null);
		strictEqual(encodeTagSegment("sim/run7").includes("/"), false);
		strictEqual(decodeTagSegment(encodeTagSegment("sim/run7")), "sim/run7");
	});

	test("a linked worktree and its main checkout share one store project key", () => {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-store-paths-"));
		const main = join(scratch, "repo");
		const linkedGitDir = join(main, ".git", "worktrees", "lane");
		mkdirSync(linkedGitDir, { recursive: true });
		writeFileSync(join(linkedGitDir, "commondir"), "../..\n");
		const worktree = join(scratch, "lane");
		mkdirSync(join(worktree, "src"), { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${linkedGitDir}\n`);

		strictEqual(storeProjectKeyFor(storeProjectRoot(join(worktree, "src"))), storeProjectKeyFor(storeProjectRoot(main)));
		strictEqual(storeProjectDir(worktree), storeProjectDir(main));
	});

	test("storeWriteSet names the records, project.json and locks a write touches besides its target", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-store-set-"));
		const tag = "sim/run7";
		const project = storeProjectDir(cwd);
		const set = storeWriteSet(cwd, { op: "put", tag, blob: "a.h5", path: "x.h5" });
		strictEqual(set[0], storeBlobPath(cwd, tag, "a.h5"));
		for (const expected of [storeTagDir(cwd, recordsTag(tag)), join(project, "project.json"), join(project, "locks")])
			strictEqual(set.includes(expected), true, expected);
		strictEqual(storeWriteSet(cwd, { op: "get", tag, blob: "a.h5" }).length, 0);
	});

	test("storeWriteTarget predicts each write op's path and is null for reads and malformed calls", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-store-target-"));
		const tag = "sim/run7";
		strictEqual(storeWriteTarget(cwd, { op: "create", tag }), storeTagDir(cwd, tag));
		strictEqual(
			storeWriteTarget(cwd, { op: "put", tag, blob: "out/a.h5", path: "data/x.h5" }),
			storeBlobPath(cwd, tag, "out/a.h5"),
		);
		strictEqual(storeWriteTarget(cwd, { op: "put", tag, path: "data/x.h5" }), storeBlobPath(cwd, tag, "x.h5"));
		strictEqual(storeWriteTarget(cwd, { op: "put", tag, blob: "", path: "data/x.h5" }), storeBlobPath(cwd, tag, "x.h5"));
		strictEqual(storeWriteTarget(cwd, { op: "note", tag }), storeTagDir(cwd, recordsTag(tag)));
		strictEqual(storeWriteTarget(cwd, { op: "remove", tag, blob: "x.h5" }), storeBlobPath(cwd, tag, "x.h5"));
		for (const op of ["tags", "list", "stat", "get", "frobnicate"])
			strictEqual(storeWriteTarget(cwd, { op, tag, blob: "x.h5" }), null, op);
		strictEqual(storeWriteTarget(cwd, { op: "create", tag: "/abs" }), null);
		strictEqual(storeWriteTarget(cwd, { op: "remove", tag }), null);
		const [readRoot] = storeReadRoots(cwd);
		strictEqual(storeTagDir(cwd, tag).startsWith(`${readRoot}/`), true);
		strictEqual(readRoot?.startsWith(`${storeRoot()}/`), true);
	});

	test("the path predicted for a put that creates its tag on a placed root is the path the put writes", async () => {
		const env = await isolatePancodeEnv("pancode-store-predict-");
		const previous = process.cwd();
		const cwd = join(env.dir, "workspace");
		const scratch = join(env.dir, "scratch-root");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(scratch, { recursive: true });
		writeFileSync(join(cwd, "x.h5"), "bytes\n");
		const primary = { name: "default", path: storeRoot(), durable: true, purge: null };
		provideStoreSettings(() => ({
			roots: [primary, { name: "scratch", path: scratch, durable: true, purge: null }],
			placement: { byTag: {}, byClass: { input: "scratch" } },
		}));
		try {
			process.chdir(cwd);
			strictEqual(storeRootSpecs().length, 2);
			const predicted = storeWriteTarget(cwd, { op: "put", tag: "fresh", path: "x.h5" });
			ok(predicted?.startsWith(`${scratch}/`), String(predicted));
			strictEqual(existsSync(predicted ?? ""), false);
			const result = await storePut(cwd, "fresh", "x.h5");
			strictEqual(result.createdTag, true);
			ok(existsSync(predicted ?? ""));
			strictEqual(existsSync(join(storeProjectDir(cwd), "tags", "fresh")), false);
			strictEqual(storeBlobPath(cwd, "fresh", "x.h5"), predicted);
		} finally {
			process.chdir(previous);
			provideStoreSettings(null);
			env.restore();
		}
	});

	test("a tracked store.projectId gives checkouts at different paths one key, and without it the key is the path key", async () => {
		const env = await isolatePancodeEnv("pancode-store-project-id-");
		try {
			// Constructed: two checkouts of one repository at different paths, as two hosts would hold it.
			const checkout = (relative: string, settings: string | null): string => {
				const root = join(env.dir, relative);
				mkdirSync(join(root, ".git"), { recursive: true });
				if (settings !== null) {
					mkdirSync(join(root, ".pancode"), { recursive: true });
					writeFileSync(join(root, ".pancode", "settings.yaml"), settings);
					const snapshot = captureProjectSurface(root, "settings");
					if (!snapshot.contentHash) throw new Error("missing project settings hash");
					recordProjectSurfaceTrust(root, "settings", snapshot.contentHash);
				}
				return root;
			};
			const first = checkout("host-a/repo", "store:\n  projectId: shared-proof\n");
			const second = checkout("host-b/elsewhere/repo", "store:\n  projectId: shared-proof\n");
			const plain = checkout("host-a/plain", null);
			strictEqual(storeProjectKeyFor(first), storeProjectKeyForId("shared-proof"));
			strictEqual(storeProjectKeyFor(second), storeProjectKeyFor(first));
			strictEqual(storeProjectDir(second), storeProjectDir(first));
			strictEqual(storeProjectKeyFor(plain), storeProjectKey(plain));
			notStrictEqual(storeProjectKeyFor(plain), storeProjectKeyFor(first));
		} finally {
			env.restore();
		}
	});

	test("validateSettings rejects credentials/fragments in store.s3.endpoint and path characters in store.s3.bucket", () => {
		const check = (s3: Record<string, unknown>) => validateSettings({ store: { backend: "s3", s3 } }).issues;
		ok(
			check({ endpoint: "http://user:pass@127.0.0.1:9000", bucket: "ok", accessKeyId: "k" }).some(
				(issue) => issue.path === "store.s3.endpoint",
			),
		);
		ok(
			check({ endpoint: "https://s3.example.com#frag", bucket: "ok", accessKeyId: "k" }).some(
				(issue) => issue.path === "store.s3.endpoint",
			),
		);
		for (const bad of ["bad/bucket", "..", "has space", "a?b"]) {
			ok(
				check({ endpoint: "https://s3.example.com", bucket: bad, accessKeyId: "k" }).some(
					(issue) => issue.path === "store.s3.bucket",
				),
				bad,
			);
		}
	});
});

describe("records", () => {
	function withBackend(fn: (backend: StoreBackend, root: string) => Promise<void>) {
		return withTempStore("records", async (root) => fn(await openStoreBackend(root), root));
	}

	const by = { actor: "main" as const };

	describe("store records", () => {
		it("gives twenty concurrent appends for one blob seq 1 to 20 with no gap or duplicate", () =>
			withBackend(async (backend) => {
				const written = await Promise.all(
					Array.from({ length: 20 }, () =>
						appendRecord(backend, { kind: "note", tag: "sim", blob: "a.dat", producedBy: by }),
					),
				);
				deepStrictEqual(
					written.map((record) => record.seq).sort((a, b) => a - b),
					Array.from({ length: 20 }, (_, index) => index + 1),
				);
				deepStrictEqual((await summarizeRecords(backend, "sim", ["a.dat", "b.dat"])).get("a.dat"), {
					recorded: true,
					lastSeq: 20,
				});
			}));

		it("folds history into the current put, its notes and removal", () =>
			withBackend(async (backend) => {
				const identity = { bytes: 1, modifiedMs: 1, sha256: null };
				await appendRecord(backend, { kind: "put", tag: "sim", blob: "x", identity, producedBy: by });
				await appendRecord(backend, { kind: "note", tag: "sim", blob: "x", note: "first", producedBy: by });
				const second = await appendRecord(backend, { kind: "put", tag: "sim", blob: "x", identity, producedBy: by });
				const state = currentState((await readBlobHistory(backend, "sim", "x")).records);
				strictEqual(state.put?.seq, second.seq);
				deepStrictEqual(state.notes, []);
				await appendRecord(backend, { kind: "remove", tag: "sim", blob: "x", identity, producedBy: by });
				const removed = currentState((await readBlobHistory(backend, "sim", "x")).records);
				ok(removed.removed);
				strictEqual(removed.put, null);
			}));

		it("copies the producing run into the put record and matches no run after an edit", () =>
			withBackend(async (backend, root) => {
				writeFileSync(join(root, "in.csv"), "1,2\n");
				writeFileSync(join(root, "out.csv"), "3\n");
				const out = statSync(join(root, "out.csv"));
				const runId = "20261109T220000Z-abcdef";
				const runDir = join(runRecordsDir(root), runId);
				mkdirSync(runDir, { recursive: true });
				const manifest = JSON.stringify({
					version: 1,
					runId,
					tool: "run_script",
					finishedAt: "2026-11-09T22:00:01.000Z",
					script: { path: "sum.py", sha256: sha256Hex("script") },
					argv: ["/usr/bin/python3", "sum.py", "--token", "s3cr3t-value"],
					outcome: "succeeded",
					inputs: [{ path: "in.csv", exists: true, bytes: 4, sha256: sha256Hex("1,2\n") }],
					outputs: [
						{ path: "out.csv", exists: true, status: "created", bytes: 2, mtimeMs: out.mtimeMs, sha256: sha256Hex("3\n") },
					],
				});
				writeFileSync(join(runDir, "run.json"), manifest);
				const body = await buildPutRecord({
					backend,
					cwd: root,
					tag: "sim",
					blob: "out.csv",
					sourceAbs: join(root, "out.csv"),
					stat: { bytes: 2, modifiedMs: 5, version: null },
					hash: { sha256: sha256Hex("3\n") },
					receipt: { backend: "local", key: "/store/out.csv", version: null },
					actor: "main",
				});
				await appendRecord(backend, body);
				rmSync(runDir, { recursive: true });
				const { put } = currentState((await readBlobHistory(backend, "sim", "out.csv")).records);
				strictEqual(put?.generatedBy?.script.path, "sum.py");
				strictEqual(put?.generatedBy?.matchedBy, "sha256");
				ok(!put?.generatedBy?.argv.join(" ").includes("s3cr3t-value"));
				deepStrictEqual(put?.used, [{ path: "in.csv", bytes: 4, sha256: sha256Hex("1,2\n") }]);

				mkdirSync(runDir, { recursive: true });
				writeFileSync(join(runDir, "run.json"), manifest);
				strictEqual(findProducingRun(root, "out.csv", { bytes: 2, mtimeMs: out.mtimeMs, sha256: sha256Hex("4\n") }), null);
			}));

		it("names a local input read through the copy get handed out by tag and blob", () =>
			withBackend(async (backend, root) => {
				await backend.getOrCreateTag("inputs");
				writeFileSync(join(root, "source.h5"), "h5");
				await backend.putBlobFromFile("inputs", "sim.h5", join(root, "source.h5"));
				const got = await backend.getBlobAsPath("inputs", "sim.h5");
				deepStrictEqual(await backend.blobRefOfPath(realpathSync(got.path)), { tag: "inputs", blob: "sim.h5" });
				mkdirSync(join(root, "data"));
				symlinkSync(got.path, join(root, "data", "sim.h5"));
				writeFileSync(join(root, "out.json"), "{}");
				const out = statSync(join(root, "out.json"));
				const runId = "20261110T220000Z-abcdef";
				mkdirSync(join(runRecordsDir(root), runId), { recursive: true });
				writeFileSync(
					join(runRecordsDir(root), runId, "run.json"),
					JSON.stringify({
						version: 1,
						runId,
						tool: "run_script",
						finishedAt: "2026-11-10T22:00:01.000Z",
						script: { path: "sum.py", sha256: null },
						argv: ["python3", "sum.py"],
						outcome: "succeeded",
						inputs: [{ path: "data/sim.h5", exists: true, bytes: 2, sha256: null }],
						outputs: [{ path: "out.json", exists: true, status: "created", bytes: 2, mtimeMs: out.mtimeMs }],
					}),
				);
				const body = await buildPutRecord({
					backend,
					cwd: root,
					tag: "results",
					blob: "out.json",
					sourceAbs: join(root, "out.json"),
					stat: { bytes: 2, modifiedMs: 5, version: null },
					hash: { sha256: null },
					receipt: { backend: "local", key: "out.json", version: null },
					actor: "main",
				});
				deepStrictEqual(body.used, [{ tag: "inputs", blob: "sim.h5", bytes: 2, sha256: null }]);

				// A copy whose blob is gone, or a file in the cache that was never a blob, names nothing.
				await backend.delBlob("inputs", "sim.h5");
				strictEqual(await backend.blobRefOfPath(realpathSync(got.path)), null);
				const stray = join(dirname(got.path), "stray.h5");
				writeFileSync(stray, "x");
				strictEqual(await backend.blobRefOfPath(realpathSync(stray)), null);
			}));

		it("lists a blob the script read both as a store input and through its get copy once", () =>
			withBackend(async (backend, root) => {
				const sha = createHash("sha256").update("h5").digest("hex");
				await backend.getOrCreateTag("inputs");
				writeFileSync(join(root, "source.h5"), "h5");
				await backend.putBlobFromFile("inputs", "sim.h5", join(root, "source.h5"));
				const got = await backend.getBlobAsPath("inputs", "sim.h5");
				mkdirSync(join(root, "data"));
				symlinkSync(got.path, join(root, "data", "sim.h5"));
				writeFileSync(join(root, "out.json"), "{}");
				const out = statSync(join(root, "out.json"));
				const runId = "20261110T230000Z-abcdef";
				mkdirSync(join(runRecordsDir(root), runId), { recursive: true });
				writeFileSync(
					join(runRecordsDir(root), runId, "run.json"),
					JSON.stringify({
						version: 1,
						runId,
						tool: "run_script",
						finishedAt: "2026-11-10T23:00:01.000Z",
						script: { path: "sum.py", sha256: null },
						argv: ["python3", "sum.py"],
						outcome: "succeeded",
						inputs: [
							{ path: "inputs:sim.h5", exists: true, bytes: 2, sha256: sha, store: { tag: "inputs", blob: "sim.h5" } },
							{ path: "data/sim.h5", exists: true, bytes: 2, sha256: sha },
							{ path: "notes.txt", exists: true, bytes: 1, sha256: null },
							{ path: "notes.txt", exists: true, bytes: 1, sha256: null },
						],
						outputs: [{ path: "out.json", exists: true, status: "created", bytes: 2, mtimeMs: out.mtimeMs }],
					}),
				);
				const body = await buildPutRecord({
					backend,
					cwd: root,
					tag: "results",
					blob: "out.json",
					sourceAbs: join(root, "out.json"),
					stat: { bytes: 2, modifiedMs: 5, version: null },
					hash: { sha256: null },
					receipt: { backend: "local", key: "out.json", version: null },
					actor: "main",
				});
				deepStrictEqual(body.used, [
					{ tag: "inputs", blob: "sim.h5", bytes: 2, sha256: sha },
					{ path: "notes.txt", bytes: 1, sha256: null },
				]);
			}));

		it("reads only the newest records when a limit is given", () =>
			withBackend(async (backend) => {
				for (let n = 0; n < 5; n++) {
					await appendRecord(backend, { kind: "note", tag: "sim", blob: "h", note: `n${n}`, producedBy: by });
				}
				const reads: string[] = [];
				const counting: StoreBackend = {
					...backend,
					getRecord: (tag, name) => {
						reads.push(name);
						return backend.getRecord(tag, name);
					},
				};
				const { records } = await readBlobHistory(counting, "sim", "h", { limit: 2 });
				deepStrictEqual(
					records.map((record) => record.seq),
					[4, 5],
				);
				strictEqual(reads.length, 2);
				deepStrictEqual(
					(await readBlobHistory(backend, "sim", "h")).records.map((record) => record.seq),
					[1, 2, 3, 4, 5],
				);
			}));

		it(
			"lists one blob's records without walking the other blobs' records",
			{ skip: process.platform === "win32" || process.getuid?.() === 0 },
			() =>
				withBackend(async (backend, root) => {
					await appendRecord(backend, { kind: "note", tag: "sim", blob: "run/h", note: "mine", producedBy: by });
					await appendRecord(backend, { kind: "note", tag: "sim", blob: "other/b", note: "theirs", producedBy: by });
					// A walk into another blob's directory now fails, so only a listing that skips it can succeed.
					const other = join(storeTagDir(root, recordsTag("sim")), "blobs", "other");
					chmodSync(other, 0o000);
					try {
						deepStrictEqual(
							(await readBlobHistory(backend, "sim", "run/h")).records.map((record) => record.note),
							["mine"],
						);
					} finally {
						chmodSync(other, 0o700);
					}
				}),
		);

		it("reports each drift value", () => {
			const put = { identity: { bytes: 2, modifiedMs: 5, sha256: null } } as StoreRecord;
			strictEqual(driftOf(put, { bytes: 2, modifiedMs: 5, version: null }), "none");
			strictEqual(driftOf(put, { bytes: 3, modifiedMs: 5, version: null }), "changed");
			strictEqual(driftOf(put, null), "missing");
			strictEqual(driftOf(null, { bytes: 2, modifiedMs: 5, version: null }), "unrecorded");
		});
	});
});

describe("backend conformance", () => {
	function refusedWith(reason: string) {
		return (error: unknown) => error instanceof StoreRefusal && error.reason === reason;
	}

	describe("local", () => {
		let restore: () => void = () => {};
		before(async () => {
			restore = (await isolatePancodeEnv("pancode-store-")).restore;
		});
		after(() => restore());
		runStoreBackendConformance("local", openStoreBackend);
	});

	test("local: no tiers, no blob versions, and get hands back an owner-read-only copy in the cache", async () => {
		const env = await isolatePancodeEnv("pancode-store-facts-");
		try {
			const cwd = join(env.dir, "workspace");
			mkdirSync(cwd, { recursive: true });
			const backend = await openStoreBackend(cwd);
			const facts = await backend.facts();
			strictEqual(facts.tiers, false);
			strictEqual(facts.blobVersions, false);
			const source = join(env.dir, "s");
			writeFileSync(source, "stored");
			await backend.getOrCreateTag("sim/run7");
			strictEqual((await backend.putBlobFromFile("sim/run7", "out/b", source)).version, null);
			const got = await backend.getBlobAsPath("sim/run7", "out/b");
			strictEqual(got.copied, true);
			strictEqual(lstatSync(got.path).mode & 0o777, 0o400);
			strictEqual(
				got.path,
				join(
					pancodeCachePath(),
					"store",
					storeProjectKeyFor(storeProjectRoot(cwd)),
					encodeTagSegment("sim/run7"),
					"out",
					"b",
				),
			);
		} finally {
			env.restore();
		}
	});

	test("local: an aborted put leaves no temp file beside the blob or its copy", async () => {
		const env = await isolatePancodeEnv("pancode-store-abort-");
		try {
			const cwd = join(env.dir, "workspace");
			mkdirSync(cwd, { recursive: true });
			const backend = await openStoreBackend(cwd);
			await backend.getOrCreateTag("t");
			const source = join(env.dir, "source.bin");
			writeFileSync(source, "kept");
			await backend.putBlobFromFile("t", "b", source);
			writeFileSync(source, "x".repeat(1 << 20));
			await rejects(backend.putBlobFromFile("t", "b", source, AbortSignal.abort()), refusedWith("io"));
			const { path } = await backend.getBlobAsPath("t", "b");
			strictEqual(readFileSync(path, "utf8"), "kept");
			deepStrictEqual(readdirSync(join(path, "..")), ["b"]);
			deepStrictEqual(readdirSync(join(storeTagDir(cwd, "t"), "blobs")), ["b"]);
		} finally {
			env.restore();
		}
	});

	test("local: listBlobs skips links in the blobs directory", async () => {
		const env = await isolatePancodeEnv("pancode-store-listlinks-");
		try {
			const cwd = join(env.dir, "workspace");
			mkdirSync(cwd, { recursive: true });
			const backend = await openStoreBackend(cwd);
			await backend.getOrCreateTag("t");
			const source = join(env.dir, "s");
			writeFileSync(source, "s");
			await backend.putBlobFromFile("t", "a.txt", source);
			const outside = join(env.dir, "outside");
			mkdirSync(outside);
			writeFileSync(join(outside, "x.txt"), "x");
			symlinkSync(outside, join(storeTagDir(cwd, "t"), "blobs", "link"));
			writeFileSync(join(env.dir, "y.txt"), "y");
			symlinkSync(join(env.dir, "y.txt"), join(storeTagDir(cwd, "t"), "blobs", "y.txt"));
			deepStrictEqual(await backend.listBlobs("t", { offset: 0, limit: 10 }), { names: ["a.txt"], hasMore: false });
			deepStrictEqual((await backend.listBlobs("t", { pattern: ".*\\.txt", offset: 0, limit: 10 })).names, ["a.txt"]);
		} finally {
			env.restore();
		}
	});

	test("local: links in a blob's parents and tags resolving outside the project are refused", async () => {
		const env = await isolatePancodeEnv("pancode-store-links-");
		try {
			const cwd = join(env.dir, "workspace");
			mkdirSync(cwd, { recursive: true });
			const backend = await openStoreBackend(cwd);
			const scratch = env.dir;
			await backend.getOrCreateTag("t");
			const source = join(scratch, "s");
			writeFileSync(source, "s");
			const outside = join(scratch, "outside");
			mkdirSync(outside);
			symlinkSync(outside, join(storeTagDir(cwd, "t"), "blobs", "dir"));
			await rejects(backend.putBlobFromFile("t", "dir/x", source), refusedWith("is-link"));
			deepStrictEqual(readdirSync(outside), []);
			const tagsDir = join(storeTagDir(cwd, "t"), "..");
			mkdirSync(join(outside, "evil", "blobs"), { recursive: true });
			writeFileSync(join(outside, "evil", "tag.json"), "{}");
			symlinkSync(join(outside, "evil"), join(tagsDir, "evil"));
			await rejects(backend.putBlobFromFile("evil", "x", source), refusedWith("is-link"));
			await rejects(backend.delTag("evil"), refusedWith("is-link"));
		} finally {
			env.restore();
		}
	});

	test("local: a blob named *.tmp is listed; only the backend's own temp siblings are hidden", async () => {
		const env = await isolatePancodeEnv("pancode-store-tmp-");
		try {
			const cwd = join(env.dir, "workspace");
			mkdirSync(cwd, { recursive: true });
			const backend = await openStoreBackend(cwd);
			const source = join(env.dir, "s");
			writeFileSync(source, "s");
			await backend.getOrCreateTag("t");
			await backend.putBlobFromFile("t", "keep.tmp", source);
			writeFileSync(join(storeTagDir(cwd, "t"), ".keep.tmp.123.0123456789ab.tmp"), "in flight");
			deepStrictEqual((await backend.listBlobs("t", { offset: 0, limit: 10 })).names, ["keep.tmp"]);
		} finally {
			env.restore();
		}
	});

	test("local: a blob nested under a blob, or named like a blob directory, is refused cleanly", async () => {
		const env = await isolatePancodeEnv("pancode-store-nest-");
		try {
			const cwd = join(env.dir, "workspace");
			mkdirSync(cwd, { recursive: true });
			const backend = await openStoreBackend(cwd);
			const source = join(env.dir, "s");
			writeFileSync(source, "s");
			await backend.getOrCreateTag("t");
			await backend.putBlobFromFile("t", "a", source);
			await rejects(
				backend.putBlobFromFile("t", "a/b", source),
				(error: unknown) =>
					error instanceof StoreRefusal &&
					error.reason === "exists" &&
					/blob a\b/u.test(error.message) &&
					!/E(EXIST|NOTDIR|ISDIR)/u.test(error.message),
			);
			await backend.putBlobFromFile("t", "c/d", source);
			await rejects(
				backend.putBlobFromFile("t", "c", source),
				(error: unknown) =>
					error instanceof StoreRefusal &&
					error.reason === "exists" &&
					/c\/d/u.test(error.message) &&
					!/E(EXIST|NOTDIR|ISDIR)/u.test(error.message),
			);
			deepStrictEqual((await backend.listBlobs("t", { offset: 0, limit: 10 })).names, ["a", "c/d"]);
			deepStrictEqual(readdirSync(join(storeTagDir(cwd, "t"), "blobs")).sort(), ["a", "c"]);
			deepStrictEqual(readdirSync(join(storeTagDir(cwd, "t"), "blobs", "c")), ["d"]);
		} finally {
			env.restore();
		}
	});

	test("local: every store directory is 0700 and every file 0600 under umask 022", async () => {
		const env = await isolatePancodeEnv("pancode-store-modes-");
		const umask = process.umask(0o022);
		try {
			const cwd = join(env.dir, "workspace");
			mkdirSync(cwd, { recursive: true });
			const backend = await openStoreBackend(cwd);
			const source = join(env.dir, "s");
			writeFileSync(source, "s");
			await backend.getOrCreateTag("t");
			await backend.setTagXattr("t", "class", "output");
			await backend.putBlobFromFile("t", "out/a.bin", source);
			await backend.putRecordIfAbsent("t/.records", "r#00000001", Buffer.from("argv"));
			const modes: string[] = [];
			const walk = (dir: string): void => {
				for (const name of readdirSync(dir)) {
					const entry = join(dir, name);
					const stat = lstatSync(entry);
					modes.push(`${(stat.mode & 0o777).toString(8)} ${name}`);
					if (stat.isDirectory()) walk(entry);
				}
			};
			walk(storeProjectDir(cwd));
			ok(modes.some((line) => line.endsWith(" a.bin")));
			deepStrictEqual(
				modes.filter((line) => !line.startsWith("700 ") && !line.startsWith("600 ")),
				[],
			);
			strictEqual(lstatSync(storeProjectDir(cwd)).mode & 0o777, 0o700);
		} finally {
			process.umask(umask);
			env.restore();
		}
	});
});

describe("put identity", () => {
	const WRITERS = 12;
	const writerBytes = (n: number) => `writer ${n}\n`;

	async function withWorkspace(fn: (root: string, dir: string) => Promise<void>): Promise<void> {
		return withTempStore("put-identity", async (root, dir) => {
			for (let n = 1; n <= WRITERS; n++) writeFileSync(join(root, `w${n}.txt`), writerBytes(n));
			await fn(root, dir);
		});
	}

	/** Every put record names the bytes its own writer sent, and the sequence has no gap. */
	async function assertEachRecordIsItsWriters(backend: StoreBackend, count: number): Promise<void> {
		const { records } = await readBlobHistory(backend, "results", "shared.txt");
		deepStrictEqual(
			records.map((record) => record.seq),
			Array.from({ length: count }, (_, index) => index + 1),
		);
		for (const record of records) {
			strictEqual(record.kind, "put");
			const n = Number(/^writer (\d+)$/u.exec(record.note ?? "")?.[1]);
			ok(n >= 1 && n <= count, `record ${record.seq} has note ${record.note}`);
			deepStrictEqual(
				[record.identity?.bytes, record.identity?.sha256],
				[Buffer.byteLength(writerBytes(n)), sha256Hex(writerBytes(n))],
				`record ${record.seq} (writer ${n}) names another writer's bytes`,
			);
		}
	}

	async function concurrentCliPuts(root: string, openBackend: (cwd: string) => Promise<StoreBackend>) {
		return Promise.all(
			Array.from({ length: WRITERS }, (_, index) =>
				storePut(root, "results", `w${index + 1}.txt`, {
					blob: "shared.txt",
					note: `writer ${index + 1}`,
					openBackend,
				}),
			),
		);
	}

	describe("store put identity under concurrency", () => {
		it("each concurrent local put records the bytes it stored", () =>
			withWorkspace(async (root) => {
				const results = await concurrentCliPuts(root, openStoreBackend);
				for (const [index, result] of results.entries()) {
					strictEqual(result.identity?.sha256, sha256Hex(writerBytes(index + 1)));
					strictEqual(result.bytes, Buffer.byteLength(writerBytes(index + 1)));
				}
				await assertEachRecordIsItsWriters(await openStoreBackend(root), WRITERS);
			}));
	});
});

describe("admission", () => {
	describe("store safety admission", () => {
		let scratch: IsolatedPancodeEnv;
		let cwd: string;
		let previousCwd: string;

		beforeEach(async () => {
			scratch = await isolatePancodeEnv("pancode-store-admission-");
			cwd = join(scratch.dir, "workspace");
			mkdirSync(cwd, { recursive: true });
			previousCwd = process.cwd();
			process.chdir(cwd);
		});

		afterEach(() => {
			process.chdir(previousCwd);
			scratch.restore();
		});

		it("classifies each op by what it does and names the store target, never the source", () => {
			const store = (args: Record<string, unknown>) => classify({ tool: ToolNames.Store, args });
			for (const op of ["tags", "list", "stat", "get", "frobnicate", undefined]) {
				strictEqual(store({ op, tag: "sim", blob: "a.txt" }).actionClass, "read", String(op));
			}
			for (const op of ["create", "put", "note"]) {
				strictEqual(store({ op, tag: "sim", blob: "a.txt", path: "a.txt" }).actionClass, "write", op);
			}
			const put = store({ op: "put", tag: "sim", path: "out/a.txt" });
			deepStrictEqual(put.reasons, [`store-write: ${storeBlobPath(cwd, "sim", "a.txt")}`]);
			deepStrictEqual(store({ op: "remove", tag: "sim", blob: "a.txt" }), {
				actionClass: "destructive",
				reasons: ["store-remove: sim:a.txt"],
			});
			// The tool reads `ref` only without `tag`, so the reason names the blob it removes, not the ref's.
			deepStrictEqual(store({ op: "remove", tag: "sim", blob: "a.txt", ref: "other:b.txt" }).reasons, [
				"store-remove: sim:a.txt",
			]);
			deepStrictEqual(store({ op: "put", tag: "sim", path: "../outside.txt" }).reasons, [
				"store-put-source-outside-workspace",
			]);
		});

		it("admits a put over an existing blob like a remove", () => {
			const existing = storeBlobPath(cwd, "sim", "a.txt");
			mkdirSync(dirname(existing), { recursive: true });
			writeFileSync(existing, "irreplaceable\n");
			deepStrictEqual(classify({ tool: ToolNames.Store, args: { op: "put", tag: "sim", path: "out/a.txt" } }), {
				actionClass: "destructive",
				reasons: ["store-replace: sim:a.txt"],
			});
		});

		it("refuses a store write outside the run's write roots", () => {
			const engine = createSafetyPolicyEngine({ cwd, writeRoots: ["src/"] });
			const put = engine.evaluate({ tool: ToolNames.Store, args: { op: "put", tag: "sim", path: "a.txt" } });
			strictEqual(put.reasonCode, "write-root");
		});

		it("tells a worker without a grant to ask for one, ahead of the write-root rule", async () => {
			writeFileSync(join(cwd, "a.txt"), "result\n");
			const registry = createRegistry({
				safety: createWorkerSafety({ cwd, writeRoots: ["src/"] }),
				autonomy: () => "default",
				principal: "worker",
			});
			registry.register(createStoreTool({ getCwd: () => cwd, writable: false, grant: { tags: ["fleet"] } }));
			const verdict = await registry.invoke({ tool: ToolNames.Store, args: { op: "put", tag: "sim", path: "a.txt" } });
			const text =
				verdict.kind === "ok" ? (verdict.result.kind === "error" ? verdict.result.message : "") : verdict.reason;
			match(text, /no grant for tag 'sim'.*tags: \["sim"\]/u);
		});

		it("refuses a store write whose records or project files fall outside the write roots", () => {
			const engine = createSafetyPolicyEngine({ cwd, writeRoots: [`${dirname(storeBlobPath(cwd, "sim", "a.txt"))}/`] });
			const put = engine.evaluate({ tool: ToolNames.Store, args: { op: "put", tag: "sim", path: "a.txt" } });
			strictEqual(put.reasonCode, "write-root");
		});

		it("admits a granted put and note with the store's bookkeeping, and still refuses an ungranted tag", () => {
			const engine = createSafetyPolicyEngine({ cwd, writeRoots: [`${cwd}/`, ...storeGrantBoundaries(cwd, ["sim"])] });
			const judge = (args: Record<string, unknown>) => engine.evaluate({ tool: ToolNames.Store, args });
			for (const args of [
				{ op: "put", tag: "sim", path: "a.txt" },
				{ op: "put", tag: "sim", path: "a.txt", blob: "nested/b.txt" },
				{ op: "note", tag: "sim", blob: "a.txt", note: "checked" },
			]) {
				const verdict = judge(args);
				notStrictEqual(verdict.reasonCode, "write-root", `${args.op}: ${JSON.stringify(verdict.reasons)}`);
			}
			strictEqual(judge({ op: "put", tag: "other", path: "a.txt" }).reasonCode, "write-root");
			strictEqual(judge({ op: "note", tag: "other", blob: "a.txt", note: "x" }).reasonCode, "write-root");
			// Creating a tag writes the tag directory itself, which a grant of the tag does not cover.
			strictEqual(judge({ op: "create", tag: "sim" }).reasonCode, "write-root");
		});

		it("admits a cd into this project's store directory and not another project's", () => {
			const own = storeProjectDir(cwd);
			const other = storeProjectDir(scratch.dir);
			mkdirSync(own, { recursive: true });
			mkdirSync(other, { recursive: true });
			const cd = (dir: string) => classify({ tool: "bash", args: { command: `cd ${dir} && ls` } }).reasons;
			ok(!cd(own).some((reason) => reason.startsWith("bash-cd-outside-workspace")), cd(own).join("; "));
			ok(
				cd(other).some((reason) => reason.startsWith("bash-cd-outside-workspace")),
				cd(other).join("; "),
			);
		});

		it("gateway describe states the store's authority per op, not the read class for all of them", async () => {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd }), autonomy: () => "default" });
			registry.register(createStoreTool({ getCwd: () => cwd, writable: true }));
			registry.register(createGatewayTool({ registry }));
			const verdict = await registry.invoke({ tool: "gateway", args: { op: "describe", capability: "store" } });
			ok(verdict.kind === "ok" && verdict.result.kind === "ok");
			const authority = (JSON.parse(verdict.result.output) as { authority: string[] }).authority.join(" ");
			doesNotMatch(authority, /Read class: runs at every autonomy level/u);
			match(authority, /create, put and note are write class/u);
			match(authority, /remove[^.;]*destructive/u);
			match(authority, /otherwise its store is read-only/u);
		});

		it("names the s3:// target in classifier reasons for s3 store writes while keeping write-set empty", () => {
			provideStoreSettings(() => ({
				backend: "s3",
				s3: {
					endpoint: "http://127.0.0.1:9000",
					region: "us-east-1",
					bucket: "lab-store",
					prefix: "team/",
					accessKeyId: "key",
					pathStyle: true,
				},
				roots: [],
				placement: {},
			}));
			try {
				const key = storeProjectKeyFor(storeProjectRoot(cwd));
				const where = `in s3://lab-store/team/projects/${key}/`;
				deepStrictEqual(classify({ tool: ToolNames.Store, args: { op: "put", tag: "sim", path: "out/a.txt" } }), {
					actionClass: "write",
					reasons: [`store-write: sim:a.txt ${where}`],
				});
				deepStrictEqual(classify({ tool: ToolNames.Store, args: { op: "create", tag: "sim" } }), {
					actionClass: "write",
					reasons: [`store-write: sim ${where}`],
				});
				deepStrictEqual(classify({ tool: ToolNames.Store, args: { op: "note", tag: "sim", blob: "a.txt", note: "ok" } }), {
					actionClass: "write",
					reasons: [`store-write: ${recordsTag("sim")} ${where}`],
				});
				deepStrictEqual(storeWriteSet(cwd, { op: "put", tag: "sim", path: "out/a.txt" }), []);
			} finally {
				provideStoreSettings(null);
			}
		});
	});
});

describe("tag grants", () => {
	async function withWorkspace(fn: (root: string) => Promise<void>): Promise<void> {
		return withTempStore("grants", async (root) => {
			try {
				seedSummary(root);
				await fn(root);
			} finally {
				try {
					await stopSisterRepositoryRefreshes();
				} finally {
					provideStoreSettings(null);
				}
			}
		});
	}

	/** A second store root, `bulk`, configured in user settings, that takes every new `output` tag. */
	function configureBulkRoot(root: string): string {
		const bulk = join(root, "..", "bulk");
		mkdirSync(bulk, { recursive: true });
		mkdirSync(dirname(settingsPath()), { recursive: true });
		writeFileSync(
			settingsPath(),
			[
				"version: 2",
				"store:",
				"  roots:",
				`    - { name: home, path: ${JSON.stringify(storeRoot())}, durable: true, purge: null }`,
				`    - { name: bulk, path: ${JSON.stringify(bulk)}, durable: true, purge: null }`,
				"  placement:",
				"    byClass: { output: bulk }",
				"",
			].join("\n"),
		);
		// Earlier suites replace the process-wide provider. Read the fixture's user settings explicitly.
		provideStoreSettings(() => {
			const { issues, settings } = validateSettingsFile();
			deepStrictEqual(issues, []);
			return settings.store;
		});
		return bulk;
	}

	/** A checkout whose trusted, tracked settings give it `store.projectId: <id>`, holding the tag `results`. */
	async function sharedProject(root: string, id: string): Promise<string> {
		const project = join(root, "..", `shared-${id}`);
		mkdirSync(join(project, ".git"), { recursive: true });
		mkdirSync(join(project, ".pancode"), { recursive: true });
		writeFileSync(join(project, ".pancode", "settings.yaml"), `store:\n  projectId: ${id}\n`);
		const snapshot = captureProjectSurface(project, "settings");
		if (!snapshot.contentHash) throw new Error("missing project settings hash");
		recordProjectSurfaceTrust(project, "settings", snapshot.contentHash);
		await (await openStoreBackend(project)).getOrCreateTag("results");
		return project;
	}

	const SSH_HOST: RunHostIdentity = { id: "gpu", kind: "ssh", host: "gpu.example" };
	const SSH_HOST_SANDBOX = { available: true, backend: "bwrap" as const, reason: null, network: null };

	describe("store tag grants", () => {
		it("a worker scope holding granted tag directories stays a subset of the workspace scope", () =>
			withWorkspace(async (root) => {
				const previous = process.cwd();
				process.chdir(root);
				try {
					const worker = {
						...WORKSPACE_SCOPE,
						allowedWriteRoots: [`${join(root, "out")}/`, ...storeGrantBoundaries(root, ["results"])],
					};
					strictEqual(isSubset(worker, WORKSPACE_SCOPE), true);
					strictEqual(storeGrantBoundaries(root, ["results"])[0]?.startsWith(storeProjectDir(root)), true);
					// Without configured roots the scope is the workspace and this project's one store directory.
					deepStrictEqual(WORKSPACE_SCOPE.allowedWriteRoots, [`${root}/`, `${storeProjectDir(root)}/`]);
				} finally {
					process.chdir(previous);
				}
			}));

		it("admits a run with declared write roots granted a tag placed on another store root", () =>
			withWorkspace(async (root) => {
				const bulk = configureBulkRoot(root);
				const previous = process.cwd();
				process.chdir(root);
				try {
					await createStoreTool({ getCwd: () => root, writable: true }).run({ op: "create", tag: "results" });
					const granted = storeGrantBoundaries(root, ["results"]);
					ok(granted[0]?.startsWith(`${bulk}/`), granted[0]);
					const worker = { ...WORKSPACE_SCOPE, allowedWriteRoots: [`${join(root, "out")}/`, ...granted] };
					strictEqual(isSubset(worker, WORKSPACE_SCOPE), true);
					// The other root contributes this project's directory and nothing else.
					const elsewhere = { ...WORKSPACE_SCOPE, allowedWriteRoots: [`${join(bulk, "projects")}/`] };
					strictEqual(isSubset(elsewhere, WORKSPACE_SCOPE), false);
				} finally {
					process.chdir(previous);
				}
			}));

		it("puts into a granted tag as the worker and refuses an ungranted tag", () =>
			withWorkspace(async (root) => {
				await createStoreTool({ getCwd: () => root, writable: true }).run({ op: "create", tag: "results" });
				await createStoreTool({ getCwd: () => root, writable: true }).run({ op: "create", tag: "other" });
				const tool = createStoreTool({
					getCwd: () => root,
					writable: false,
					grant: { tags: ["results"], dispatchRunId: "run-1" },
				});
				strictEqual((await tool.run({ op: "put", tag: "results", path: "out/summary.csv" })).kind, "ok");
				const refused = await tool.run({ op: "put", tag: "other", path: "out/summary.csv" });
				strictEqual(refused.kind, "error");
				match(String((refused as { message?: unknown }).message), /no grant for tag 'other'/);
				const created = await tool.run({ op: "create", tag: "fresh" });
				strictEqual(created.kind, "error");
				match(String((created as { message?: unknown }).message), /can read the store but not write/);
			}));

		it("reads tags a model sent as a JSON array string", () => {
			const options = { auto: { approvedAuthorities: ["read-only" as const], authorityBasis: "yolo-policy" as const } };
			const parsed = dispatchRequestsFromArgs(
				{
					tasks: [
						{ agent: "coder", task: "t", tags: '["fleet"]' },
						{ agent: "coder", task: "u", tags: "fleet" },
						// The schema validator coerces the JSON string into a one-element array before parsing.
						{ agent: "coder", task: "v", tags: ['["fleet", "notes"]'] },
					],
				},
				options,
			);
			ok(parsed.ok, JSON.stringify(parsed));
			deepStrictEqual(
				parsed.requests.map((request) => request.storeTags),
				[["fleet"], ["fleet"], ["fleet", "notes"]],
			);
		});

		it("admits a put over an existing blob as destructive once admission has stat it", () =>
			withWorkspace(async (root) => {
				const local = await openStoreBackend(root);
				const openBackend = async () => local;
				const main = createStoreTool({ getCwd: () => root, writable: true, openBackend });
				await main.run({ op: "create", tag: "results" });
				const put = { op: "put", tag: "results", path: "out/summary.csv" };
				const fresh = await storeAdmissionFacts(put, root, openBackend);
				strictEqual(classify({ tool: ToolNames.Store, args: fresh }).actionClass, "write");
				strictEqual((await main.run(fresh)).kind, "ok");
				const replacing = await storeAdmissionFacts({ ...put, [STORE_REPLACES_ARG]: false }, root, openBackend);
				strictEqual(replacing[STORE_REPLACES_ARG], (await local.statBlob("results", "summary.csv"))?.bytes);
				deepStrictEqual(classify({ tool: ToolNames.Store, args: replacing }), {
					actionClass: "destructive",
					reasons: ["store-replace: results:summary.csv"],
				});
				strictEqual((await main.run(replacing)).kind, "ok");
			}));

		it("a single dispatch granting a tag on another root with no declared write roots writes that tag, and the grant narrows nothing: the run keeps the workspace scope, the workspace and this project's directory on each store root", () =>
			withWorkspace(async (root) => {
				const bulk = configureBulkRoot(root);
				const previous = process.cwd();
				process.chdir(root);
				try {
					await createStoreTool({ getCwd: () => root, writable: true }).run({ op: "create", tag: "results" });
					ok(storeTagDir(root, "results").startsWith(`${bulk}/`), storeTagDir(root, "results"));
					const request = {
						agentId: "coder",
						task: "put results",
						cwd: root,
						storeTags: ["results"],
					} as unknown as DispatchRequest;
					// No declared roots: the run keeps the workspace scope and the grant narrows nothing.
					deepStrictEqual(resolveDispatchPathScope(request).writeBoundaries, []);
					deepStrictEqual(WORKSPACE_SCOPE.allowedWriteRoots, [
						`${root}/`,
						`${storeProjectDir(root)}/`,
						`${join(bulk, "projects", basename(storeProjectDir(root)))}/`,
					]);
					const boundaries = storeGrantBoundaries(root, ["results"]);
					deepStrictEqual(boundaries, [`${storeTagDir(root, "results")}/`, `${storeTagDir(root, recordsTag("results"))}/`]);
					const registry = createRegistry({
						safety: createWorkerSafety({ cwd: root, writeRoots: resolveDispatchPathScope(request).writeBoundaries }),
						autonomy: () => "default",
						principal: "worker",
					});
					registry.register(
						createStoreTool({ getCwd: () => root, writable: false, grant: { tags: ["results"], dispatchRunId: "run-1" } }),
					);
					const put = await registry.invoke({
						tool: ToolNames.Store,
						args: { op: "put", tag: "results", path: "out/summary.csv" },
					});
					ok(put.kind === "ok" && put.result.kind === "ok", JSON.stringify(put));
					ok(existsSync(storeBlobPath(root, "results", "summary.csv")));
					ok(storeBlobPath(root, "results", "summary.csv").startsWith(`${bulk}/`));
					const engine = createSafetyPolicyEngine({ cwd: root, writeRoots: [] });
					for (const path of [join(root, "out", "new.txt"), join(storeProjectDir(root), "scratch.txt")]) {
						const verdict = engine.evaluate({ tool: ToolNames.Write, args: { path, content: "x" } });
						strictEqual(verdict.reasonCode === "write-root", false, `${path}: ${JSON.stringify(verdict.reasons)}`);
					}
				} finally {
					process.chdir(previous);
				}
			}));

		it("parallel writers granted the same tag do not overlap", () =>
			withWorkspace(async (root) => {
				const store = storeGrantBoundaries(root, ["results"]);
				strictEqual(writeRootsOverlap([`${join(root, "a")}/`, ...store], [`${join(root, "b")}/`, ...store]), false);
				strictEqual(writeRootsOverlap([`${join(root, "a")}/`], [`${join(root, "a", "x")}/`]), true);
			}));

		it("parallel writers holding only a grant are confined to their store directories", () =>
			withWorkspace(async (root) => {
				const specs = [{ id: "coder", capabilityClass: "workspace-edit" }] as never;
				const normalized = normalizeDispatchIntent({ read_roots: ["src/"] }, new Map());
				ok(normalized.ok);
				const base = { agentId: "coder", task: "put results", cwd: root, storeTags: ["results"] };
				const requests = [{ ...base }, { ...base, intent: normalized.intent }] as unknown as DispatchRequest[];
				strictEqual(confineGrantOnlyWriters(requests, specs), true);
				const store = storeGrantBoundaries(root, ["results"]);
				deepStrictEqual(requests[0]?.writeRoots, store);
				deepStrictEqual(requests[1]?.intent?.writeRoots, [...store].sort());
				strictEqual(isDispatchIntent(requests[1]?.intent), true);
				const mixed = [{ ...base }, { agentId: "coder", task: "edit", cwd: root }] as unknown as DispatchRequest[];
				strictEqual(confineGrantOnlyWriters(mixed, specs), false);
				strictEqual(mixed[0]?.writeRoots, undefined);
			}));

		it("warns about parallel tasks whose write roots overlap and stays silent for disjoint ones", () =>
			withWorkspace(async (root) => {
				mkdirSync(join(root, "src", "a"), { recursive: true });
				mkdirSync(join(root, "docs"), { recursive: true });
				const task = (agentId: string, writeRoots: string[]) => ({ agentId, task: "edit", cwd: root, writeRoots });
				const warning = overlappingWriteRootsWarning([
					task("one", ["src"]),
					task("two", ["src/a"]),
					task("three", ["docs"]),
				]);
				ok(warning !== null);
				match(warning, /task 1 \(one\) and task 2 \(two\)/u);
				ok(warning.includes(join("workspace", "src")) && warning.includes(join("src", "a")));
				ok(!warning.includes("three"));
				const same = overlappingWriteRootsWarning([task("one", ["docs"]), task("two", ["docs"])]);
				match(same ?? "", /task 1 \(one\) and task 2 \(two\)/u);
				strictEqual(overlappingWriteRootsWarning([task("one", ["src/a"]), task("two", ["docs"])]), null);
			}));
	});

	/** What the receiving host checks, run with the host's own roots in place. */
	async function verifyOnHost(shared: string, grant: SharedStoreGrant, mounted: string): Promise<void> {
		const dirs = await verifySharedStoreGrant(shared, grant);
		ok(dirs.length === 2 && dirs.every((dir) => dir.startsWith(`${mounted}/`)), JSON.stringify(dirs));
		await rejects(verifySharedStoreGrant(shared, { ...grant, projectKey: "0000000000000000" }), /project id/u);
		const unknown = randomUUID();
		const foreign: SharedStoreGrant = {
			...grant,
			roots: [{ id: unknown, name: "default" }],
			tags: grant.tags.map((tag) => ({ ...tag, rootId: unknown })),
		};
		await rejects(
			verifySharedStoreGrant(shared, foreign),
			new RegExp(`root default id ${unknown} not found on this host`, "u"),
		);
		const elsewhere: SharedStoreGrant = {
			...grant,
			tags: grant.tags.map((tag) =>
				tag.tag === "results" ? { ...tag, path: tag.path.replace(/results$/u, "other") } : tag,
			),
		};
		await rejects(verifySharedStoreGrant(shared, elsewhere), /tag results resolves elsewhere/u);
	}

	// Constructed: scratch checkouts with tracked settings, an SSH host identity and the host's root under a second path.
	describe("store grants to SSH hosts", () => {
		it("preview refuses tags for an SSH host without store.projectId, naming it, and admits them with one", () =>
			withWorkspace(async (root) => {
				await (await openStoreBackend(root)).getOrCreateTag("results");
				const shared = await sharedProject(root, "preview-proof");
				const bundle = makeDispatchBundle(dispatchStubContext(), {
					previewHost: () => ({ host: SSH_HOST, sandbox: SSH_HOST_SANDBOX }),
				});
				await bundle.extension.start();
				try {
					const preview = bundle.contract.preview;
					ok(preview);
					const writer = { agentId: "coder", task: "t", executionRole: "builder" as const, storeTags: ["results"] };
					throws(() => preview({ ...writer, cwd: root }), /host 'gpu' is remote.*store\.projectId/u);
					const admitted = preview({ ...writer, cwd: shared });
					ok(
						admitted.checkedAtRun?.some((line) => /checked at run and by the host/u.test(line)),
						JSON.stringify(admitted.checkedAtRun),
					);
				} finally {
					await bundle.extension.stop?.();
				}
			}));

		it("run refuses a root on a local file system type and otherwise names the project, roots and tag paths", () =>
			withWorkspace(async (root) => {
				const shared = await sharedProject(root, "run-proof");
				const bundle = makeDispatchBundle(dispatchStubContext(), {
					previewHost: () => ({ host: SSH_HOST, sandbox: SSH_HOST_SANDBOX }),
					resolveHost: () => ({ host: SSH_HOST, sandbox: SSH_HOST_SANDBOX }),
					spawnWorker: () => {
						throw new Error("fixture launch reached");
					},
				});
				await bundle.extension.start();
				try {
					await rejects(
						bundle.contract.dispatch({
							agentId: "coder",
							task: "Write results.",
							executionRole: "builder",
							requestOrigin: "internal",
							cwd: shared,
							storeTags: ["results"],
						}),
						/store root 'default' \(.*\) is on a file system local to this host/u,
					);
				} finally {
					await bundle.extension.stop?.();
				}
				const grant = await prepareSharedStoreGrant(shared, ["results"], () => "unverified", "gpu");
				strictEqual(grant.projectId, "run-proof");
				strictEqual(grant.roots.length, 1);
				strictEqual(grant.roots[0]?.name, "default");
				const key = basename(dirname(dirname(storeTagDir(shared, "results"))));
				deepStrictEqual(
					grant.tags.map((tag) => [tag.tag, tag.rootId, tag.path]),
					[
						["results", grant.roots[0]?.id, `projects/${key}/tags/results`],
						[
							recordsTag("results"),
							grant.roots[0]?.id,
							join("projects", key, "tags", basename(storeTagDir(shared, recordsTag("results")))),
						],
					],
				);
				strictEqual(grant.projectKey, key);
			}));

		it("the host refuses a wrong project key, an unknown root id and a tag that resolves elsewhere, and admits its root at another path", () =>
			withWorkspace(async (root) => {
				const shared = await sharedProject(root, "host-proof");
				const grant = await prepareSharedStoreGrant(shared, ["results"], () => "unverified", "gpu");
				// The host mounts the same root at another path and names it differently; its settings are its own.
				const mounted = join(root, "..", "host-mount");
				symlinkSync(storeRoot(), mounted);
				provideStoreSettings(() => ({
					roots: [{ name: "shared", path: mounted, durable: true, purge: null }],
					placement: { byTag: {}, byClass: {} },
				}));
				try {
					await verifyOnHost(shared, grant, mounted);
				} finally {
					provideStoreSettings(() => {
						const { roots, placement } = validateSettingsFile().settings.store;
						return { roots, placement };
					});
				}
			}));

		it("the worker spec contract rejects a malformed shared grant and parses a spec without one as before", () =>
			withWorkspace(async (root) => {
				const shared = await sharedProject(root, "spec-proof");
				let observed: Record<string, unknown> | undefined;
				const bundle = makeDispatchBundle(dispatchStubContext(), {
					spawnWorker: (spec) => {
						observed = JSON.parse(JSON.stringify(spec)) as Record<string, unknown>;
						throw new Error("fixture launch reached");
					},
				});
				await bundle.extension.start();
				try {
					await rejects(
						bundle.contract.dispatch({
							agentId: "coder",
							task: "Write results.",
							executionRole: "builder",
							requestOrigin: "internal",
							cwd: shared,
							storeTags: ["results"],
						}),
						/fixture launch/u,
					);
				} finally {
					await bundle.extension.stop?.();
				}
				if (observed === undefined) throw new Error("no spec reached the launch");
				const spec = observed;
				const storeGrant = spec.storeGrant as Record<string, unknown>;
				deepStrictEqual(parseWorkerSpec(spec).storeGrant?.tags, ["results"]);
				strictEqual(parseWorkerSpec(spec).storeGrant?.shared, undefined);
				const grant = await prepareSharedStoreGrant(shared, ["results"], () => "unverified", "gpu");
				const withShared = (value: unknown) => ({ ...spec, storeGrant: { ...storeGrant, shared: value } });
				strictEqual(parseWorkerSpec(withShared(grant)).storeGrant?.shared?.projectId, "spec-proof");
				const first = grant.tags[0] as SharedStoreGrant["tags"][number];
				for (const malformed of [
					{ ...grant, projectKey: "not-a-key" },
					{ ...grant, roots: [] },
					{ ...grant, tags: [{ ...first, rootId: randomUUID() }] },
					{ ...grant, tags: [{ ...first, path: "/abs/tags/results" }] },
					{ ...grant, tags: [{ ...first, path: "../escape" }] },
				])
					throws(() => parseWorkerSpec(withShared(malformed)), /WorkerSpec\.storeGrant\.shared/u);
			}));
	});
});

describe("tool", () => {
	async function withWorkspace(fn: (root: string) => Promise<void>): Promise<void> {
		return withTempStore("tool", async (root) => {
			seedSummary(root);
			await fn(root);
		});
	}

	/** The owner file a writer on this host that has since exited left behind. */
	function deadOwner(key: string, pid: number | undefined): string {
		return JSON.stringify({ v: 2, key, pid, host: hostname(), token: "old", at: new Date().toISOString() });
	}

	function body(result: { kind: string; output?: unknown; message?: unknown }): Record<string, unknown> {
		strictEqual(result.kind, "ok", String(result.message ?? ""));
		return JSON.parse(String(result.output).split("\n")[0] ?? "{}") as Record<string, unknown>;
	}

	describe("store tool", () => {
		it("normalizes path aliases, ref, numeric strings, and derived_from", () => {
			const out = prepareStoreArguments({
				op: "put",
				ref: "sim:run.h5",
				file_path: "out/run.h5",
				offset: "5",
				derived_from: "sim:a, sim:b",
			});
			deepStrictEqual(
				[out.tag, out.blob, out.path, out.offset, out.derived_from],
				["sim", "run.h5", "out/run.h5", 5, ["sim:a", "sim:b"]],
			);
		});

		it("runs put, list, stat, get, note, remove on the local backend", () =>
			withWorkspace(async (root) => {
				const tool = createStoreTool({ getCwd: () => root, writable: true });
				body(await tool.run({ op: "create", tag: "results", description: "run outputs" }));
				strictEqual(body(await tool.run({ op: "put", tag: "results", path: "out/summary.csv" })).drift, "none");
				const listed = body(await tool.run({ op: "list", tag: "results" }));
				deepStrictEqual(listed.blobs, [{ blob: "summary.csv", bytes: 8, recorded: true }]);
				strictEqual(body(await tool.run({ op: "stat", ref: "results:summary.csv" })).bytes, 8);
				match(String(body(await tool.run({ op: "get", ref: "results:summary.csv" })).path), /summary\.csv$/);
				body(await tool.run({ op: "note", ref: "results:summary.csv", note: "checked" }));
				strictEqual(body(await tool.run({ op: "remove", ref: "results:summary.csv" })).removed, true);
				strictEqual((await tool.run({ op: "stat", ref: "results:summary.csv" })).kind, "error");
			}));

		it("get says its path is a read-only store copy the caller may read outside the workspace", () =>
			withWorkspace(async (root) => {
				const tool = createStoreTool({ getCwd: () => root, writable: true });
				body(await tool.run({ op: "create", tag: "inputs" }));
				body(await tool.run({ op: "put", tag: "inputs", path: "out/summary.csv" }));
				const got = body(await tool.run({ op: "get", ref: "inputs:summary.csv" }));
				strictEqual(String(got.path).startsWith(root), false);
				match(String(got.access), /read-only copy of inputs:summary\.csv/u);
				match(String(got.access), /outside the workspace/u);
				match(String(got.access), /read it there with read, data or run_script/u);
			}));

		it("refuses the four write ops in a read-only session", () =>
			withWorkspace(async (root) => {
				const tool = createStoreTool({ getCwd: () => root, writable: false });
				for (const op of ["create", "put", "note", "remove"]) {
					const result = await tool.run({ op, tag: "results", blob: "summary.csv", path: "out/summary.csv", note: "x" });
					strictEqual(result.kind, "error");
					match(String(result.message), /can read the store but not write/);
				}
				strictEqual((await tool.run({ op: "tags" })).kind, "ok");
			}));

		it("stores a put under the name admission predicted when a link changes after admission", () =>
			withWorkspace(async (root) => {
				writeFileSync(join(root, "out", "b.dat"), "bytes\n");
				writeFileSync(join(root, "out", "c.bin"), "other\n");
				symlinkSync("b.dat", join(root, "out", "a.txt"));
				const tool = createStoreTool({ getCwd: () => root, writable: true });
				body(await tool.run({ op: "create", tag: "results" }));
				const admitted = prepareStoreAdmissionArguments({ op: "put", tag: "results", path: "out/a.txt" }, root);
				const predicted = basename(String(storeWriteTarget(root, admitted)));
				// The admitted file becomes a link to another workspace file before the tool runs.
				rmSync(join(root, "out", "b.dat"));
				symlinkSync("c.bin", join(root, "out", "b.dat"));
				body(await tool.run(admitted));
				deepStrictEqual(
					(body(await tool.run({ op: "list", tag: "results" })).blobs as Array<{ blob: string }>).map((b) => b.blob),
					[predicted],
				);
			}));

		it("records exactly the stored bytes when puts to one blob race", () =>
			withWorkspace(async (root) => {
				const tool = createStoreTool({ getCwd: () => root, writable: true });
				body(await tool.run({ op: "create", tag: "results" }));
				const files = Array.from({ length: 6 }, (_, i) => {
					mkdirSync(join(root, `w${i}`));
					writeFileSync(join(root, `w${i}`, "x.bin"), `writer ${i} `.repeat(4096 * (i + 1)));
					return `w${i}/x.bin`;
				});
				await Promise.all(files.map((file) => tool.run({ op: "put", tag: "results", path: file })));
				const stat = body(await tool.run({ op: "stat", ref: "results:x.bin" }));
				const live = readFileSync(String(body(await tool.run({ op: "get", ref: "results:x.bin" })).path));
				strictEqual(stat.drift, "none");
				strictEqual((stat.identity as { sha256: string }).sha256, createHash("sha256").update(live).digest("hex"));
			}));

		it("reports drift when bytes change under the same size and mtime", () =>
			withWorkspace(async (root) => {
				const tool = createStoreTool({ getCwd: () => root, writable: true });
				body(await tool.run({ op: "create", tag: "results" }));
				body(await tool.run({ op: "put", tag: "results", path: "out/summary.csv" }));
				// `get` hands out a read-only copy, so edit the stored file itself.
				const live = storeBlobPath(root, "results", "summary.csv");
				// touch -r copies the full-precision mtime, as a copy tool that preserves timestamps would.
				const stamp = join(root, "stamp");
				execFileSync("touch", ["-r", live, stamp]);
				writeFileSync(live, "x,y\n3,4\n");
				execFileSync("touch", ["-r", stamp, live]);
				strictEqual(body(await tool.run({ op: "stat", ref: "results:summary.csv" })).drift, "changed");
			}));

		it("refuses an unknown tag class", () =>
			withWorkspace(async (root) => {
				const tool = createStoreTool({ getCwd: () => root, writable: true });
				const result = await tool.run({ op: "create", tag: "results", class: "scratch" });
				strictEqual(result.kind, "error");
				match(String(result.message), /class must be one of/);
			}));

		it("keeps a comma inside a blob name in a derived_from string", () => {
			deepStrictEqual(prepareStoreArguments({ op: "put", derived_from: "sim:a,b.csv, sim:c" }).derived_from, [
				"sim:a,b.csv",
				"sim:c",
			]);
		});

		it("breaks a store lock whose holder died", () =>
			withWorkspace(async (root) => {
				const dead = spawnSync(process.execPath, ["-e", ""]).pid;
				const key = "blob\0results\0x.bin";
				const digest = createHash("sha256").update(key).digest("hex").slice(0, 32);
				const file = join(storeProjectDir(root), "locks", `${digest}.lock`);
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, deadOwner(key, dead));
				strictEqual(await (await openStoreBackend(root)).withLock(key, async () => "ran"), "ran");
				strictEqual(existsSync(file), false);
			}));

		it("lets only one of several writers that take over the same dead writer's lock hold it", () =>
			withWorkspace(async (root) => {
				const dead = spawnSync(process.execPath, ["-e", ""]).pid;
				const key = "blob\0results\0race.bin";
				const digest = createHash("sha256").update(key).digest("hex").slice(0, 32);
				const file = join(storeProjectDir(root), "locks", `${digest}.lock`);
				mkdirSync(dirname(file), { recursive: true });
				let holders = 0;
				let most = 0;
				for (let round = 0; round < 20; round++) {
					writeFileSync(file, deadOwner(key, dead));
					await Promise.all(
						Array.from({ length: 16 }, async (_, i) => {
							// Staggered starts spread the dead verdicts across the takeover of the first writer.
							await new Promise((resolve) => setTimeout(resolve, i % 4));
							await (await openStoreBackend(root)).withLock(key, async () => {
								holders++;
								most = Math.max(most, holders);
								await new Promise((resolve) => setTimeout(resolve, 5));
								holders--;
							});
						}),
					);
				}
				strictEqual(most, 1);
			}));
	});
});

describe("cli", () => {
	/** Puts into a tag created beforehand, so a test isolates put from tag creation. */
	async function storePut(root: string, tag: string, file: string) {
		await (await openStoreBackend(root)).getOrCreateTag(tag);
		return cliPut(root, tag, file);
	}

	async function withWorkspace(fn: (root: string, dir: string) => Promise<void>): Promise<void> {
		return withTempStore("cli", async (root, dir) => {
			await fn(root, dir);
		});
	}

	function plantLocks(root: string, at: string) {
		const dir = join(storeProjectDir(root), "locks");
		mkdirSync(dir, { recursive: true });
		const bootFile = "/proc/sys/kernel/random/boot_id";
		const bootId = existsSync(bootFile) ? readFileSync(bootFile, "utf8").trim() : undefined;
		const keys = { live: "blob:live", dead: "blob:dead", remote: "blob:remote", unreadable: "blob:unreadable" };
		const owner = (key: string, pid: number, host: string) =>
			JSON.stringify({ v: 2, key, pid, host, ...(bootId !== undefined ? { bootId } : {}), token: "0".repeat(16), at });
		const deadPid = spawnSync(process.execPath, ["-e", ""]).pid ?? 0;
		writeFileSync(join(dir, `${storeLockId(keys.live)}.lock`), owner(keys.live, process.pid, hostname()));
		writeFileSync(join(dir, `${storeLockId(keys.dead)}.lock`), owner(keys.dead, deadPid, hostname()));
		writeFileSync(join(dir, `${storeLockId(keys.remote)}.lock`), owner(keys.remote, 4242, "other-node"));
		writeFileSync(join(dir, `${storeLockId(keys.unreadable)}.lock`), "{not json");
		return keys;
	}

	describe("pancode store", () => {
		it("verify classifies ok, changed, missing and unrecorded blobs", () =>
			withWorkspace(async (root) => {
				for (const name of ["a.dat", "b.dat", "c.dat"]) {
					writeFileSync(join(root, name), `${name} bytes\n`);
					await storePut(root, "sim", name);
				}
				const backend = await openStoreBackend(root);
				// `get` hands out a read-only copy, so edit the stored file itself.
				const b = storeBlobPath(root, "sim", "b.dat");
				// Same size, new bytes and mtime: edited behind PanCode.
				writeFileSync(b, "B.DAT BYTES\n");
				utimesSync(b, new Date(), new Date(Date.now() + 5000));
				rmSync(storeBlobPath(root, "sim", "c.dat"));
				writeFileSync(join(root, "d.dat"), "dropped\n");
				await backend.putBlobFromFile("sim", "d.dat", join(root, "d.dat"));

				const result = await storeVerify(root, "sim");
				deepStrictEqual(result.counts, { ok: 1, changed: 1, missing: 1, unrecorded: 1 });
				deepStrictEqual(
					result.blobs.map((blob) => [blob.blob, blob.status]),
					[
						["a.dat", "ok"],
						["b.dat", "changed"],
						["c.dat", "missing"],
						["d.dat", "unrecorded"],
					],
				);
			}));

		it("rm-tag deletes nothing without --yes", () =>
			withWorkspace(async (root) => {
				writeFileSync(join(root, "a.dat"), "12345");
				await storePut(root, "sim", "a.dat");
				deepStrictEqual(await storeRemoveTag(root, "sim", false), {
					tag: "sim",
					blobs: 1,
					bytes: 5,
					records: true,
					deleted: false,
				});
				strictEqual((await storeTags(root)).tags.length, 1);
				strictEqual((await storeRemoveTag(root, "sim", true)).deleted, true);
				const backend = await openStoreBackend(root);
				deepStrictEqual(await backend.listTags(), []);
			}));

		it("put creates a missing tag as an input tag", () =>
			withWorkspace(async (root) => {
				writeFileSync(join(root, "a.dat"), "x");
				const result = await cliPut(root, "fresh", "a.dat");
				strictEqual(result.createdTag, true);
				const backend = await openStoreBackend(root);
				strictEqual(await backend.tagExists("fresh"), true);
			}));

		it("put --link reports copy where the file system cannot clone, stores identical bytes, and usage counts them", () =>
			withWorkspace(async (root) => {
				const bytes = "linked bytes\n".repeat(64);
				writeFileSync(join(root, "a.dat"), bytes);
				const result = await cliPut(root, "sim", "a.dat", { link: true });
				const backend = await openStoreBackend(root);
				const links = (await backend.facts()).links;
				strictEqual(result.link, links);
				// The data directory of these tests is on ext4 or tmpfs, neither of which clones files.
				if (links === "copy") strictEqual(result.link, "copy");
				strictEqual(readFileSync(storeBlobPath(root, "sim", "a.dat"), "utf8"), bytes);
				strictEqual(result.identity?.sha256, createHash("sha256").update(bytes).digest("hex"));
				const usage = await backend.usage("sim");
				deepStrictEqual(usage.tags, [{ tag: "sim", root: "default", blobs: 1, bytes: Buffer.byteLength(bytes) }]);
				deepStrictEqual(
					usage.roots.map((r) => [r.name, r.tags, r.blobs, r.bytes]),
					[["default", 1, 1, Buffer.byteLength(bytes)]],
				);
			}));

		it("records the shell's put and remove as standalone and the session tool's put as main", () =>
			withWorkspace(async (root) => {
				writeFileSync(join(root, "a.dat"), "first\n");
				await cliPut(root, "sim", "a.dat");
				writeFileSync(join(root, "a.dat"), "second\n");
				const tool = createStoreTool({ getCwd: () => root, writable: true });
				strictEqual((await tool.run({ op: "put", tag: "sim", path: "a.dat" })).kind, "ok");
				strictEqual((await storeCommandResult(["remove", "sim:a.dat", "--yes"], root)).code, 0);
				const { records } = await readBlobHistory(await openStoreBackend(root), "sim", "a.dat");
				deepStrictEqual(
					records.map((record) => [record.kind, record.producedBy?.actor]),
					[
						["put", "standalone"],
						["put", "main"],
						["remove", "standalone"],
					],
				);
			}));

		it("remove-tag dry run exits 0 and a missing tag exits non-zero", () =>
			withWorkspace(async (root) => {
				writeFileSync(join(root, "a.dat"), "x");
				await storePut(root, "sim", "a.dat");
				strictEqual((await storeCommandResult(["remove-tag", "sim"], root)).code, 0);
				await rejects(storeCommandResult(["remove-tag", "absent"], root), /no tag named absent/u);
			}));

		it("remove removes one blob only with --yes", () =>
			withWorkspace(async (root) => {
				for (const name of ["a.dat", "b.dat"]) {
					writeFileSync(join(root, name), name);
					await storePut(root, "sim", name);
				}
				const backend = await openStoreBackend(root);
				strictEqual((await storeCommandResult(["remove", "sim:a.dat"], root)).code, 0);
				ok((await backend.statBlob("sim", "a.dat")) !== null);
				strictEqual((await storeCommandResult(["remove", "sim:a.dat", "--yes"], root)).code, 0);
				strictEqual(await backend.statBlob("sim", "a.dat"), null);
				ok((await backend.statBlob("sim", "b.dat")) !== null);
				await rejects(storeCommandResult(["remove", "sim:a.dat"], root), /not in the store/u);
			}));

		// Constructed: a trusted tracked settings file with a project id and a store left under the path key.
		it("where --json prints the project id, each root's id and the previous path key while its directory exists", () =>
			withWorkspace(async (root) => {
				mkdirSync(join(root, ".git"));
				mkdirSync(join(root, ".pancode"));
				writeFileSync(join(root, ".pancode", "settings.yaml"), "store:\n  projectId: where-proof\n");
				const snapshot = captureProjectSurface(root, "settings");
				if (!snapshot.contentHash) throw new Error("missing project settings hash");
				recordProjectSurfaceTrust(root, "settings", snapshot.contentHash);
				const pathKey = storeProjectKey(storeProjectRoot(root));
				mkdirSync(join(storeRoot(), "projects", pathKey), { recursive: true });
				writeFileSync(join(root, "a.dat"), "data");
				await storePut(root, "sim", "a.dat");
				const where = await storeWhere(root);
				strictEqual(where.projectId, "where-proof");
				strictEqual(where.projectKey, storeProjectKeyForId("where-proof"));
				strictEqual(where.previousKey, pathKey);
				strictEqual(where.roots.length, 1);
				ok(/^[0-9a-f-]{36}$/u.test(where.roots[0]?.id ?? ""), String(where.roots[0]?.id));
			}));

		// Constructed owner files: this process (live), an exited child (dead), "other-node" (remote) and garbage.
		it("locks --json lists live, dead, remote and unreadable locks with their keys", () =>
			withWorkspace(async (root) => {
				const at = "2026-01-02T03:04:05.000Z";
				const keys = plantLocks(root, at);
				const { data } = await storeCommandResult(["locks", "--json"], root);
				const locks = (data as { locks: Array<{ id: string; key: string | null; state: string }> }).locks;
				deepStrictEqual(
					locks.map((lock) => [lock.state, lock.key]).sort(),
					[
						["dead", keys.dead],
						["live", keys.live],
						["remote", keys.remote],
						["unreadable", null],
					].sort(),
				);
				ok(locks.every((lock) => lock.id.length === 32));
			}));

		it("locks break refuses a live lock, previews without a terminal and removes with --yes", () =>
			withWorkspace(async (root) => {
				const keys = plantLocks(root, new Date().toISOString());
				await rejects(storeCommandResult(["locks", "break", storeLockId(keys.live)], root), /alive on this host/u);
				const dead = storeLockId(keys.dead);
				const file = join(storeProjectDir(root), "locks", `${dead}.lock`);
				const preview = await storeCommandResult(["locks", "break", dead], root);
				strictEqual(preview.code, 0);
				ok(preview.text.startsWith("Would remove lock"), preview.text);
				ok(existsSync(file));
				const broken = await storeCommandResult(["locks", "break", dead, "--yes"], root);
				strictEqual(broken.code, 0);
				strictEqual(existsSync(file), false);
				ok(existsSync(join(storeProjectDir(root), "locks", `${storeLockId(keys.live)}.lock`)));
			}));

		it("adopt moves a moved repository's store and refuses a clash", () =>
			withWorkspace(async (oldRoot, dir) => {
				writeFileSync(join(oldRoot, "a.dat"), "data");
				await storePut(oldRoot, "sim", "a.dat");
				const oldKey = (await storeWhere(oldRoot)).projectKey;
				const newRoot = join(dir, "moved");
				renameSync(oldRoot, newRoot);

				const listed = await storeAdopt(newRoot);
				ok(!listed.adopted && listed.orphans.some((orphan) => orphan.key === oldKey));
				const adopted = await storeAdopt(newRoot, oldKey);
				ok(adopted.adopted);
				deepStrictEqual(
					(await storeTags(newRoot)).tags.map((tag) => tag.tag),
					["sim"],
				);

				mkdirSync(oldRoot);
				writeFileSync(join(oldRoot, "b.dat"), "other");
				await storePut(oldRoot, "other", "b.dat");
				rmSync(oldRoot, { recursive: true });
				await rejects(storeAdopt(newRoot, oldKey), /already has a store/u);
			}));
	});

	// Constructed: a scratch home whose settings name one store root and a git checkout whose tracked settings set an id.
	describe("pancode store, as installed", () => {
		it("keys the store by the configured roots and the trusted project id", async () => {
			const scratch = headlessScratch("pancode-store-cli-built-");
			try {
				const root = join(scratch.root, "shared-root");
				writeFileSync(
					join(scratch.configDir, "settings.yaml"),
					`version: 2\nstore:\n  roots:\n    - { name: shared, path: ${JSON.stringify(root)} }\n`,
				);
				const project = join(scratch.root, "project");
				mkdirSync(join(project, ".git"), { recursive: true });
				mkdirSync(join(project, ".pancode"));
				writeFileSync(join(project, ".pancode", "settings.yaml"), "store:\n  projectId: built-proof\n");
				const cli = (...args: string[]) => runCli(args, { env: scratch.env, cwd: project });
				const preview = await cli("config", "trust", "settings", "--json");
				const hash = (JSON.parse(preview.stdout) as { contentHash: string }).contentHash;
				strictEqual((await cli("config", "trust", "settings", "--hash", hash)).code, 0);
				const where = await cli("store", "where", "--json");
				strictEqual(where.code, 0, where.stderr);
				const data = JSON.parse(where.stdout) as {
					projectId: string;
					projectKey: string;
					roots: { name: string; path: string }[];
				};
				strictEqual(data.projectId, "built-proof");
				strictEqual(data.projectKey, storeProjectKeyForId("built-proof"));
				deepStrictEqual(
					data.roots.map((entry) => [entry.name, entry.path]),
					[["shared", root]],
				);
			} finally {
				scratch.cleanup();
			}
		});
	});
});
