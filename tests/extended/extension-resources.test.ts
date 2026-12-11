// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { installExtension, listInstalledExtensions } from "../../src/domains/extensions/state.js";
import { expandPromptTemplateInput, loadPromptTemplates } from "../../src/domains/hub/prompts/loader.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import { importShareArchive, writeShareArchive } from "../../src/domains/share/archive.js";
import { trustProjectPackages } from "../harness/project-trust.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

const roots: string[] = [];
let isolatedEnv: IsolatedPancodeEnv | null = null;

beforeEach(async () => {
	isolatedEnv = await isolatePancodeEnv("pancode-extension-resources-env-");
});

afterEach(() => {
	isolatedEnv?.restore();
	isolatedEnv = null;
});

function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), "pancode-extension-resources-"));
	roots.push(root);
	return root;
}

/** Install into a project and approve it as `config trust extensions` would, returning the entry as it now lists. */
function installTrusted(source: string, project: string, options: { force?: boolean } = {}) {
	const result = installExtension(source, { cwd: project, scope: "project", ...options });
	trustProjectPackages(project, "extensions");
	const extension = result.extension
		? listInstalledExtensions(readServedPlugins, project, { scope: "project", all: true }).find(
				(entry) => entry.id === result.extension?.id,
			)
		: undefined;
	return { ...result, extension };
}

function writeManifest(root: string, id: string, extra = ""): void {
	mkdirSync(root, { recursive: true });
	writeFileSync(
		join(root, "pancode-extension.yaml"),
		[
			`id: ${id}`,
			`name: ${id}`,
			"version: 1.0.0",
			"description: Extension integrity fixture.",
			...(extra ? [extra.trimEnd()] : []),
			"",
		].join("\n"),
	);
}

describe("harness extension package boundary", () => {
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it("leaves an extension's .env out of a share archive and writes the archive owner-only", () => {
		const exporter = scratch();
		const source = scratch();
		writeManifest(source, "env-extension");
		strictEqual(installTrusted(source, exporter).extension?.loadable, true);
		writeFileSync(join(exporter, ".pancode", "extensions", "env-extension", ".env"), "API_KEY=shh\n", "utf8");
		const archivePath = join(scratch(), "env.pancode-share.json");
		const archive = writeShareArchive(archivePath, { cwd: exporter, scope: "project", includeExtensions: true });
		ok(archive.files.length > 0);
		ok(archive.files.every((file) => !file.relativePath.endsWith(".env")));
		if (process.platform !== "win32") strictEqual(statSync(archivePath).mode & 0o777, 0o600);
	});

	it("writes nothing for a share context entry aimed at Git metadata or a prompt that reaches another kind through a link, and imports a prompt under a ..-named folder", () => {
		const craft = (type: string, relativePath: string): string => {
			const bytes = Buffer.from("planted\n");
			const entry = {
				type,
				scope: "project",
				archivePath: relativePath,
				relativePath,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				size: bytes.length,
			};
			const archive = {
				kind: "pancode-share-archive",
				formatVersion: 1,
				manifest: {
					format: "pancode.share.v1",
					pancodeVersion: "0.6.0",
					createdAt: new Date().toISOString(),
					files: [entry],
				},
				files: [{ ...entry, encoding: "base64", data: bytes.toString("base64") }],
			};
			const archivePath = join(scratch(), "planted.pancode-share.json");
			writeFileSync(archivePath, `${JSON.stringify(archive)}\n`, "utf8");
			return archivePath;
		};

		const context = scratch();
		const refusedContext = importShareArchive(craft("project-context", ".git/config"), {
			cwd: context,
			scope: "project",
		});
		ok(refusedContext.diagnostics.some((diagnostic) => diagnostic.type === "error"));
		strictEqual(existsSync(join(context, ".git")), false);

		const linked = scratch();
		mkdirSync(join(linked, ".pancode", "prompts"), { recursive: true });
		mkdirSync(join(linked, ".pancode", "skills"));
		symlinkSync(join(linked, ".pancode", "skills"), join(linked, ".pancode", "prompts", "skills-link"));
		const refusedLink = importShareArchive(craft("prompt", "skills-link/foreign.md"), {
			cwd: linked,
			scope: "project",
		});
		ok(refusedLink.diagnostics.some((diagnostic) => diagnostic.type === "error"));
		strictEqual(existsSync(join(linked, ".pancode", "skills", "foreign.md")), false);

		// A folder whose name only starts with ".." is inside the prompts root.
		const dotted = scratch();
		const imported = importShareArchive(craft("prompt", "..notes/draft.md"), { cwd: dotted, scope: "project" });
		deepStrictEqual(
			imported.diagnostics.filter((diagnostic) => diagnostic.type === "error"),
			[],
		);
		strictEqual(readFileSync(join(dotted, ".pancode", "prompts", "..notes", "draft.md"), "utf8"), "planted\n");
	});

	it("preserves every payload byte after the command delimiter", () => {
		const promptRoot = scratch();
		mkdirSync(join(promptRoot, "research"));
		writeFileSync(
			join(promptRoot, "research", "draft.md"),
			["<invocation_arguments>", "$ARGUMENTS", "</invocation_arguments>", ""].join("\n"),
		);
		const templates = loadPromptTemplates({
			roots: [{ path: promptRoot, scope: "project", source: "plugin:project:research-kit", trusted: true }],
		});
		const payload = ["", "  Exact  spacing.", "", "\t- Keep tabs.", "Trailing spaces.  ", ""].join("\n");
		const expanded = expandPromptTemplateInput(`/research:draft\n${payload}`, templates);
		strictEqual(expanded.expanded, true);
		if (!expanded.expanded) return;
		strictEqual(expanded.text, ["<invocation_arguments>", payload, "</invocation_arguments>"].join("\n"));
		ok(expanded.template.filePath.endsWith(join("research", "draft.md")));
	});
});
