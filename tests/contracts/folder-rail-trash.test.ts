// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it } from "node:test";
import { moveToTrash, trashRefusal } from "../../src/interactive/folder-rail-ops.js";

it("moves a project into the freedesktop Trash under a free name and refuses roots and the home folder", async () => {
	const root = mkdtempSync(join(tmpdir(), "pancode-trash-"));
	const previous = process.env.XDG_DATA_HOME;
	process.env.XDG_DATA_HOME = join(root, "data");
	try {
		const project = join(root, "work", "proj");
		mkdirSync(project, { recursive: true });
		const first = await moveToTrash(project);
		mkdirSync(project);
		const second = await moveToTrash(project);
		strictEqual(basename(first), "proj");
		strictEqual(basename(second), "proj.2");
		ok(!existsSync(project) && existsSync(first) && existsSync(second));
		const info = readFileSync(join(root, "data", "Trash", "info", "proj.2.trashinfo"), "utf8");
		ok(info.startsWith(`[Trash Info]\nPath=${project}\nDeletionDate=`));

		notStrictEqual(trashRefusal(homedir(), []), null);
		notStrictEqual(trashRefusal(join(root, "work"), [join(root, "work")]), null);
		strictEqual(trashRefusal(join(root, "work", "other"), [join(root, "work")]), null);
	} finally {
		if (previous === undefined) delete process.env.XDG_DATA_HOME;
		else process.env.XDG_DATA_HOME = previous;
	}
});
