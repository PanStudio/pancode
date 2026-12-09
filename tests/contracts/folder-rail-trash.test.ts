// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it } from "node:test";
import { isWithin, moveToTrash, planTrash, trashRefusal } from "../../src/interactive/folder-rail-ops.js";

it("moves a project into the freedesktop Trash under a free name and refuses what a delete must never reach", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-trash-")));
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

		notStrictEqual(await trashRefusal(realpathSync(homedir()), []), null);
		// A folder holding a rail root goes with it, so it is refused like the root itself.
		notStrictEqual(await trashRefusal(root, [join(root, "work")]), null);
		strictEqual(await trashRefusal(join(root, "work", "other"), [join(root, "work")]), null);

		// Reached through a link, a live folder is still live: every check runs on the real path.
		const live = join(root, "real", "app");
		mkdirSync(live, { recursive: true });
		symlinkSync(join(root, "real"), join(root, "link"));
		const liveIn = (real: string): string | null => (isWithin(live, real) ? "live" : null);
		deepStrictEqual(await planTrash(join(root, "link", "app"), [], liveIn), { ok: false, reason: "live" });
		strictEqual((await planTrash(join(root, "link"), [], liveIn)).ok, false);

		// A repository git cannot read warns instead of reading as clean.
		const broken = join(root, "work", "broken");
		mkdirSync(broken);
		writeFileSync(join(broken, ".git"), "gitdir: ./missing\n");
		const plan = await planTrash(broken, [], () => null);
		ok(plan.ok && plan.warnings.some((warning) => warning.includes("could not check")));
	} finally {
		if (previous === undefined) delete process.env.XDG_DATA_HOME;
		else process.env.XDG_DATA_HOME = previous;
	}
});
