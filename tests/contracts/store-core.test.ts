// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	doesNotMatch,
	deepStrictEqual as eq,
	strictEqual as is,
	match,
	notStrictEqual as notIs,
	ok,
	rejects,
	throws,
} from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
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
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, describe, it, test } from "node:test";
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
import { pancodeCachePath, resetXdgCache } from "../../src/core/xdg.js";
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
import { type IsolatedPancodeEnv, isolatePancodeEnv, scratchPancodeEnvVars } from "../harness/scratch-env.js";

let env: IsolatedPancodeEnv;
let wsSeq = 0;
let cachedDeadPid: number | undefined;
const deadPid = (): number => {
	cachedDeadPid ??= spawnSync(process.execPath, ["-e", ""]).pid ?? 0;
	return cachedDeadPid;
};

function ws(seed = false): { root: string; dir: string } {
	const dir = join(env.dir, `case-${++wsSeq}`);
	const root = join(dir, "workspace");
	mkdirSync(root, { recursive: true });
	if (seed) {
		mkdirSync(join(root, "out"), { recursive: true });
		writeFileSync(join(root, "out", "summary.csv"), "a,b\n1,2\n");
	}
	return { root, dir };
}

function trustSettings(root: string, content: string): void {
	mkdirSync(join(root, ".git"), { recursive: true });
	mkdirSync(join(root, ".pancode"), { recursive: true });
	writeFileSync(join(root, ".pancode", "settings.yaml"), content);
	const snapshot = captureProjectSurface(root, "settings");
	if (!snapshot.contentHash) throw new Error("missing project settings hash");
	recordProjectSurfaceTrust(root, "settings", snapshot.contentHash);
}

async function withCwd<T>(dir: string, fn: () => T | Promise<T>): Promise<T> {
	const previous = process.cwd();
	process.chdir(dir);
	try {
		return await fn();
	} finally {
		process.chdir(previous);
	}
}

function withScratchEnv(root: string, fn: () => void): void {
	const homeEnv = scratchPancodeEnvVars(root, { requireHomePrefix: true });
	const previous = new Map(Object.keys(homeEnv).map((key) => [key, process.env[key]]));
	try {
		Object.assign(process.env, homeEnv);
		resetXdgCache();
		fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
		resetXdgCache();
	}
}

before(async () => {
	env = await isolatePancodeEnv("pancode-store-core-");
});

after(async () => {
	provideStoreSettings(null);
	await stopSisterRepositoryRefreshes();
	env.restore();
});

describe("paths", () => {
	test("store names follow the tag and blob rules and every refusal names its rule", () => {
		for (const name of ["sim/run7", "out/summary.parquet"]) {
			is(validateTagName(name), null, name);
			is(validateBlobName(name), null, name);
		}
		for (const [tag, rule] of [
			["/abs", /start with "\/"/u],
			["a//b", /empty segment/u],
			["a/../b", /"\.\." segment/u],
			[".records/x", /must not start with "\."/u],
			["x#1", /may contain only/u],
			["t".repeat(201), /at most 200 bytes/u],
		] as const)
			is(rule.test(validateTagName(tag) ?? ""), true, tag);
		for (const [blob, rule] of [
			["/abs", /start with "\/"/u],
			["a//b", /empty segment/u],
			["a/../b", /"\.\." segment/u],
			["x#1", /other than '#'/u],
			["b".repeat(481), /at most 480 bytes/u],
		] as const)
			is(rule.test(validateBlobName(blob) ?? ""), true, blob);
		is(isRecordsTag(recordsTag("sim")), true);
		notIs(validateTagName(recordsTag("sim")), null);
		is(validateTagName(recordsTag("sim"), { allowRecords: true }), null);
		notIs(validateTagName(recordsTag("../x"), { allowRecords: true }), null);
		is(encodeTagSegment("sim/run7").includes("/"), false);
		is(decodeTagSegment(encodeTagSegment("sim/run7")), "sim/run7");
	});

	test("a linked worktree and its main checkout share one store project key", () => {
		const { dir } = ws();
		const main = join(dir, "repo");
		const linkedGitDir = join(main, ".git", "worktrees", "lane");
		mkdirSync(linkedGitDir, { recursive: true });
		writeFileSync(join(linkedGitDir, "commondir"), "../..\n");
		const worktree = join(dir, "lane");
		mkdirSync(join(worktree, "src"), { recursive: true });
		writeFileSync(join(worktree, ".git"), `gitdir: ${linkedGitDir}\n`);
		is(storeProjectKeyFor(storeProjectRoot(join(worktree, "src"))), storeProjectKeyFor(storeProjectRoot(main)));
		is(storeProjectDir(worktree), storeProjectDir(main));
	});

	test("storeWriteSet and storeWriteTarget predict write paths and ignore reads/malformed calls", () => {
		const { root: cwd } = ws();
		const tag = "sim/run7";
		const project = storeProjectDir(cwd);
		const set = storeWriteSet(cwd, { op: "put", tag, blob: "a.h5", path: "x.h5" });
		is(set[0], storeBlobPath(cwd, tag, "a.h5"));
		for (const expected of [storeTagDir(cwd, recordsTag(tag)), join(project, "project.json"), join(project, "locks")])
			is(set.includes(expected), true, expected);
		is(storeWriteSet(cwd, { op: "get", tag, blob: "a.h5" }).length, 0);
		is(storeWriteTarget(cwd, { op: "create", tag }), storeTagDir(cwd, tag));
		is(
			storeWriteTarget(cwd, { op: "put", tag, blob: "out/a.h5", path: "data/x.h5" }),
			storeBlobPath(cwd, tag, "out/a.h5"),
		);
		is(storeWriteTarget(cwd, { op: "put", tag, path: "data/x.h5" }), storeBlobPath(cwd, tag, "x.h5"));
		is(storeWriteTarget(cwd, { op: "put", tag, blob: "", path: "data/x.h5" }), storeBlobPath(cwd, tag, "x.h5"));
		is(storeWriteTarget(cwd, { op: "note", tag }), storeTagDir(cwd, recordsTag(tag)));
		is(storeWriteTarget(cwd, { op: "remove", tag, blob: "x.h5" }), storeBlobPath(cwd, tag, "x.h5"));
		for (const op of ["tags", "list", "stat", "get", "frobnicate"])
			is(storeWriteTarget(cwd, { op, tag, blob: "x.h5" }), null, op);
		is(storeWriteTarget(cwd, { op: "create", tag: "/abs" }), null);
		is(storeWriteTarget(cwd, { op: "remove", tag }), null);
		const [readRoot] = storeReadRoots(cwd);
		is(storeTagDir(cwd, tag).startsWith(`${readRoot}/`), true);
		is(readRoot?.startsWith(`${storeRoot()}/`), true);
	});

	test("the path predicted for a put that creates its tag on a placed root is the path the put writes", async () => {
		const { root: cwd, dir } = ws();
		const scratch = join(dir, "scratch-root");
		mkdirSync(scratch, { recursive: true });
		writeFileSync(join(cwd, "x.h5"), "bytes\n");
		const primary = { name: "default", path: storeRoot(), durable: true, purge: null };
		provideStoreSettings(() => ({
			roots: [primary, { name: "scratch", path: scratch, durable: true, purge: null }],
			placement: { byTag: {}, byClass: { input: "scratch" } },
		}));
		try {
			await withCwd(cwd, async () => {
				is(storeRootSpecs().length, 2);
				const predicted = storeWriteTarget(cwd, { op: "put", tag: "fresh", path: "x.h5" });
				ok(predicted?.startsWith(`${scratch}/`), String(predicted));
				is(existsSync(predicted ?? ""), false);
				is((await storePut(cwd, "fresh", "x.h5")).createdTag, true);
				ok(existsSync(predicted ?? ""));
				is(existsSync(join(storeProjectDir(cwd), "tags", "fresh")), false);
				is(storeBlobPath(cwd, "fresh", "x.h5"), predicted);
			});
		} finally {
			provideStoreSettings(null);
		}
	});

	test("a tracked store.projectId gives checkouts at different paths one key, and without it the key is the path key", () => {
		const { dir } = ws();
		const checkout = (rel: string, settings: string | null): string => {
			const root = join(dir, rel);
			if (settings !== null) trustSettings(root, settings);
			else mkdirSync(join(root, ".git"), { recursive: true });
			return root;
		};
		const first = checkout("host-a/repo", "store:\n  projectId: shared-proof\n");
		const second = checkout("host-b/elsewhere/repo", "store:\n  projectId: shared-proof\n");
		const plain = checkout("host-a/plain", null);
		is(storeProjectKeyFor(first), storeProjectKeyForId("shared-proof"));
		is(storeProjectKeyFor(second), storeProjectKeyFor(first));
		is(storeProjectDir(second), storeProjectDir(first));
		is(storeProjectKeyFor(plain), storeProjectKey(plain));
		notIs(storeProjectKeyFor(plain), storeProjectKeyFor(first));
	});

	test("validateSettings rejects credentials/fragments in store.s3.endpoint and path characters in store.s3.bucket", () => {
		const check = (s3: Record<string, unknown>) => validateSettings({ store: { backend: "s3", s3 } }).issues;
		for (const endpoint of ["http://user:pass@127.0.0.1:9000", "https://s3.example.com#frag"]) {
			ok(
				check({ endpoint, bucket: "ok", accessKeyId: "k" }).some((i) => i.path === "store.s3.endpoint"),
				endpoint,
			);
		}
		for (const bucket of ["bad/bucket", "..", "has space", "a?b"]) {
			ok(
				check({ endpoint: "https://s3.example.com", bucket, accessKeyId: "k" }).some((i) => i.path === "store.s3.bucket"),
				bucket,
			);
		}
	});
});

describe("records", () => {
	const by = { actor: "main" as const };
	const writeRun = (root: string, runId: string, extra: Record<string, unknown>) => {
		const runDir = join(runRecordsDir(root), runId);
		mkdirSync(runDir, { recursive: true });
		const manifest = JSON.stringify({
			version: 1,
			runId,
			tool: "run_script",
			finishedAt: "2026-11-10T22:00:01.000Z",
			script: { path: "sum.py", sha256: null },
			argv: ["python3", "sum.py"],
			outcome: "succeeded",
			...extra,
		});
		writeFileSync(join(runDir, "run.json"), manifest);
		return { runDir, manifest };
	};
	const putRec = (backend: StoreBackend, root: string, tag: string, blob: string, sha256: string | null = null) =>
		buildPutRecord({
			backend,
			cwd: root,
			tag,
			blob,
			sourceAbs: join(root, blob),
			stat: { bytes: 2, modifiedMs: 5, version: null },
			hash: { sha256 },
			receipt: { backend: "local", key: blob, version: null },
			actor: "main",
		});

	it("gives six concurrent appends for one blob seq 1 to 6 with no gap or duplicate", async () => {
		const backend = await openStoreBackend(ws().root);
		const written = await Promise.all(
			Array.from({ length: 6 }, () => appendRecord(backend, { kind: "note", tag: "sim", blob: "a.dat", producedBy: by })),
		);
		eq(
			written.map((r) => r.seq).sort((a, b) => a - b),
			[1, 2, 3, 4, 5, 6],
		);
		eq((await summarizeRecords(backend, "sim", ["a.dat", "b.dat"])).get("a.dat"), { recorded: true, lastSeq: 6 });
	});

	it("folds history into the current put, its notes and removal, and reports each drift value", async () => {
		const backend = await openStoreBackend(ws().root);
		const identity = { bytes: 1, modifiedMs: 1, sha256: null };
		await appendRecord(backend, { kind: "put", tag: "sim", blob: "x", identity, producedBy: by });
		await appendRecord(backend, { kind: "note", tag: "sim", blob: "x", note: "first", producedBy: by });
		const second = await appendRecord(backend, { kind: "put", tag: "sim", blob: "x", identity, producedBy: by });
		const state = currentState((await readBlobHistory(backend, "sim", "x")).records);
		eq([state.put?.seq, state.notes], [second.seq, []]);
		await appendRecord(backend, { kind: "remove", tag: "sim", blob: "x", identity, producedBy: by });
		const removed = currentState((await readBlobHistory(backend, "sim", "x")).records);
		ok(removed.removed && removed.put === null);
		const put = { identity: { bytes: 2, modifiedMs: 5, sha256: null } } as StoreRecord;
		is(driftOf(put, { bytes: 2, modifiedMs: 5, version: null }), "none");
		is(driftOf(put, { bytes: 3, modifiedMs: 5, version: null }), "changed");
		is(driftOf(put, null), "missing");
		is(driftOf(null, { bytes: 2, modifiedMs: 5, version: null }), "unrecorded");
	});

	it("copies the producing run into the put record, redacts secrets, and matches no run after an edit", async () => {
		const { root } = ws();
		const backend = await openStoreBackend(root);
		writeFileSync(join(root, "in.csv"), "1,2\n");
		writeFileSync(join(root, "out.csv"), "3\n");
		const out = statSync(join(root, "out.csv"));
		const { runDir, manifest } = writeRun(root, "20261109T220000Z-abcdef", {
			script: { path: "sum.py", sha256: sha256Hex("script") },
			argv: ["/usr/bin/python3", "sum.py", "--token", "s3cr3t-value"],
			inputs: [{ path: "in.csv", exists: true, bytes: 4, sha256: sha256Hex("1,2\n") }],
			outputs: [
				{ path: "out.csv", exists: true, status: "created", bytes: 2, mtimeMs: out.mtimeMs, sha256: sha256Hex("3\n") },
			],
		});
		await appendRecord(backend, await putRec(backend, root, "sim", "out.csv", sha256Hex("3\n")));
		rmSync(runDir, { recursive: true });
		const { put } = currentState((await readBlobHistory(backend, "sim", "out.csv")).records);
		eq([put?.generatedBy?.script.path, put?.generatedBy?.matchedBy], ["sum.py", "sha256"]);
		ok(!put?.generatedBy?.argv.join(" ").includes("s3cr3t-value"));
		eq(put?.used, [{ path: "in.csv", bytes: 4, sha256: sha256Hex("1,2\n") }]);
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(runDir, "run.json"), manifest);
		is(findProducingRun(root, "out.csv", { bytes: 2, mtimeMs: out.mtimeMs, sha256: sha256Hex("4\n") }), null);
	});

	it("resolves get-copy symlinks by tag/blob, deduplicates inputs, and ignores deleted or stray cache files", async () => {
		const { root } = ws();
		const backend = await openStoreBackend(root);
		const sha = sha256Hex("h5");
		await backend.getOrCreateTag("inputs");
		writeFileSync(join(root, "source.h5"), "h5");
		await backend.putBlobFromFile("inputs", "sim.h5", join(root, "source.h5"));
		const got = await backend.getBlobAsPath("inputs", "sim.h5");
		eq(await backend.blobRefOfPath(realpathSync(got.path)), { tag: "inputs", blob: "sim.h5" });
		mkdirSync(join(root, "data"));
		symlinkSync(got.path, join(root, "data", "sim.h5"));
		writeFileSync(join(root, "out.json"), "{}");
		const out = statSync(join(root, "out.json"));
		writeRun(root, "20261110T220000Z-abcdef", {
			inputs: [{ path: "data/sim.h5", exists: true, bytes: 2, sha256: null }],
			outputs: [{ path: "out.json", exists: true, status: "created", bytes: 2, mtimeMs: out.mtimeMs }],
		});
		eq((await putRec(backend, root, "results", "out.json")).used, [
			{ tag: "inputs", blob: "sim.h5", bytes: 2, sha256: null },
		]);
		// Second run reads the same blob both as a store ref and through its get copy, plus duplicate notes.txt.
		rmSync(join(runRecordsDir(root), "20261110T220000Z-abcdef"), { recursive: true });
		writeRun(root, "20261110T230000Z-abcdef", {
			inputs: [
				{ path: "inputs:sim.h5", exists: true, bytes: 2, sha256: sha, store: { tag: "inputs", blob: "sim.h5" } },
				{ path: "data/sim.h5", exists: true, bytes: 2, sha256: sha },
				{ path: "notes.txt", exists: true, bytes: 1, sha256: null },
				{ path: "notes.txt", exists: true, bytes: 1, sha256: null },
			],
			outputs: [{ path: "out.json", exists: true, status: "created", bytes: 2, mtimeMs: out.mtimeMs }],
		});
		eq((await putRec(backend, root, "results", "out.json")).used, [
			{ tag: "inputs", blob: "sim.h5", bytes: 2, sha256: sha },
			{ path: "notes.txt", bytes: 1, sha256: null },
		]);
		await backend.delBlob("inputs", "sim.h5");
		is(await backend.blobRefOfPath(realpathSync(got.path)), null);
		const stray = join(dirname(got.path), "stray.h5");
		writeFileSync(stray, "x");
		is(await backend.blobRefOfPath(realpathSync(stray)), null);
	});

	it("reads only the newest records when limited and skips other blobs' directories", async () => {
		const { root } = ws();
		const backend = await openStoreBackend(root);
		for (let n = 0; n < 5; n++)
			await appendRecord(backend, { kind: "note", tag: "sim", blob: "h", note: `n${n}`, producedBy: by });
		const reads: string[] = [];
		const counting: StoreBackend = {
			...backend,
			getRecord: (tag, name) => {
				reads.push(name);
				return backend.getRecord(tag, name);
			},
		};
		eq(
			(await readBlobHistory(counting, "sim", "h", { limit: 2 })).records.map((r) => r.seq),
			[4, 5],
		);
		is(reads.length, 2);
		eq(
			(await readBlobHistory(backend, "sim", "h")).records.map((r) => r.seq),
			[1, 2, 3, 4, 5],
		);
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			await appendRecord(backend, { kind: "note", tag: "sim", blob: "run/h", note: "mine", producedBy: by });
			await appendRecord(backend, { kind: "note", tag: "sim", blob: "other/b", note: "theirs", producedBy: by });
			const other = join(storeTagDir(root, recordsTag("sim")), "blobs", "other");
			chmodSync(other, 0o000);
			try {
				eq(
					(await readBlobHistory(backend, "sim", "run/h")).records.map((r) => r.note),
					["mine"],
				);
			} finally {
				chmodSync(other, 0o700);
			}
		}
	});
});

describe("backend conformance", () => {
	const refusedWith = (reason: string) => (e: unknown) => e instanceof StoreRefusal && e.reason === reason;

	describe("local", () => {
		runStoreBackendConformance("local", openStoreBackend);
	});

	test("local: facts, 0400 cache copy, and aborted put leaves no temp file beside blob or copy", async () => {
		const { root: cwd, dir } = ws();
		const backend = await openStoreBackend(cwd);
		const facts = await backend.facts();
		eq([facts.tiers, facts.blobVersions], [false, false]);
		const source = join(dir, "s");
		writeFileSync(source, "kept");
		await backend.getOrCreateTag("sim/run7");
		is((await backend.putBlobFromFile("sim/run7", "out/b", source)).version, null);
		const got = await backend.getBlobAsPath("sim/run7", "out/b");
		is(got.copied, true);
		is(lstatSync(got.path).mode & 0o777, 0o400);
		is(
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
		writeFileSync(source, "x".repeat(65_536));
		await rejects(backend.putBlobFromFile("sim/run7", "out/b", source, AbortSignal.abort()), refusedWith("io"));
		const afterAbort = await backend.getBlobAsPath("sim/run7", "out/b");
		is(readFileSync(afterAbort.path, "utf8"), "kept");
		eq(readdirSync(join(afterAbort.path, "..")), ["b"]);
		eq(readdirSync(join(storeTagDir(cwd, "sim/run7"), "blobs", "out")), ["b"]);
	});

	test("local: symlinks are skipped in listBlobs and refused in blob parents or escaping tags", async () => {
		const { root: cwd, dir } = ws();
		const backend = await openStoreBackend(cwd);
		await backend.getOrCreateTag("t");
		const source = join(dir, "s");
		writeFileSync(source, "s");
		await backend.putBlobFromFile("t", "a.txt", source);
		const outside = join(dir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "x.txt"), "x");
		symlinkSync(outside, join(storeTagDir(cwd, "t"), "blobs", "link"));
		writeFileSync(join(dir, "y.txt"), "y");
		symlinkSync(join(dir, "y.txt"), join(storeTagDir(cwd, "t"), "blobs", "y.txt"));
		eq(await backend.listBlobs("t", { offset: 0, limit: 10 }), { names: ["a.txt"], hasMore: false });
		eq((await backend.listBlobs("t", { pattern: ".*\\.txt", offset: 0, limit: 10 })).names, ["a.txt"]);
		const emptyOut = join(dir, "empty-out");
		mkdirSync(emptyOut);
		symlinkSync(emptyOut, join(storeTagDir(cwd, "t"), "blobs", "dir"));
		await rejects(backend.putBlobFromFile("t", "dir/x", source), refusedWith("is-link"));
		eq(readdirSync(emptyOut), []);
		const tagsDir = join(storeTagDir(cwd, "t"), "..");
		mkdirSync(join(outside, "evil", "blobs"), { recursive: true });
		writeFileSync(join(outside, "evil", "tag.json"), "{}");
		symlinkSync(join(outside, "evil"), join(tagsDir, "evil"));
		await rejects(backend.putBlobFromFile("evil", "x", source), refusedWith("is-link"));
		await rejects(backend.delTag("evil"), refusedWith("is-link"));
	});

	test("local: *.tmp blobs list, backend temp siblings hide, and nested blob/dir conflicts refuse cleanly", async () => {
		const { root: cwd, dir } = ws();
		const backend = await openStoreBackend(cwd);
		const source = join(dir, "s");
		writeFileSync(source, "s");
		await backend.getOrCreateTag("t");
		await backend.putBlobFromFile("t", "keep.tmp", source);
		writeFileSync(join(storeTagDir(cwd, "t"), ".keep.tmp.123.0123456789ab.tmp"), "in flight");
		eq((await backend.listBlobs("t", { offset: 0, limit: 10 })).names, ["keep.tmp"]);
		await backend.putBlobFromFile("t", "a", source);
		const cleanConflict = (re: RegExp) => (e: unknown) =>
			e instanceof StoreRefusal &&
			e.reason === "exists" &&
			re.test(e.message) &&
			!/E(EXIST|NOTDIR|ISDIR)/u.test(e.message);
		await rejects(backend.putBlobFromFile("t", "a/b", source), cleanConflict(/blob a\b/u));
		await backend.putBlobFromFile("t", "c/d", source);
		await rejects(backend.putBlobFromFile("t", "c", source), cleanConflict(/c\/d/u));
		eq((await backend.listBlobs("t", { offset: 0, limit: 10 })).names, ["a", "c/d", "keep.tmp"]);
		eq(readdirSync(join(storeTagDir(cwd, "t"), "blobs")).sort(), ["a", "c", "keep.tmp"]);
		eq(readdirSync(join(storeTagDir(cwd, "t"), "blobs", "c")), ["d"]);
	});

	test("local: every store directory is 0700 and every file 0600 under umask 022", async () => {
		const umask = process.umask(0o022);
		try {
			const { root: cwd, dir } = ws();
			const backend = await openStoreBackend(cwd);
			const source = join(dir, "s");
			writeFileSync(source, "s");
			await backend.getOrCreateTag("t");
			await backend.setTagXattr("t", "class", "output");
			await backend.putBlobFromFile("t", "out/a.bin", source);
			await backend.putRecordIfAbsent("t/.records", "r#00000001", Buffer.from("argv"));
			const modes: string[] = [];
			const walk = (d: string): void => {
				for (const name of readdirSync(d)) {
					const stat = lstatSync(join(d, name));
					modes.push(`${(stat.mode & 0o777).toString(8)} ${name}`);
					if (stat.isDirectory()) walk(join(d, name));
				}
			};
			walk(storeProjectDir(cwd));
			ok(modes.some((line) => line.endsWith(" a.bin")));
			eq(
				modes.filter((line) => !line.startsWith("700 ") && !line.startsWith("600 ")),
				[],
			);
			is(lstatSync(storeProjectDir(cwd)).mode & 0o777, 0o700);
		} finally {
			process.umask(umask);
		}
	});
});

describe("put identity", () => {
	const WRITERS = 4;
	const writerBytes = (n: number) => `writer ${n}\n`;

	it("each concurrent local put records the bytes it stored", async () => {
		const { root } = ws();
		for (let n = 1; n <= WRITERS; n++) writeFileSync(join(root, `w${n}.txt`), writerBytes(n));
		const results = await Promise.all(
			Array.from({ length: WRITERS }, (_, i) =>
				storePut(root, "results", `w${i + 1}.txt`, {
					blob: "shared.txt",
					note: `writer ${i + 1}`,
					openBackend: openStoreBackend,
				}),
			),
		);
		for (const [i, res] of results.entries()) {
			is(res.identity?.sha256, sha256Hex(writerBytes(i + 1)));
			is(res.bytes, Buffer.byteLength(writerBytes(i + 1)));
		}
		const { records } = await readBlobHistory(await openStoreBackend(root), "results", "shared.txt");
		eq(
			records.map((r) => r.seq),
			[1, 2, 3, 4],
		);
		for (const rec of records) {
			is(rec.kind, "put");
			const n = Number(/^writer (\d+)$/u.exec(rec.note ?? "")?.[1]);
			ok(n >= 1 && n <= WRITERS, `record ${rec.seq} has note ${rec.note}`);
			eq([rec.identity?.bytes, rec.identity?.sha256], [Buffer.byteLength(writerBytes(n)), sha256Hex(writerBytes(n))]);
		}
	});
});

describe("admission", () => {
	let cwd: string;
	let prevCwd: string;

	before(() => {
		cwd = ws().root;
		prevCwd = process.cwd();
		process.chdir(cwd);
	});
	after(() => process.chdir(prevCwd));

	it("classifies each op, names targets, treats replace as destructive, and handles S3 reasons", () => {
		const store = (args: Record<string, unknown>) => classify({ tool: ToolNames.Store, args });
		for (const op of ["tags", "list", "stat", "get", "frobnicate", undefined])
			is(store({ op, tag: "sim", blob: "a.txt" }).actionClass, "read", String(op));
		for (const op of ["create", "put", "note"])
			is(store({ op, tag: "sim", blob: "a.txt", path: "a.txt" }).actionClass, "write", op);
		eq(store({ op: "put", tag: "sim", path: "out/a.txt" }).reasons, [
			`store-write: ${storeBlobPath(cwd, "sim", "a.txt")}`,
		]);
		eq(store({ op: "remove", tag: "sim", blob: "a.txt" }), {
			actionClass: "destructive",
			reasons: ["store-remove: sim:a.txt"],
		});
		eq(store({ op: "remove", tag: "sim", blob: "a.txt", ref: "other:b.txt" }).reasons, ["store-remove: sim:a.txt"]);
		eq(store({ op: "put", tag: "sim", path: "../outside.txt" }).reasons, ["store-put-source-outside-workspace"]);

		const existing = storeBlobPath(cwd, "sim", "a.txt");
		mkdirSync(dirname(existing), { recursive: true });
		writeFileSync(existing, "irreplaceable\n");
		eq(store({ op: "put", tag: "sim", path: "out/a.txt" }), {
			actionClass: "destructive",
			reasons: ["store-replace: sim:a.txt"],
		});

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
			const where = `in s3://lab-store/team/projects/${storeProjectKeyFor(storeProjectRoot(cwd))}/`;
			eq(store({ op: "put", tag: "sim", path: "out/a.txt" }), {
				actionClass: "write",
				reasons: [`store-write: sim:a.txt ${where}`],
			});
			eq(store({ op: "create", tag: "sim" }), { actionClass: "write", reasons: [`store-write: sim ${where}`] });
			eq(store({ op: "note", tag: "sim", blob: "a.txt", note: "ok" }), {
				actionClass: "write",
				reasons: [`store-write: ${recordsTag("sim")} ${where}`],
			});
			eq(storeWriteSet(cwd, { op: "put", tag: "sim", path: "out/a.txt" }), []);
		} finally {
			provideStoreSettings(null);
		}
	});

	it("enforces write roots, tag grants, worker grant-before-write-root, bash cd, and gateway describe", async () => {
		is(
			createSafetyPolicyEngine({ cwd, writeRoots: ["src/"] }).evaluate({
				tool: ToolNames.Store,
				args: { op: "put", tag: "sim", path: "a.txt" },
			}).reasonCode,
			"write-root",
		);
		is(
			createSafetyPolicyEngine({ cwd, writeRoots: [`${dirname(storeBlobPath(cwd, "sim", "a.txt"))}/`] }).evaluate({
				tool: ToolNames.Store,
				args: { op: "put", tag: "sim", path: "a.txt" },
			}).reasonCode,
			"write-root",
		);

		const granted = createSafetyPolicyEngine({ cwd, writeRoots: [`${cwd}/`, ...storeGrantBoundaries(cwd, ["sim"])] });
		for (const args of [
			{ op: "put", tag: "sim", path: "a.txt" },
			{ op: "put", tag: "sim", path: "a.txt", blob: "nested/b.txt" },
			{ op: "note", tag: "sim", blob: "a.txt", note: "checked" },
		])
			notIs(granted.evaluate({ tool: ToolNames.Store, args }).reasonCode, "write-root");
		is(
			granted.evaluate({ tool: ToolNames.Store, args: { op: "put", tag: "other", path: "a.txt" } }).reasonCode,
			"write-root",
		);
		is(
			granted.evaluate({ tool: ToolNames.Store, args: { op: "note", tag: "other", blob: "a.txt", note: "x" } }).reasonCode,
			"write-root",
		);
		is(granted.evaluate({ tool: ToolNames.Store, args: { op: "create", tag: "sim" } }).reasonCode, "write-root");

		writeFileSync(join(cwd, "a.txt"), "result\n");
		const workerReg = createRegistry({
			safety: createWorkerSafety({ cwd, writeRoots: ["src/"] }),
			autonomy: () => "default",
			principal: "worker",
		});
		workerReg.register(createStoreTool({ getCwd: () => cwd, writable: false, grant: { tags: ["fleet"] } }));
		const wVerdict = await workerReg.invoke({ tool: ToolNames.Store, args: { op: "put", tag: "sim", path: "a.txt" } });
		const wText =
			wVerdict.kind === "ok" ? (wVerdict.result.kind === "error" ? wVerdict.result.message : "") : wVerdict.reason;
		match(wText, /no grant for tag 'sim'.*tags: \["sim"\]/u);

		const own = storeProjectDir(cwd);
		const other = storeProjectDir(env.dir);
		mkdirSync(own, { recursive: true });
		mkdirSync(other, { recursive: true });
		const cd = (dir: string) => classify({ tool: "bash", args: { command: `cd ${dir} && ls` } }).reasons;
		ok(!cd(own).some((r) => r.startsWith("bash-cd-outside-workspace")));
		ok(cd(other).some((r) => r.startsWith("bash-cd-outside-workspace")));

		const mainReg = createRegistry({ safety: createWorkerSafety({ cwd }), autonomy: () => "default" });
		mainReg.register(createStoreTool({ getCwd: () => cwd, writable: true }));
		mainReg.register(createGatewayTool({ registry: mainReg }));
		const desc = await mainReg.invoke({ tool: "gateway", args: { op: "describe", capability: "store" } });
		ok(desc.kind === "ok" && desc.result.kind === "ok");
		const authority = (JSON.parse(desc.result.output) as { authority: string[] }).authority.join(" ");
		doesNotMatch(authority, /Read class: runs at every autonomy level/u);
		match(authority, /create, put and note are write class/u);
		match(authority, /remove[^.;]*destructive/u);
		match(authority, /otherwise its store is read-only/u);
	});
});

describe("tag grants", () => {
	function withBulkRoot(dir: string, fn: (bulk: string) => Promise<void>): Promise<void> {
		const bulk = join(dir, "bulk");
		mkdirSync(bulk, { recursive: true });
		mkdirSync(dirname(settingsPath()), { recursive: true });
		writeFileSync(
			settingsPath(),
			`version: 2\nstore:\n  roots:\n    - { name: home, path: ${JSON.stringify(storeRoot())}, durable: true, purge: null }\n    - { name: bulk, path: ${JSON.stringify(bulk)}, durable: true, purge: null }\n  placement:\n    byClass: { output: bulk }\n`,
		);
		provideStoreSettings(() => {
			const { issues, settings } = validateSettingsFile();
			eq(issues, []);
			return settings.store;
		});
		return fn(bulk).finally(() => {
			provideStoreSettings(null);
			rmSync(settingsPath(), { force: true });
		});
	}

	async function sharedProject(dir: string, id: string): Promise<string> {
		const project = join(dir, `shared-${id}`);
		trustSettings(project, `store:\n  projectId: ${id}\n`);
		await (await openStoreBackend(project)).getOrCreateTag("results");
		return project;
	}

	const SSH_HOST: RunHostIdentity = { id: "gpu", kind: "ssh", host: "gpu.example" };
	const SSH_SANDBOX = { available: true, backend: "bwrap" as const, reason: null, network: null };

	it("keeps granted tag scopes inside WORKSPACE_SCOPE across primary and placed bulk roots", async () => {
		const { root, dir } = ws(true);
		await withCwd(root, () => {
			const worker = {
				...WORKSPACE_SCOPE,
				allowedWriteRoots: [`${join(root, "out")}/`, ...storeGrantBoundaries(root, ["results"])],
			};
			is(isSubset(worker, WORKSPACE_SCOPE), true);
			is(storeGrantBoundaries(root, ["results"])[0]?.startsWith(storeProjectDir(root)), true);
			eq(WORKSPACE_SCOPE.allowedWriteRoots, [`${root}/`, `${storeProjectDir(root)}/`]);
		});

		await withBulkRoot(dir, (bulk) =>
			withCwd(root, async () => {
				await createStoreTool({ getCwd: () => root, writable: true }).run({ op: "create", tag: "results" });
				const granted = storeGrantBoundaries(root, ["results"]);
				ok(granted[0]?.startsWith(`${bulk}/`), granted[0]);
				is(
					isSubset({ ...WORKSPACE_SCOPE, allowedWriteRoots: [`${join(root, "out")}/`, ...granted] }, WORKSPACE_SCOPE),
					true,
				);
				is(isSubset({ ...WORKSPACE_SCOPE, allowedWriteRoots: [`${join(bulk, "projects")}/`] }, WORKSPACE_SCOPE), false);

				const request = {
					agentId: "coder",
					task: "put results",
					cwd: root,
					storeTags: ["results"],
				} as unknown as DispatchRequest;
				eq(resolveDispatchPathScope(request).writeBoundaries, []);
				eq(WORKSPACE_SCOPE.allowedWriteRoots, [
					`${root}/`,
					`${storeProjectDir(root)}/`,
					`${join(bulk, "projects", basename(storeProjectDir(root)))}/`,
				]);
				eq(granted, [`${storeTagDir(root, "results")}/`, `${storeTagDir(root, recordsTag("results"))}/`]);
				const reg = createRegistry({
					safety: createWorkerSafety({ cwd: root, writeRoots: resolveDispatchPathScope(request).writeBoundaries }),
					autonomy: () => "default",
					principal: "worker",
				});
				reg.register(
					createStoreTool({ getCwd: () => root, writable: false, grant: { tags: ["results"], dispatchRunId: "run-1" } }),
				);
				const put = await reg.invoke({
					tool: ToolNames.Store,
					args: { op: "put", tag: "results", path: "out/summary.csv" },
				});
				ok(put.kind === "ok" && put.result.kind === "ok", JSON.stringify(put));
				ok(
					existsSync(storeBlobPath(root, "results", "summary.csv")) &&
						storeBlobPath(root, "results", "summary.csv").startsWith(`${bulk}/`),
				);
				const engine = createSafetyPolicyEngine({ cwd: root, writeRoots: [] });
				for (const p of [join(root, "out", "new.txt"), join(storeProjectDir(root), "scratch.txt")]) {
					notIs(engine.evaluate({ tool: ToolNames.Write, args: { path: p, content: "x" } }).reasonCode, "write-root");
				}
			}),
		);
	});

	it("enforces worker tag grants, parses JSON tags, and admits replacing puts via storeAdmissionFacts", async () => {
		const { root } = ws(true);
		const local = await openStoreBackend(root);
		const openBackend = async () => local;
		const main = createStoreTool({ getCwd: () => root, writable: true, openBackend });
		await main.run({ op: "create", tag: "results" });
		await main.run({ op: "create", tag: "other" });

		const worker = createStoreTool({
			getCwd: () => root,
			writable: false,
			grant: { tags: ["results"], dispatchRunId: "run-1" },
			openBackend,
		});
		is((await worker.run({ op: "put", tag: "results", path: "out/summary.csv" })).kind, "ok");
		const refused = await worker.run({ op: "put", tag: "other", path: "out/summary.csv" });
		is(refused.kind, "error");
		match(String((refused as { message?: unknown }).message), /no grant for tag 'other'/);
		const created = await worker.run({ op: "create", tag: "fresh" });
		is(created.kind, "error");
		match(String((created as { message?: unknown }).message), /can read the store but not write/);

		const parsed = dispatchRequestsFromArgs(
			{
				tasks: [
					{ agent: "coder", task: "t", tags: '["fleet"]' },
					{ agent: "coder", task: "u", tags: "fleet" },
					{ agent: "coder", task: "v", tags: ['["fleet", "notes"]'] },
				],
			},
			{ auto: { approvedAuthorities: ["read-only" as const], authorityBasis: "yolo-policy" as const } },
		);
		ok(parsed.ok, JSON.stringify(parsed));
		eq(
			parsed.requests.map((r) => r.storeTags),
			[["fleet"], ["fleet"], ["fleet", "notes"]],
		);

		const put = { op: "put", tag: "other", path: "out/summary.csv" };
		const fresh = await storeAdmissionFacts(put, root, openBackend);
		is(classify({ tool: ToolNames.Store, args: fresh }).actionClass, "write");
		is((await main.run(fresh)).kind, "ok");
		const replacing = await storeAdmissionFacts({ ...put, [STORE_REPLACES_ARG]: false }, root, openBackend);
		is(replacing[STORE_REPLACES_ARG], (await local.statBlob("other", "summary.csv"))?.bytes);
		eq(classify({ tool: ToolNames.Store, args: replacing }), {
			actionClass: "destructive",
			reasons: ["store-replace: other:summary.csv"],
		});
		is((await main.run(replacing)).kind, "ok");
	});

	it("handles parallel writer overlap, grant-only confinement, and overlapping write-root warnings", () => {
		const { root } = ws();
		const store = storeGrantBoundaries(root, ["results"]);
		is(writeRootsOverlap([`${join(root, "a")}/`, ...store], [`${join(root, "b")}/`, ...store]), false);
		is(writeRootsOverlap([`${join(root, "a")}/`], [`${join(root, "a", "x")}/`]), true);

		const specs = [{ id: "coder", capabilityClass: "workspace-edit" }] as never;
		const normalized = normalizeDispatchIntent({ read_roots: ["src/"] }, new Map());
		ok(normalized.ok);
		const base = { agentId: "coder", task: "put results", cwd: root, storeTags: ["results"] };
		const requests = [{ ...base }, { ...base, intent: normalized.intent }] as unknown as DispatchRequest[];
		is(confineGrantOnlyWriters(requests, specs), true);
		eq(requests[0]?.writeRoots, store);
		eq(requests[1]?.intent?.writeRoots, [...store].sort());
		is(isDispatchIntent(requests[1]?.intent), true);
		const mixed = [{ ...base }, { agentId: "coder", task: "edit", cwd: root }] as unknown as DispatchRequest[];
		is(confineGrantOnlyWriters(mixed, specs), false);
		is(mixed[0]?.writeRoots, undefined);

		mkdirSync(join(root, "src", "a"), { recursive: true });
		mkdirSync(join(root, "docs"), { recursive: true });
		const task = (agentId: string, writeRoots: string[]) => ({ agentId, task: "edit", cwd: root, writeRoots });
		const warning = overlappingWriteRootsWarning([task("one", ["src"]), task("two", ["src/a"]), task("three", ["docs"])]);
		ok(warning?.includes(join("workspace", "src")) && warning.includes(join("src", "a")) && !warning.includes("three"));
		match(warning ?? "", /task 1 \(one\) and task 2 \(two\)/u);
		match(
			overlappingWriteRootsWarning([task("one", ["docs"]), task("two", ["docs"])]) ?? "",
			/task 1 \(one\) and task 2 \(two\)/u,
		);
		is(overlappingWriteRootsWarning([task("one", ["src/a"]), task("two", ["docs"])]), null);
	});

	describe("store grants to SSH hosts", () => {
		it("preview, run local-fs refusal, prepareSharedStoreGrant, and host verification", async () => {
			const { root, dir } = ws();
			await (await openStoreBackend(root)).getOrCreateTag("results");
			const shared = await sharedProject(dir, "ssh-proof");
			const bundle = makeDispatchBundle(dispatchStubContext(), {
				previewHost: () => ({ host: SSH_HOST, sandbox: SSH_SANDBOX }),
				resolveHost: () => ({ host: SSH_HOST, sandbox: SSH_SANDBOX }),
				spawnWorker: () => {
					throw new Error("fixture launch reached");
				},
			});
			await bundle.extension.start();
			try {
				const preview = bundle.contract.preview;
				ok(preview);
				const writer = { agentId: "coder", task: "t", executionRole: "builder" as const, storeTags: ["results"] };
				throws(() => preview({ ...writer, cwd: root }), /host 'gpu' is remote.*store\.projectId/u);
				ok(preview({ ...writer, cwd: shared }).checkedAtRun?.some((line) => /checked at run and by the host/u.test(line)));
				await rejects(
					bundle.contract.dispatch({ ...writer, requestOrigin: "internal", cwd: shared }),
					/store root 'default' \(.*\) is on a file system local to this host/u,
				);
			} finally {
				await bundle.extension.stop?.();
			}

			const grant = await prepareSharedStoreGrant(shared, ["results"], () => "unverified", "gpu");
			const key = basename(dirname(dirname(storeTagDir(shared, "results"))));
			eq([grant.projectId, grant.roots.length, grant.roots[0]?.name, grant.projectKey], ["ssh-proof", 1, "default", key]);
			eq(
				grant.tags.map((t) => [t.tag, t.rootId, t.path]),
				[
					["results", grant.roots[0]?.id, `projects/${key}/tags/results`],
					[
						recordsTag("results"),
						grant.roots[0]?.id,
						join("projects", key, "tags", basename(storeTagDir(shared, recordsTag("results")))),
					],
				],
			);

			const mounted = join(dir, "host-mount");
			symlinkSync(storeRoot(), mounted);
			provideStoreSettings(() => ({
				roots: [{ name: "shared", path: mounted, durable: true, purge: null }],
				placement: { byTag: {}, byClass: {} },
			}));
			try {
				const dirs = await verifySharedStoreGrant(shared, grant);
				ok(dirs.length === 2 && dirs.every((d) => d.startsWith(`${mounted}/`)), JSON.stringify(dirs));
				await rejects(verifySharedStoreGrant(shared, { ...grant, projectKey: "0000000000000000" }), /project id/u);
				const unknown = randomUUID();
				const foreign: SharedStoreGrant = {
					...grant,
					roots: [{ id: unknown, name: "default" }],
					tags: grant.tags.map((t) => ({ ...t, rootId: unknown })),
				};
				await rejects(
					verifySharedStoreGrant(shared, foreign),
					new RegExp(`root default id ${unknown} not found on this host`, "u"),
				);
				const elsewhere: SharedStoreGrant = {
					...grant,
					tags: grant.tags.map((t) => (t.tag === "results" ? { ...t, path: t.path.replace(/results$/u, "other") } : t)),
				};
				await rejects(verifySharedStoreGrant(shared, elsewhere), /tag results resolves elsewhere/u);
			} finally {
				provideStoreSettings(null);
			}
		});

		it("the worker spec contract rejects a malformed shared grant and parses a spec without one as before", async () => {
			const { dir } = ws();
			const shared = await sharedProject(dir, "spec-proof");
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
			eq(parseWorkerSpec(spec).storeGrant?.tags, ["results"]);
			is(parseWorkerSpec(spec).storeGrant?.shared, undefined);
			const grant = await prepareSharedStoreGrant(shared, ["results"], () => "unverified", "gpu");
			const withShared = (value: unknown) => ({ ...spec, storeGrant: { ...storeGrant, shared: value } });
			is(parseWorkerSpec(withShared(grant)).storeGrant?.shared?.projectId, "spec-proof");
			const first = grant.tags[0] as SharedStoreGrant["tags"][number];
			for (const malformed of [
				{ ...grant, projectKey: "not-a-key" },
				{ ...grant, roots: [] },
				{ ...grant, tags: [{ ...first, rootId: randomUUID() }] },
				{ ...grant, tags: [{ ...first, path: "/abs/tags/results" }] },
				{ ...grant, tags: [{ ...first, path: "../escape" }] },
			])
				throws(() => parseWorkerSpec(withShared(malformed)), /WorkerSpec\.storeGrant\.shared/u);
		});
	});
});

describe("tool", () => {
	const deadOwner = (key: string, pid: number) =>
		JSON.stringify({ v: 2, key, pid, host: hostname(), token: "old", at: new Date().toISOString() });
	const body = (result: { kind: string; output?: unknown; message?: unknown }): Record<string, unknown> => {
		is(result.kind, "ok", String(result.message ?? ""));
		return JSON.parse(String(result.output).split("\n")[0] ?? "{}") as Record<string, unknown>;
	};

	it("normalizes path aliases, ref, numeric strings, derived_from, and embedded commas", () => {
		const out = prepareStoreArguments({
			op: "put",
			ref: "sim:run.h5",
			file_path: "out/run.h5",
			offset: "5",
			derived_from: "sim:a, sim:b",
		});
		eq(
			[out.tag, out.blob, out.path, out.offset, out.derived_from],
			["sim", "run.h5", "out/run.h5", 5, ["sim:a", "sim:b"]],
		);
		eq(prepareStoreArguments({ op: "put", derived_from: "sim:a,b.csv, sim:c" }).derived_from, ["sim:a,b.csv", "sim:c"]);
	});

	it("runs CRUD, reports read-only cache copy access, refuses unknown class and read-only writes", async () => {
		const { root } = ws(true);
		const tool = createStoreTool({ getCwd: () => root, writable: true });
		const badClass = await tool.run({ op: "create", tag: "results", class: "scratch" });
		is(badClass.kind, "error");
		match(String(badClass.message), /class must be one of/);

		body(await tool.run({ op: "create", tag: "results", description: "run outputs" }));
		is(body(await tool.run({ op: "put", tag: "results", path: "out/summary.csv" })).drift, "none");
		eq(body(await tool.run({ op: "list", tag: "results" })).blobs, [{ blob: "summary.csv", bytes: 8, recorded: true }]);
		is(body(await tool.run({ op: "stat", ref: "results:summary.csv" })).bytes, 8);
		const got = body(await tool.run({ op: "get", ref: "results:summary.csv" }));
		match(String(got.path), /summary\.csv$/);
		is(String(got.path).startsWith(root), false);
		match(String(got.access), /read-only copy of results:summary\.csv/u);
		match(String(got.access), /outside the workspace/u);
		match(String(got.access), /read it there with read, data or run_script/u);
		body(await tool.run({ op: "note", ref: "results:summary.csv", note: "checked" }));
		is(body(await tool.run({ op: "remove", ref: "results:summary.csv" })).removed, true);
		is((await tool.run({ op: "stat", ref: "results:summary.csv" })).kind, "error");

		const ro = createStoreTool({ getCwd: () => root, writable: false });
		for (const op of ["create", "put", "note", "remove"]) {
			const res = await ro.run({ op, tag: "results", blob: "summary.csv", path: "out/summary.csv", note: "x" });
			is(res.kind, "error");
			match(String(res.message), /can read the store but not write/);
		}
		is((await ro.run({ op: "tags" })).kind, "ok");
	});

	it("keeps admission-predicted name across symlink swap, detects same-size/mtime drift, and handles racing puts", async () => {
		const { root } = ws(true);
		const tool = createStoreTool({ getCwd: () => root, writable: true });
		body(await tool.run({ op: "create", tag: "results" }));

		writeFileSync(join(root, "out", "b.dat"), "bytes\n");
		writeFileSync(join(root, "out", "c.bin"), "other\n");
		symlinkSync("b.dat", join(root, "out", "a.txt"));
		const admitted = prepareStoreAdmissionArguments({ op: "put", tag: "results", path: "out/a.txt" }, root);
		const predicted = basename(String(storeWriteTarget(root, admitted)));
		rmSync(join(root, "out", "b.dat"));
		symlinkSync("c.bin", join(root, "out", "b.dat"));
		body(await tool.run(admitted));
		eq(
			(body(await tool.run({ op: "list", tag: "results" })).blobs as Array<{ blob: string }>).map((b) => b.blob),
			[predicted],
		);

		body(await tool.run({ op: "put", tag: "results", path: "out/summary.csv" }));
		// `get` hands out a read-only copy, so edit the stored file itself.
		const live = storeBlobPath(root, "results", "summary.csv");
		// touch -r copies the full-precision mtime, as a copy tool that preserves timestamps would.
		const stamp = join(root, "stamp");
		execFileSync("touch", ["-r", live, stamp]);
		writeFileSync(live, "x,y\n3,4\n");
		execFileSync("touch", ["-r", stamp, live]);
		is(body(await tool.run({ op: "stat", ref: "results:summary.csv" })).drift, "changed");

		const files = Array.from({ length: 4 }, (_, i) => {
			mkdirSync(join(root, `w${i}`));
			writeFileSync(join(root, `w${i}`, "x.bin"), `writer ${i} `.repeat(512 * (i + 1)));
			return `w${i}/x.bin`;
		});
		await Promise.all(files.map((file) => tool.run({ op: "put", tag: "results", path: file })));
		const stat = body(await tool.run({ op: "stat", ref: "results:x.bin" }));
		const bytes = readFileSync(String(body(await tool.run({ op: "get", ref: "results:x.bin" })).path));
		is(stat.drift, "none");
		is((stat.identity as { sha256: string }).sha256, createHash("sha256").update(bytes).digest("hex"));
	});

	it("breaks a dead holder's lock and serializes concurrent dead-lock takeover", async () => {
		const { root } = ws();
		const backend = await openStoreBackend(root);
		const key = "blob\0results\0x.bin";
		const file = join(storeProjectDir(root), "locks", `${storeLockId(key)}.lock`);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, deadOwner(key, deadPid()));
		is(await backend.withLock(key, async () => "ran"), "ran");
		is(existsSync(file), false);

		const raceKey = "blob\0results\0race.bin";
		const raceFile = join(storeProjectDir(root), "locks", `${storeLockId(raceKey)}.lock`);
		let holders = 0;
		let most = 0;
		for (let round = 0; round < 3; round++) {
			writeFileSync(raceFile, deadOwner(raceKey, deadPid()));
			await Promise.all(
				Array.from({ length: 6 }, async (_, i) => {
					await new Promise((r) => setTimeout(r, i % 3));
					await backend.withLock(raceKey, async () => {
						holders++;
						most = Math.max(most, holders);
						await new Promise((r) => setTimeout(r, 1));
						holders--;
					});
				}),
			);
		}
		is(most, 1);
	});
});

describe("cli", () => {
	async function seededPut(root: string, tag: string, file: string) {
		await (await openStoreBackend(root)).getOrCreateTag(tag);
		return cliPut(root, tag, file);
	}

	function plantLocks(root: string, at: string) {
		const dir = join(storeProjectDir(root), "locks");
		mkdirSync(dir, { recursive: true });
		const bootFile = "/proc/sys/kernel/random/boot_id";
		const bootId = existsSync(bootFile) ? readFileSync(bootFile, "utf8").trim() : undefined;
		const keys = { live: "blob:live", dead: "blob:dead", remote: "blob:remote", unreadable: "blob:unreadable" };
		const owner = (key: string, pid: number, host: string) =>
			JSON.stringify({ v: 2, key, pid, host, ...(bootId !== undefined ? { bootId } : {}), token: "0".repeat(16), at });
		writeFileSync(join(dir, `${storeLockId(keys.live)}.lock`), owner(keys.live, process.pid, hostname()));
		writeFileSync(join(dir, `${storeLockId(keys.dead)}.lock`), owner(keys.dead, deadPid(), hostname()));
		writeFileSync(join(dir, `${storeLockId(keys.remote)}.lock`), owner(keys.remote, 4242, "other-node"));
		writeFileSync(join(dir, `${storeLockId(keys.unreadable)}.lock`), "{not json");
		return keys;
	}

	it("verify classifies ok, changed, missing and unrecorded blobs", async () => {
		const { root } = ws();
		for (const name of ["a.dat", "b.dat", "c.dat"]) {
			writeFileSync(join(root, name), `${name} bytes\n`);
			await seededPut(root, "sim", name);
		}
		const backend = await openStoreBackend(root);
		const b = storeBlobPath(root, "sim", "b.dat");
		writeFileSync(b, "B.DAT BYTES\n");
		utimesSync(b, new Date(), new Date(Date.now() + 5000));
		rmSync(storeBlobPath(root, "sim", "c.dat"));
		writeFileSync(join(root, "d.dat"), "dropped\n");
		await backend.putBlobFromFile("sim", "d.dat", join(root, "d.dat"));
		const result = await storeVerify(root, "sim");
		eq(result.counts, { ok: 1, changed: 1, missing: 1, unrecorded: 1 });
		eq(
			result.blobs.map((blob) => [blob.blob, blob.status]),
			[
				["a.dat", "ok"],
				["b.dat", "changed"],
				["c.dat", "missing"],
				["d.dat", "unrecorded"],
			],
		);
	});

	it("put creates missing tag, handles --link and usage, and rm-tag/remove enforce --yes and actor tracking", async () => {
		const { root } = ws();
		const bytes = "linked bytes\n".repeat(64);
		writeFileSync(join(root, "a.dat"), bytes);
		const putRes = await cliPut(root, "fresh", "a.dat", { link: true });
		const backend = await openStoreBackend(root);
		is(putRes.createdTag, true);
		is(await backend.tagExists("fresh"), true);
		const links = (await backend.facts()).links;
		is(putRes.link, links);
		if (links === "copy") is(putRes.link, "copy");
		is(readFileSync(storeBlobPath(root, "fresh", "a.dat"), "utf8"), bytes);
		is(putRes.identity?.sha256, sha256Hex(bytes));
		const usage = await backend.usage("fresh");
		eq(usage.tags, [{ tag: "fresh", root: "default", blobs: 1, bytes: Buffer.byteLength(bytes) }]);
		eq(
			usage.roots.map((r) => [r.name, r.tags, r.blobs, r.bytes]),
			[["default", 1, 1, Buffer.byteLength(bytes)]],
		);

		writeFileSync(join(root, "b.dat"), "b");
		await seededPut(root, "fresh", "b.dat");
		writeFileSync(join(root, "a.dat"), "second\n");
		is(
			(await createStoreTool({ getCwd: () => root, writable: true }).run({ op: "put", tag: "fresh", path: "a.dat" })).kind,
			"ok",
		);
		is((await storeCommandResult(["remove", "fresh:a.dat"], root)).code, 0);
		ok((await backend.statBlob("fresh", "a.dat")) !== null);
		is((await storeCommandResult(["remove", "fresh:a.dat", "--yes"], root)).code, 0);
		is(await backend.statBlob("fresh", "a.dat"), null);
		ok((await backend.statBlob("fresh", "b.dat")) !== null);
		await rejects(storeCommandResult(["remove", "fresh:a.dat"], root), /not in the store/u);
		eq(
			(await readBlobHistory(backend, "fresh", "a.dat")).records.map((r) => [r.kind, r.producedBy?.actor]),
			[
				["put", "standalone"],
				["put", "main"],
				["remove", "standalone"],
			],
		);

		is((await storeCommandResult(["remove-tag", "fresh"], root)).code, 0);
		await rejects(storeCommandResult(["remove-tag", "absent"], root), /no tag named absent/u);
		eq(await storeRemoveTag(root, "fresh", false), { tag: "fresh", blobs: 1, bytes: 1, records: true, deleted: false });
		is((await storeTags(root)).tags.length, 1);
		is((await storeRemoveTag(root, "fresh", true)).deleted, true);
		eq(await backend.listTags(), []);
	});

	it("where, locks, locks break, and adopt manage project identity, locks, and moved repos", async () => {
		const { root } = ws();
		trustSettings(root, "store:\n  projectId: where-proof\n");
		const pathKey = storeProjectKey(storeProjectRoot(root));
		mkdirSync(join(storeRoot(), "projects", pathKey), { recursive: true });
		writeFileSync(join(root, "a.dat"), "data");
		await seededPut(root, "sim", "a.dat");
		const where = await storeWhere(root);
		eq(
			[where.projectId, where.projectKey, where.previousKey, where.roots.length],
			["where-proof", storeProjectKeyForId("where-proof"), pathKey, 1],
		);
		ok(/^[0-9a-f-]{36}$/u.test(where.roots[0]?.id ?? ""), String(where.roots[0]?.id));

		const keys = plantLocks(root, "2026-01-02T03:04:05.000Z");
		const { data } = await storeCommandResult(["locks", "--json"], root);
		const locks = (data as { locks: Array<{ id: string; key: string | null; state: string }> }).locks;
		eq(
			locks.map((l) => [l.state, l.key]).sort(),
			[
				["dead", keys.dead],
				["live", keys.live],
				["remote", keys.remote],
				["unreadable", null],
			].sort(),
		);
		ok(locks.every((l) => l.id.length === 32));
		await rejects(storeCommandResult(["locks", "break", storeLockId(keys.live)], root), /alive on this host/u);
		const dead = storeLockId(keys.dead);
		const lockFile = join(storeProjectDir(root), "locks", `${dead}.lock`);
		const preview = await storeCommandResult(["locks", "break", dead], root);
		is(preview.code, 0);
		ok(preview.text.startsWith("Would remove lock") && existsSync(lockFile));
		is((await storeCommandResult(["locks", "break", dead, "--yes"], root)).code, 0);
		is(existsSync(lockFile), false);
		ok(existsSync(join(storeProjectDir(root), "locks", `${storeLockId(keys.live)}.lock`)));

		const { root: oldRoot, dir } = ws();
		writeFileSync(join(oldRoot, "a.dat"), "data");
		await seededPut(oldRoot, "sim", "a.dat");
		const oldKey = (await storeWhere(oldRoot)).projectKey;
		const newRoot = join(dir, "moved");
		renameSync(oldRoot, newRoot);
		const listed = await storeAdopt(newRoot);
		ok(!listed.adopted && listed.orphans.some((o) => o.key === oldKey));
		ok((await storeAdopt(newRoot, oldKey)).adopted);
		eq(
			(await storeTags(newRoot)).tags.map((t) => t.tag),
			["sim"],
		);
		mkdirSync(oldRoot);
		writeFileSync(join(oldRoot, "b.dat"), "other");
		await seededPut(oldRoot, "other", "b.dat");
		rmSync(oldRoot, { recursive: true });
		await rejects(storeAdopt(newRoot, oldKey), /already has a store/u);
	});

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
				withScratchEnv(scratch.root, () => trustSettings(project, "store:\n  projectId: built-proof\n"));
				const where = await runCli(["store", "where", "--json"], { env: scratch.env, cwd: project });
				is(where.code, 0, where.stderr);
				const data = JSON.parse(where.stdout) as {
					projectId: string;
					projectKey: string;
					roots: { name: string; path: string }[];
				};
				eq([data.projectId, data.projectKey], ["built-proof", storeProjectKeyForId("built-proof")]);
				eq(
					data.roots.map((e) => [e.name, e.path]),
					[["shared", root]],
				);
			} finally {
				scratch.cleanup();
			}
		});
	});
});
