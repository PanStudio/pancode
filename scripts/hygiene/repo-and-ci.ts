// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { collectFiles, fail, gitIgnored, root, runProcess } from "./context.js";

export async function checkHubPin(): Promise<void> {
	const result = await runProcess("node", ["--import", "tsx", "scripts/hub/pin-hub.ts", "--check"], {});
	if (result.status !== 0) fail("hub-pin", result.output.trim());
}

export async function checkThirdPartyNotices(): Promise<void> {
	const result = await runProcess("node", ["scripts/build/third-party-notices.mjs", "--check"], {});
	if (result.status !== 0) fail("third-party-notices", result.output.trim());
}

export async function checkLicenseHeaders(): Promise<void> {
	const result = await runProcess("node", ["scripts/maint/license-headers.mjs", "--check"], {});
	if (result.status !== 0) fail("license-headers", result.output.trim());
}

export async function checkRuntimeRegistration(): Promise<void> {
	const drift = (await import("../build/build-runtime-registration.js")).runtimeRegistrationDrift();
	if (drift !== null) fail("runtime-registration", drift);
}

export async function checkSiteDocsSnapshot(): Promise<void> {
	const result = await runProcess("python3", ["site/sync-docs.py", "--check"], {});
	if (result.status !== 0) {
		fail("site-docs-snapshot", `${result.output.trim()}\nrun python3 site/sync-docs.py --worktree and commit the result`);
	}
}

const GITIGNORED_REFERENCE_ROOTS = ["scripts", "src"];
const GITIGNORED_REFERENCE_EXEMPT = (path: string): boolean => path === "dist" || path.startsWith("dist/");

interface GitignoredReferenceHit {
	file: string;
	line: number;
	joinedPath: string;
}

function repoRootAnchors(source: ts.SourceFile): Set<string> {
	const anchors = new Set<string>();
	const visit = (node: ts.Node): void => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer?.getText(source).includes("import.meta.url")
		) {
			anchors.add(node.name.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return anchors;
}

function gitignoredReferenceHits(absolute: string, anchors: Set<string>): GitignoredReferenceHit[] {
	const text = readFileSync(absolute, "utf8");
	const source = ts.createSourceFile(absolute, text, ts.ScriptTarget.ESNext, true);
	const hits: GitignoredReferenceHit[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			["join", "resolve"].includes(node.expression.text)
		) {
			const [first, ...rest] = node.arguments;
			if (first && ts.isIdentifier(first) && anchors.has(first.text) && rest.length > 0) {
				const segments: string[] = [];
				for (const argument of rest) {
					if (ts.isStringLiteral(argument)) segments.push(argument.text);
					else break;
				}
				if (segments.length === rest.length && segments.length > 0) {
					const joinedPath = segments.join("/").replaceAll(/\/+/g, "/");
					hits.push({
						file: relative(root, absolute).replaceAll("\\", "/"),
						line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
						joinedPath,
					});
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return hits;
}

export function checkGitignoredReference(): void {
	const candidates: GitignoredReferenceHit[] = [];
	for (const area of GITIGNORED_REFERENCE_ROOTS) {
		const extensions = area === "scripts" ? [".ts", ".mjs", ".js"] : [".ts"];
		for (const absolute of collectFiles([join(root, area)], extensions)) {
			const text = readFileSync(absolute, "utf8");
			if (!text.includes("import.meta.url")) continue;
			const source = ts.createSourceFile(absolute, text, ts.ScriptTarget.ESNext, true);
			const anchors = repoRootAnchors(source);
			if (anchors.size === 0) continue;
			candidates.push(...gitignoredReferenceHits(absolute, anchors));
		}
	}
	if (candidates.length === 0) return;
	const ignored = gitIgnored(candidates.map((hit) => hit.joinedPath));
	const offenders = candidates.filter(
		(hit) => ignored.has(hit.joinedPath) && !GITIGNORED_REFERENCE_EXEMPT(hit.joinedPath),
	);
	if (offenders.length > 0) {
		fail(
			"gitignored-reference",
			`a gitignored path is joined onto this checkout's own root, so it is absent on a fresh clone:\n  ${offenders
				.map((hit) => `${hit.file}:${hit.line} resolves ${hit.joinedPath}`)
				.join("\n  ")}`,
		);
	}
}

export function checkTrackedIgnored(): void {
	let listed: string;
	try {
		listed = execFileSync("git", ["ls-files", "-z", "--cached", "--ignored", "--exclude-per-directory=.gitignore"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch {
		return;
	}
	const tracked = listed.split("\0").filter((path) => path.length > 0);
	if (tracked.length === 0) return;
	const shown = tracked.slice(0, 20);
	const more = tracked.length > shown.length ? `\n  ...and ${tracked.length - shown.length} more` : "";
	fail(
		"tracked-ignored",
		`${tracked.length} tracked path(s) match .gitignore; run \`git rm --cached\` on them or narrow the rule:\n  ${shown.join("\n  ")}${more}`,
	);
}
