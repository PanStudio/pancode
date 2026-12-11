// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Every write to the credentials store is a whole-file rewrite of the parsed
 * view, and there is no backup. So the store must never serialize a view that
 * lost something on the way in.
 *
 * The failure this guards: two keys stored, the file corrupted, `pancode auth
 * list` reporting both as "disconnected" (the same word it uses for never
 * logged in), and the obvious recovery of logging in again taking the file from
 * 211 bytes to 112 with only the new entry left.
 */
import { ok, strictEqual, throws } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { safeResourceWriteAsync } from "../../src/core/safe-resource-write.js";
import { FileAuthStorageBackend } from "../../src/domains/providers/auth/backend-file.js";
import { AuthStorage, AuthStorageDamagedError } from "../../src/domains/providers/auth/storage.js";

describe("contracts/auth storage durability", () => {
	let root: string;
	let path: string;
	const open = (): AuthStorage => new AuthStorage(new FileAuthStorageBackend(path));

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pancode-auth-durability-"));
		path = join(root, "credentials.yaml");
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function storeTwoKeys(): string {
		const storage = open();
		storage.setApiKey("mistral", "sk-not-a-real-key-mistral");
		storage.setApiKey("openai", "sk-not-a-real-key-openai");
		return readFileSync(path, "utf8");
	}

	it("refuses to write over a store that is not valid YAML, and loses no bytes", () => {
		const original = storeTwoKeys();
		writeFileSync(path, `${original}\n\tstray: tab\n`, "utf8");
		const corrupted = readFileSync(path, "utf8");

		const storage = open();
		ok(storage.damageReason()?.includes("not valid YAML"), "the damage is reported, not swallowed");
		strictEqual(storage.listStored().length, 0, "a damaged store reads back as zero credentials");

		throws(
			() => storage.setApiKey("mistral", "sk-not-a-real-key-replacement"),
			AuthStorageDamagedError,
			"logging in again must not be allowed to rewrite the file",
		);
		strictEqual(readFileSync(path, "utf8"), corrupted, "the file on disk is byte-identical after the refusal");
		ok(readFileSync(path, "utf8").includes("sk-not-a-real-key-openai"), "the untouched provider's key survives");
	});

	it("a backed-up overwrite keeps the previous bytes in the backup and lands the new ones", async () => {
		writeFileSync(path, "previous: 1\n", "utf8");
		const result = await safeResourceWriteAsync(path, "next: 2\n", { backup: true });
		ok(result.backupPath, "an existing target is backed up");
		strictEqual(readFileSync(result.backupPath, "utf8"), "previous: 1\n");
		strictEqual(readFileSync(path, "utf8"), "next: 2\n");
	});
});
