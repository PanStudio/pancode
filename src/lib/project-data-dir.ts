// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import { canonicalizeExistingPath } from "../core/path-canonical.js";
import { repositoryRoot } from "../core/project-root.js";

/** Resolve `<repo-root-or-workspace>/.pancode/data/<id>` without spawning git. */
export function projectDataDir(workspace: string, id: string): string {
	const home = canonicalizeExistingPath(workspace);
	const root = repositoryRoot(home) ?? home;
	return join(root, ".pancode", "data", id);
}
