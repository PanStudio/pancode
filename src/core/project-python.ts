// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isPythonProjectOfflineReady } from "./offline-readiness.js";
import { pancodeWorkspaceRoot } from "./project-root.js";

/**
 * The workspace-facts line naming how this project runs Python, or null when neither `cwd` nor its project root
 * shows a project environment. A model that is not told reaches for bare `python3`, which lacks the project's
 * packages, then tries `pip install` or a venv in /tmp and hits the egress prompt (kstudent 2026-11-29). A session
 * started in `labs/d09-pandas/` still finds the classroom's environment through the project root; the interpreter
 * path is given relative to `cwd`, where the workspace facts say relative paths resolve. A few stats, no spawn.
 */
export function projectPythonLine(cwd: string, platform: NodeJS.Platform = process.platform): string | null {
	const start = resolve(cwd);
	const root = pancodeWorkspaceRoot(start);
	const segments = platform === "win32" ? [".venv", "Scripts", "python.exe"] : [".venv", "bin", "python"];
	for (const dir of root === start ? [start] : [start, root]) {
		if (existsSync(join(dir, "pyproject.toml")) && existsSync(join(dir, "uv.lock"))) {
			const offline = isPythonProjectOfflineReady(dir, platform) ? " --offline" : "";
			return `Python: a uv project (pyproject.toml and uv.lock). Run Python as \`uv run${offline} python ...\` and its tools as \`uv run${offline} <tool>\` (for example \`uv run${offline} jupyter nbconvert ...\`); bare python3 and pip install miss the project's packages.`;
		}
		if (existsSync(join(dir, ...segments))) {
			const up = relative(start, dir);
			const interpreter = [...(up === "" ? [] : up.split(/[\\/]/u)), ...segments].join(platform === "win32" ? "\\" : "/");
			return `Python: the project's interpreter is \`${interpreter}\`. Run scripts and \`-m\` tools with it; bare python3 and pip install miss the project's packages.`;
		}
	}
	return null;
}
