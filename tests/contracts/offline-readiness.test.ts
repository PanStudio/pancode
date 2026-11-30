// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	hashFileSha256,
	isPythonProjectOfflineReady,
	OFFLINE_READINESS_VERSION,
	offlineMcpLaunchEnv,
	parseUvToolCommand,
	readOfflineReadiness,
	writeOfflineReadiness,
} from "../../src/core/offline-readiness.js";
import { projectPythonLine } from "../../src/core/project-python.js";
import { assessProjectOfflineReadiness, inspectProjectOfflineTargets } from "../../src/domains/prepare/index.js";

function withTempProject(run: (root: string) => void): void {
	const root = mkdtempSync(path.join(tmpdir(), "pancode offline prep "));
	try {
		run(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function makeFakeVenvPython(root: string, platform: NodeJS.Platform = process.platform): void {
	const rel = platform === "win32" ? [".venv", "Scripts", "python.exe"] : [".venv", "bin", "python"];
	mkdirSync(path.join(root, ...rel.slice(0, -1)), { recursive: true });
	writeFileSync(path.join(root, ...rel), "");
}

describe("parseUvToolCommand", () => {
	it("parses uvx, uv tool run, --from, --with and paths with spaces", () => {
		const plain = parseUvToolCommand("uvx", ["mcp-server-motherduck==1.1.1", "--db-path", ":memory:", "--read-write"]);
		ok(plain);
		strictEqual(plain.kind, "uvx");
		strictEqual(plain.spec, "mcp-server-motherduck==1.1.1");
		deepStrictEqual(plain.prefetchArgs, [
			"tool",
			"run",
			"--from",
			"mcp-server-motherduck==1.1.1",
			"python",
			"-c",
			"pass",
		]);

		const fromWith = parseUvToolCommand("C:\\Program Files\\uv\\uv.exe", [
			"tool",
			"run",
			"--from=excel-mcp-server==2.3.7",
			"-w",
			"openpyxl==3.1.5",
			"--python",
			"3.12",
			"excel-mcp-server",
			"stdio",
			"--allow-dir",
			"C:\\Users\\Alice Smith\\My Project",
		]);
		ok(fromWith);
		strictEqual(fromWith.kind, "uv-tool-run");
		strictEqual(fromWith.spec, "excel-mcp-server==2.3.7");
		deepStrictEqual(fromWith.uvFlags, ["-w", "openpyxl==3.1.5", "--python", "3.12"]);
		deepStrictEqual(fromWith.prefetchArgs, [
			"tool",
			"run",
			"--from",
			"excel-mcp-server==2.3.7",
			"-w",
			"openpyxl==3.1.5",
			"--python",
			"3.12",
			"python",
			"-c",
			"pass",
		]);

		// Changing runtime workspace path args must not change specDigest; bumping the version must.
		const sameSpecOtherPath = parseUvToolCommand("uvx", [
			"excel-mcp-server==2.3.7",
			"stdio",
			"--allow-dir",
			"/other/folder with spaces",
		]);
		const sameSpec = parseUvToolCommand("uvx", ["excel-mcp-server==2.3.7", "stdio", "--allow-dir", "/first"]);
		const bumpedSpec = parseUvToolCommand("uvx", ["excel-mcp-server==2.4.0", "stdio", "--allow-dir", "/first"]);
		ok(sameSpecOtherPath && sameSpec && bumpedSpec);
		strictEqual(sameSpecOtherPath.specDigest, sameSpec.specDigest);
		ok(bumpedSpec.specDigest !== sameSpec.specDigest);

		strictEqual(parseUvToolCommand("node", ["server.mjs"]), null);
		strictEqual(parseUvToolCommand("uv", ["run", "python", "app.py"]), null);
		// A value flag's value is never the package to fetch.
		strictEqual(
			parseUvToolCommand("uvx", ["--keyring-provider", "subprocess", "-P", "numpy", "excel-mcp-server==2.3.7"])?.spec,
			"excel-mcp-server==2.3.7",
		);
	});
});

describe("offline readiness record, staleness and doctor assessment", () => {
	it("round-trips the readiness record and detects uv.lock, .python-version, .venv and cache staleness", () => {
		withTempProject((root) => {
			writeFileSync(path.join(root, "pyproject.toml"), '[project]\nname = "demo"\n');
			writeFileSync(path.join(root, "uv.lock"), "version = 1\n");
			writeFileSync(path.join(root, ".python-version"), "3.12\n");
			makeFakeVenvPython(root);
			const cacheDir = path.join(root, "uv cache");
			mkdirSync(cacheDir, { recursive: true });

			// Never prepared before the readiness record exists.
			strictEqual(assessProjectOfflineReadiness(root).status, "never-prepared");

			const lockHash = hashFileSha256(path.join(root, "uv.lock"));
			ok(lockHash);
			writeOfflineReadiness(root, {
				version: OFFLINE_READINESS_VERSION,
				preparedAt: "2026-11-29T21:00:00.000Z",
				platform: process.platform,
				uvCacheDir: cacheDir,
				uvPythonDir: null,
				python: {
					pythonVersion: "3.12",
					uvLockSha256: lockHash,
					pyprojectSha256: hashFileSha256(path.join(root, "pyproject.toml")),
					proved: true,
					networkIsolation: "sandbox",
				},
				mcpServers: [],
			});

			const read = readOfflineReadiness(root);
			strictEqual(read.status, "ok");
			const ready = assessProjectOfflineReadiness(root, { env: { UV_CACHE_DIR: cacheDir } });
			strictEqual(ready.status, "ready");
			strictEqual(isPythonProjectOfflineReady(root, process.platform, { UV_CACHE_DIR: cacheDir }), true);

			// Changing uv.lock makes readiness stale.
			writeFileSync(path.join(root, "uv.lock"), "version = 2\n");
			const staleLock = assessProjectOfflineReadiness(root, { env: { UV_CACHE_DIR: cacheDir } });
			strictEqual(staleLock.status, "stale");
			ok(staleLock.reasons.some((reason) => reason.includes("uv.lock")));
			strictEqual(isPythonProjectOfflineReady(root, process.platform, { UV_CACHE_DIR: cacheDir }), false);

			// Restoring uv.lock and changing UV_CACHE_DIR marks cache stale.
			writeFileSync(path.join(root, "uv.lock"), "version = 1\n");
			const staleCache = assessProjectOfflineReadiness(root, {
				env: { UV_CACHE_DIR: path.join(root, "other-cache") },
			});
			strictEqual(staleCache.status, "stale");
			ok(staleCache.reasons.some((reason) => reason.includes("UV_CACHE_DIR")));
		});
	});

	it("marks an untrusted project MCP server as skipped and detects MCP spec staleness", () => {
		withTempProject((root) => {
			mkdirSync(path.join(root, ".pancode"), { recursive: true });
			writeFileSync(
				path.join(root, ".pancode", "mcp.yaml"),
				[
					"version: 1",
					"servers:",
					"  - id: duckdb",
					"    command: uvx",
					'    args: ["mcp-server-motherduck==1.1.1", "--db-path", ":memory:"]',
					"",
				].join("\n"),
			);
			const targets = inspectProjectOfflineTargets(root);
			strictEqual(targets.mcpServers.length, 0);
			strictEqual(targets.skippedUntrusted.length, 1);
			strictEqual(targets.skippedUntrusted[0]?.id, "duckdb");
			match(targets.skippedUntrusted[0]?.reason ?? "", /pancode mcp trust duckdb/u);

			const parsed = parseUvToolCommand("uvx", ["mcp-server-motherduck==1.0.0", "--db-path", ":memory:"]);
			ok(parsed);
			const cacheDir = path.join(root, "cache");
			mkdirSync(cacheDir, { recursive: true });
			writeOfflineReadiness(root, {
				version: OFFLINE_READINESS_VERSION,
				preparedAt: "2026-11-29T21:00:00.000Z",
				platform: process.platform,
				uvCacheDir: cacheDir,
				uvPythonDir: null,
				python: null,
				mcpServers: [
					{
						id: "duckdb",
						command: "uvx",
						args: ["mcp-server-motherduck==1.0.0", "--db-path", ":memory:"],
						spec: parsed.spec,
						specDigest: parsed.specDigest,
						proved: true,
						networkIsolation: "sandbox",
					},
				],
			});
			const staleMcp = assessProjectOfflineReadiness(root, { env: { UV_CACHE_DIR: cacheDir } });
			strictEqual(staleMcp.status, "stale");
			ok(staleMcp.reasons.some((reason) => reason.includes("duckdb") && reason.includes("1.1.1")));
		});
	});
});

describe("offlineMcpLaunchEnv and projectPythonLine", () => {
	it("injects UV_OFFLINE=1 only when readiness matches specDigest and cache dir, respecting explicit overrides", () => {
		withTempProject((root) => {
			const cacheDir = path.join(root, "uv cache");
			mkdirSync(cacheDir, { recursive: true });
			const args = ["mcp-server-motherduck==1.1.1", "--db-path", ":memory:"];
			const parsed = parseUvToolCommand("uvx", args);
			ok(parsed);
			writeOfflineReadiness(root, {
				version: OFFLINE_READINESS_VERSION,
				preparedAt: "2026-11-29T21:00:00.000Z",
				platform: process.platform,
				uvCacheDir: cacheDir,
				uvPythonDir: null,
				python: null,
				mcpServers: [
					{
						id: "duckdb",
						command: "uvx",
						args,
						spec: parsed.spec,
						specDigest: parsed.specDigest,
						proved: true,
						networkIsolation: "sandbox",
					},
				],
			});

			const matched = offlineMcpLaunchEnv(root, { id: "duckdb", command: "uvx", args }, { UV_CACHE_DIR: cacheDir });
			strictEqual(matched.UV_OFFLINE, "1");
			strictEqual(matched.UV_PYTHON_DOWNLOADS, "never");
			strictEqual(matched.UV_CACHE_DIR, cacheDir);

			// Explicit UV_OFFLINE override in process env suppresses injection.
			const overridden = offlineMcpLaunchEnv(
				root,
				{ id: "duckdb", command: "uvx", args },
				{ UV_CACHE_DIR: cacheDir, UV_OFFLINE: "0" },
			);
			strictEqual(overridden.UV_OFFLINE, undefined);

			// Different UV_CACHE_DIR skips UV_OFFLINE injection so uvx is not forced against an unprepared cache.
			const wrongCache = offlineMcpLaunchEnv(
				root,
				{ id: "duckdb", command: "uvx", args },
				{ UV_CACHE_DIR: path.join(root, "other-cache") },
			);
			strictEqual(wrongCache.UV_OFFLINE, undefined);

			// Spec bump skips UV_OFFLINE injection.
			const bumped = offlineMcpLaunchEnv(
				root,
				{ id: "duckdb", command: "uvx", args: ["mcp-server-motherduck==1.2.0", "--db-path", ":memory:"] },
				{ UV_CACHE_DIR: cacheDir },
			);
			strictEqual(bumped.UV_OFFLINE, undefined);

			// Readiness is this machine's state for this path: the same project copied elsewhere was never prepared.
			const copy = `${root} copy`;
			cpSync(root, copy, { recursive: true });
			try {
				const copied = offlineMcpLaunchEnv(copy, { id: "duckdb", command: "uvx", args }, { UV_CACHE_DIR: cacheDir });
				strictEqual(copied.UV_OFFLINE, undefined);
				strictEqual(readOfflineReadiness(copy).status, "missing");
			} finally {
				rmSync(copy, { recursive: true, force: true });
			}
		});
	});

	it("projectPythonLine emits uv run --offline only when Python readiness is current", () => {
		withTempProject((root) => {
			writeFileSync(path.join(root, "pyproject.toml"), '[project]\nname = "demo"\n');
			writeFileSync(path.join(root, "uv.lock"), "version = 1\n");
			makeFakeVenvPython(root);

			const before = projectPythonLine(root) ?? "";
			match(before, /`uv run python \.\.\.`/u);

			const cacheDir = path.join(root, "cache");
			mkdirSync(cacheDir, { recursive: true });
			const lockHash = hashFileSha256(path.join(root, "uv.lock"));
			ok(lockHash);
			writeOfflineReadiness(root, {
				version: OFFLINE_READINESS_VERSION,
				preparedAt: "2026-11-29T21:00:00.000Z",
				platform: process.platform,
				uvCacheDir: null,
				uvPythonDir: null,
				python: {
					pythonVersion: null,
					uvLockSha256: lockHash,
					pyprojectSha256: hashFileSha256(path.join(root, "pyproject.toml")),
					proved: true,
					networkIsolation: "sandbox",
				},
				mcpServers: [],
			});

			const after = projectPythonLine(root) ?? "";
			match(after, /`uv run --offline python \.\.\.`/u);
		});
	});
});
