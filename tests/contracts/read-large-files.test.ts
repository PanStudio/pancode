// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { configureGuardrails } from "../../src/core/guardrails.js";
import type { Observation } from "../../src/tools/observation.js";
import { READ_SCAN_CHUNK_BYTES, type ReadFileIdentity, readTool } from "../../src/tools/read.js";
import { isolatePancodeEnvForTest, makeScratchHome, type ScratchHome } from "../harness/scratch-env.js";

beforeEach((t) => isolatePancodeEnvForTest(t, "pancode-read-large-files-env-"));

interface ReadArgs {
	offset?: number;
	limit?: number;
	tail?: number;
	line_numbers?: boolean;
}

function identity(path: string): ReadFileIdentity {
	const stat = statSync(path);
	return { bytes: stat.size, mtimeMs: stat.mtimeMs };
}

async function read(path: string, args: ReadArgs = {}) {
	const result = await readTool.run({ path, ...args });
	ok(result.kind === "ok", result.kind === "error" ? result.message : "ok");
	const observation = result.details?.observation as Observation;
	ok(observation);
	const notice = result.output.indexOf("\n\n[read:");
	const body = notice < 0 ? result.output : result.output.slice(0, notice);
	const file = result.details?.file as ReadFileIdentity;
	return { body, observation, output: result.output, file, details: result.details ?? {} };
}

async function refusal(path: string, args: ReadArgs = {}) {
	const result = await readTool.run({ path, ...args });
	ok(result.kind === "error", result.kind === "ok" ? `unexpected ok result: ${result.output.slice(0, 120)}` : "error");
	return { message: result.message, file: result.details?.file as ReadFileIdentity | undefined };
}

describe("read windowed reader", () => {
	let scratch: ScratchHome;
	beforeEach(() => {
		scratch = makeScratchHome("pancode-read-large-");
		configureGuardrails({ readMaxBytes: 1024 });
	});
	afterEach(() => {
		configureGuardrails(undefined);
		scratch.cleanup();
	});

	it("refuses malformed UTF-8 inside the shown window with the failing byte offset and a hint", async () => {
		const path = join(scratch.dir, "latin1.txt");
		writeFileSync(path, Buffer.concat([Buffer.from("abc\n"), Buffer.from([0xff]), Buffer.from("def\n")]));
		const bad = await refusal(path);
		match(bad.message, /not valid UTF-8 text: byte 0xFF at byte offset 4 of 9B/);
		match(bad.message, /data capability/);
		match(bad.message, /run_script/);
		ok(!bad.message.includes("�"));
		deepStrictEqual(bad.file, identity(path));

		const truncated = join(scratch.dir, "cut.txt");
		writeFileSync(truncated, Buffer.concat([Buffer.from("ok\n"), Buffer.from([0xe2, 0x82])]));
		match((await refusal(truncated)).message, /byte 0xE2 at byte offset 3/);

		const surrogate = join(scratch.dir, "surrogate.txt");
		writeFileSync(surrogate, Buffer.from([0x61, 0xed, 0xa0, 0x80, 0x0a]));
		match((await refusal(surrogate)).message, /byte 0xA0 at byte offset 2/);

		// Bytes outside the shown window are never decoded, so a bad byte far
		// down the file leaves an earlier page readable and refuses the page
		// that would show it, with its absolute offset.
		const far = join(scratch.dir, "far.txt");
		const filler = "x".repeat(3000);
		writeFileSync(far, Buffer.concat([Buffer.from(`first\n${filler}\n`), Buffer.from([0xff]), Buffer.from("\n")]));
		const first = await read(far, { offset: 1, limit: 1 });
		strictEqual(first.body, "first\n");
		match((await refusal(far, { tail: 1 })).message, /byte offset 3007 of/);
		match((await refusal(far, { offset: 3 })).message, /byte offset 3007 of/);
	});

	it("refuses NUL bytes in the first chunk and in the shown window as binary", async () => {
		const path = join(scratch.dir, "binary.dat");
		writeFileSync(path, Buffer.from([0x61, 0x00, 0x62, 0x0a]));
		for (const args of [{}, { tail: 1 }, { offset: 1, limit: 1 }]) {
			const refused = await refusal(path, args);
			match(refused.message, /looks binary: NUL byte at byte offset 1 of 4B/);
			match(refused.message, /run_script/);
			deepStrictEqual(refused.file, identity(path));
		}
		const late = join(scratch.dir, "late-nul.txt");
		const prefix = "y".repeat(READ_SCAN_CHUNK_BYTES + 5000);
		writeFileSync(late, Buffer.concat([Buffer.from(`${prefix}\nclean\n`), Buffer.from([0x00]), Buffer.from("\n")]));
		const clean = await read(late, { offset: 2, limit: 1 });
		strictEqual(clean.body, "clean\n");
		match((await refusal(late, { tail: 1 })).message, new RegExp(`NUL byte at byte offset ${prefix.length + 7} of`));
	});
});
