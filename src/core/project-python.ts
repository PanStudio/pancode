// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * The workspace-facts line naming how this project runs Python, or null when the root shows no project environment.
 * A model that is not told reaches for bare `python3`, which lacks the project's packages, then tries `pip install`
 * or a venv in /tmp and hits the egress prompt (kstudent 2026-11-29). At most three stats, no spawn.
 */
export function projectPythonLine(root: string, platform: NodeJS.Platform = process.platform): string | null {
	if (existsSync(join(root, "pyproject.toml")) && existsSync(join(root, "uv.lock")))
		return "Python: a uv project (pyproject.toml and uv.lock). Run Python as `uv run python ...` and its tools as `uv run <tool>` (for example `uv run jupyter nbconvert ...`); bare python3 and pip install miss the project's packages.";
	const segments = platform === "win32" ? [".venv", "Scripts", "python.exe"] : [".venv", "bin", "python"];
	const interpreter = segments.join(platform === "win32" ? "\\" : "/");
	if (existsSync(join(root, ...segments)))
		return `Python: the project's interpreter is \`${interpreter}\`. Run scripts and \`-m\` tools with it; bare python3 and pip install miss the project's packages.`;
	return null;
}
