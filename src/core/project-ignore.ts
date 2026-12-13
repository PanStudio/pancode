// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { withoutRepositoryEnv } from "./internal-git.js";
import { gitExecFileSync } from "./internal-git-run.js";
import { canonicalizeExistingPath } from "./path-canonical.js";
import { repositoryRoot } from "./project-root.js";
import { safeResourceWrite } from "./safe-resource-write.js";

/**
 * What an operator authors under `.pancode/`. An allow-list, so a generated
 * path added later stays out of Git by default, and the file ignores itself, so
 * a project with only generated files shows nothing in `git status`. The rule is
 * anchored as `/*` and never `*`: ripgrep and fd apply parent ignore files to the
 * paths below their search root, so `*` would hide `wiki/` from a reader already
 * inside it, which `/*` cannot match.
 */
export const PROJECT_IGNORE = `# Written by pancode. Generated files stay out of Git; what you author here can be committed.
/*
!/settings.yaml
!/safety.yaml
!/hooks.yaml
!/mcp.yaml
!/verifiers.yaml
!/quality.yaml
!/validation.yaml
!/validation.yml
!/profile.yaml
!/hub.yaml
!/rules/
!/agents/
!/skills/
!/prompts/
!/playbooks/
!/model-catalog.d/
*.local.yaml
`;

const WORKTREES_IGNORE_PATTERNS = new Set([
	"*",
	"/*",
	"**",
	"/**",
	"worktrees",
	"worktrees/",
	"/worktrees",
	"/worktrees/",
	"worktrees/*",
	"/worktrees/*",
	"worktrees/**",
	"/worktrees/**",
]);

function projectIgnoreCoversWorktrees(content: string): boolean {
	let covered = false;
	for (const rawLine of content.split(/\r?\n/u)) {
		const line = rawLine.trimEnd();
		if (line.length === 0 || line.startsWith("#")) continue;
		if (line.startsWith("!")) {
			if (WORKTREES_IGNORE_PATTERNS.has(line.slice(1))) covered = false;
		} else if (WORKTREES_IGNORE_PATTERNS.has(line)) {
			covered = true;
		}
	}
	return covered;
}

/** Checkouts whose info/exclude already carries the worktrees rule in this process; every generated write asks. */
const worktreesExcluded = new Set<string>();

function appendWorktreesExclude(cwd: string): void {
	if (worktreesExcluded.has(cwd)) return;
	const repoRoot = repositoryRoot(cwd);
	if (repoRoot === null) return;
	const rel = relative(repoRoot, canonicalizeExistingPath(resolve(cwd)));
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
	const pattern = rel === "" ? "/.pancode/worktrees/" : `/${rel.split(sep).join("/")}/.pancode/worktrees/`;
	const excludePath = gitExecFileSync(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
		cwd: repoRoot,
		encoding: "utf8",
		env: withoutRepositoryEnv(process.env),
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 5_000,
	}).trim();
	if (excludePath.length === 0) return;
	const current = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
	if (!current.split(/\r?\n/u).includes(pattern))
		safeResourceWrite(
			excludePath,
			`${current}${current.length === 0 || current.endsWith("\n") ? "" : "\n"}${pattern}\n`,
			{ encoding: "utf8" },
		);
	worktreesExcluded.add(cwd);
}

/**
 * Keep generated files under `<cwd>/.pancode/` out of Git without touching the
 * project's own `.gitignore`. Every generated writer calls this, and it never
 * replaces a file the operator may have edited. When an existing
 * `.pancode/.gitignore` does not ignore `worktrees/`, append the worktrees rule
 * to the repository's local `info/exclude` instead of editing a potentially
 * tracked ignore file. A failure only leaves generated files visible to Git,
 * which is no reason to fail the write that asked.
 */
export function ensureProjectIgnore(cwd: string): void {
	const dir = join(cwd, ".pancode");
	const file = join(dir, ".gitignore");
	try {
		if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) return;
		if (existsSync(file)) {
			if (!projectIgnoreCoversWorktrees(readFileSync(file, "utf8"))) appendWorktreesExclude(cwd);
			return;
		}
		safeResourceWrite(file, PROJECT_IGNORE, { encoding: "utf8" });
	} catch {
		// See the doc comment: this is hygiene, and the caller's write still decides the outcome.
	}
}
