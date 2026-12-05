// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	chmodSync,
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
import { dirname, join, relative, resolve } from "node:path";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { ALL_TOOL_NAMES } from "../../src/core/tool-names.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";
import { renderRowConditions, type SessionFacts } from "../../src/lib/fragments/preconditions.js";
import { listDocsCorpus, slugify } from "../../src/tools/context/docs-engine.js";
import { isPackagedPath } from "../build/package-files.js";
import { readmeInstallVersion } from "../release/release-version-policy.mjs";
import { collectFiles, fail, readRoot, root, runProcess } from "./context.js";

export function checkDocumentationLinks(): void {
	const files = [...collectFiles([join(root, "docs")], [".md"]), join(root, "README.md"), join(root, "CONTRIBUTING.md")];
	const packageFiles = (JSON.parse(readRoot("package.json")) as { files: string[] }).files;
	const anchors = new Map<string, Set<string>>();
	const linesWithoutFences = (file: string): string[] => {
		let fence = "";
		return readFileSync(file, "utf8")
			.split(/\r?\n/u)
			.map((line) => {
				const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
				if (marker && (!fence || marker[0] === fence[0])) {
					fence = fence ? "" : marker;
					return "";
				}
				return fence ? "" : line;
			});
	};
	const getAnchors = (file: string): Set<string> => {
		const cached = anchors.get(file);
		if (cached) return cached;
		const found = new Set<string>();
		const counts = new Map<string, number>();
		for (const line of linesWithoutFences(file)) {
			const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line)?.[2];
			if (heading) found.add(slugify(heading.trim(), counts));
		}
		anchors.set(file, found);
		return found;
	};
	for (const file of files) {
		const display = relative(root, file);
		// A packaged doc's relative link must resolve inside the installed package too.
		const packagedDoc = display.startsWith("docs/") && isPackagedPath(display, packageFiles);
		for (const [index, line] of linesWithoutFences(file).entries()) {
			const markdownTargets = [...line.matchAll(/\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\)/gu)].map(
				(match) => match[1] ?? match[2] ?? "",
			);
			const htmlTargets = [...line.matchAll(/\b(?:href|src)="([^"]+)"/gu)].map((match) => match[1] ?? "");
			for (const rawTarget of [...markdownTargets, ...htmlTargets]) {
				const target = rawTarget.replace(/&amp;/gu, "&");
				if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(target)) continue;
				const [pathname, fragment] = target.split("#", 2);
				const resolved = pathname ? resolve(dirname(file), decodeURIComponent(pathname)) : file;
				if (!existsSync(resolved) || !statSync(resolved).isFile()) {
					fail("documentation-links", `${display}:${index + 1}: missing link target ${target}`);
				} else if (packagedDoc && !isPackagedPath(relative(root, resolved), packageFiles)) {
					fail(
						"documentation-links",
						`${display}:${index + 1}: ${target} is not in package.json files; link https://github.com/PanStudio/pancode/blob/main/<path> instead`,
					);
				} else if (fragment && resolved.endsWith(".md") && !getAnchors(resolved).has(decodeURIComponent(fragment))) {
					fail("documentation-links", `${display}:${index + 1}: missing heading anchor ${target}`);
				}
			}
			for (const match of line.matchAll(/`((?:src|tests|scripts|apps)\/[A-Za-z0-9_./*?{}-]+)(?::[^`]*)?`/gu)) {
				const cited = match[1] ?? "";
				if (cited.includes("*")) {
					const prefix = cited.slice(0, cited.indexOf("*")).replace(/\/[^/]*$/u, "");
					if (existsSync(join(root, prefix))) continue;
				} else if (existsSync(join(root, cited))) continue;
				fail("documentation-links", `${display}:${index + 1}: missing cited path ${cited}`);
			}
		}
	}
}

const OPAQUE_SETTINGS_PATHS = new Set([
	"connections",
	"integrations.providerPackages",
	"integrations.externalAgents.entries",
	"fleet.hosts",
	"chat.modelPicker.cycleSet",
	"interface.keybindings",
]);

function leafPaths(value: unknown, prefix = ""): string[] {
	if (prefix.length > 0 && OPAQUE_SETTINGS_PATHS.has(prefix)) return [prefix];
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return prefix.length > 0 ? [prefix] : [];
	}
	const entries = Object.entries(value as Record<string, unknown>);
	if (entries.length === 0) return prefix.length > 0 ? [prefix] : [];
	return entries.flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key));
}

function settingsInventorySection(): string {
	const doc = readRoot("docs/guide/configuration-and-connections.md");
	const start = doc.indexOf("## Settings inventory");
	if (start < 0) {
		throw new Error("docs/guide/configuration-and-connections.md has no ## Settings inventory section");
	}
	const end = doc.indexOf("\n## ", start + 1);
	return doc.slice(start, end === -1 ? undefined : end);
}

export function checkSettingsInventory(): void {
	const section = settingsInventorySection();

	const missing = leafPaths(DEFAULT_SETTINGS).filter((path) => !section.includes(`| \`${path}\` |`));
	if (missing.length > 0) {
		fail(
			"settings-inventory",
			`docs/guide/configuration-and-connections.md has no inventory row for:\n  ${missing.join("\n  ")}`,
		);
	}

	const expectations: ReadonlyArray<readonly [string, string]> = [
		["context.memory.timeoutMs", "`60000`"],
		["context.memory.cadenceToolCalls", "`10`"],
		["safety.limits.chatToolCallsPerTurn", "`60`"],
		["context.compaction.threshold", "`0.8`"],
		["context.compaction.auto", "`true`"],
		["safety.limits.sessionCostUsd", "`5`"],
		["fleet.concurrency", "`auto`"],
		["safety.autonomy", "`default`"],
		["chat.connection", "`null`"],
		["interface.outputDetail", "`standard`"],
	];
	const rowFor = (path: string): string => section.split("\n").find((line) => line.startsWith(`| \`${path}\` |`)) ?? "";
	for (const [path, expected] of expectations) {
		const row = rowFor(path);
		if (row.length === 0) {
			fail("settings-inventory", `no inventory row for ${path}`);
			continue;
		}
		if (!row.includes(expected)) {
			fail("settings-inventory", `${path} should document its default as ${expected}, row reads: ${row}`);
		}
	}

	const rows = section.split("\n").filter((line) => /^\| `[a-z]/.test(line));
	if (rows.length < 40) {
		fail("settings-inventory", `expected the inventory to have at least 40 rows, found ${rows.length}`);
	}
	const vague = rows.filter((row) => !/(immediately|next turn|next session|next dispatch|restart)/.test(row));
	if (vague.length > 0) {
		fail("settings-inventory", `inventory rows with no effect timing:\n  ${vague.join("\n  ")}`);
	}
}

const DOCUMENTED_ENV_FAMILIES: ReadonlyArray<RegExp> = [
	/^PANCODE_WORKER_FAUX(_[A-Z_]+)?$/,
	/^PANCODE_HOOK_BUDGET_[A-Z_]+_MS$/,
];

interface EnvSourceScan {
	pancodeReads: Map<string, string[]>;
	readNames: Set<string>;
	templateKeys: Array<{ prefix: string; suffix: string }>;
}

function scanEnvSources(): EnvSourceScan {
	const pancodeReads = new Map<string, string[]>();
	const readNames = new Set<string>();
	const templateKeys: Array<{ prefix: string; suffix: string }> = [];
	const forward =
		/(?:env(?:\.(PANCODE_[A-Z0-9_]+|NO_COLOR)|\[["'](PANCODE_[A-Z0-9_]+|NO_COLOR)["']\])|(?:const\s+[A-Z0-9_]+_ENV(?:_VAR)?\s*=\s*["'](PANCODE_[A-Z0-9_]+)["']))/g;
	const reverse = /[eE]nv\??\.([A-Z][A-Z0-9_]*)\b|["']([A-Z][A-Z0-9_]*)["']|\$\{?([A-Z][A-Z0-9_]*)\b/g;
	const template = /[eE]nv\[`([A-Z][A-Z0-9_]*)\$\{[^}`]*\}([A-Z0-9_]*)`\]/g;
	const onCommentLine = (source: string, index: number): boolean => {
		const line = source.slice(source.lastIndexOf("\n", index) + 1, index).trimStart();
		return line.startsWith("//") || line.startsWith("*") || line.startsWith("/*");
	};
	for (const file of [
		...collectFiles([join(root, "src")], [".ts", ".mts"]),
		join(root, "scripts/build/build-output.ts"),
	]) {
		const source = readFileSync(file, "utf8");
		const relPath = file.slice(root.length);
		for (const match of source.matchAll(forward)) {
			const name = match[1] ?? match[2] ?? match[3];
			if (name === undefined) continue;
			const sites = pancodeReads.get(name) ?? [];
			if (!sites.includes(relPath)) sites.push(relPath);
			pancodeReads.set(name, sites);
		}
		for (const match of source.matchAll(reverse)) {
			const name = match[1] ?? match[2] ?? match[3];
			if (name !== undefined && !onCommentLine(source, match.index)) readNames.add(name);
		}
		for (const match of source.matchAll(template)) {
			if (!onCommentLine(source, match.index)) templateKeys.push({ prefix: match[1] ?? "", suffix: match[2] ?? "" });
		}
	}
	return { pancodeReads, readNames, templateKeys };
}

export function checkEnvironmentVariableInventory(): void {
	const doc = readRoot("docs/guide/environment-variables.md");
	const scan = scanEnvSources();
	const missing: string[] = [];
	for (const [name, sites] of scan.pancodeReads) {
		if (doc.includes(`\`${name}\``)) continue;
		if (DOCUMENTED_ENV_FAMILIES.some((family) => family.test(name))) continue;
		missing.push(`${name} (read at ${sites.join(", ")})`);
	}
	if (missing.length > 0) {
		fail(
			"environment-variable-inventory",
			`docs/guide/environment-variables.md claims to list every variable src reads, and omits:\n  ${missing.join("\n  ")}`,
		);
	}

	const documented = new Set([...doc.matchAll(/`([A-Z][A-Z0-9_]*)(?:=[^`]*)?`/g)].map((match) => match[1] ?? ""));
	const unread = [...documented].filter(
		(name) =>
			name.length > 0 &&
			!scan.readNames.has(name) &&
			!scan.templateKeys.some(
				({ prefix, suffix }) =>
					name.length > prefix.length + suffix.length && name.startsWith(prefix) && name.endsWith(suffix),
			),
	);
	if (unread.length > 0) {
		fail(
			"environment-variable-inventory",
			`docs/guide/environment-variables.md documents variables no scanned source file reads (as env.NAME, "NAME", or $NAME in generated shell); remove the row or restore the read:\n  ${unread.sort().join("\n  ")}`,
		);
	}

	if (!doc.includes("The render trace takes a path, not `1`")) {
		fail("environment-variable-inventory", "the render trace path-not-toggle exception must be stated");
	}
}

export function checkStateRootInventory(): void {
	const doc = readRoot("docs/architecture/artifact-placement.md");
	const entry =
		/join\((?:pancodeStateDir\(\)|pancodeStatePath\(\)|stateDir|stateRoot|dirs\.state|resolvePancodeDirs\(\)\.state), *"([\w.-]+)"/g;
	const missing = new Map<string, string>();
	for (const file of collectFiles([join(root, "src")], [".ts", ".mts"])) {
		for (const match of readFileSync(file, "utf8").matchAll(entry)) {
			const name = match[1] ?? "";
			if (!doc.includes(name)) missing.set(name, relative(root, file));
		}
	}
	if (missing.size > 0) {
		fail(
			"state-root-inventory",
			`docs/architecture/artifact-placement.md names every state root entry, and omits:\n  ${[...missing]
				.map(([name, file]) => `${name} (written in ${file})`)
				.join("\n  ")}`,
		);
	}
}

function installerBinDir(): string {
	const script = readRoot("scripts/maint/install-local.sh");
	const binDir = script.match(/^bin_dir=.*\$\{PANCODE_BIN_DIR:-(?<fallback>[^}]+)\}/mu)?.groups?.fallback;
	if (!binDir) {
		throw new Error("scripts/maint/install-local.sh no longer has a default bin dir");
	}
	return binDir;
}

function installerExportLine(): string {
	const script = readRoot("scripts/maint/install-local.sh");
	if (!/export PATH="%s:\$PATH"/.test(script)) {
		throw new Error("scripts/maint/install-local.sh no longer prints an export PATH line");
	}
	return `export PATH="${installerBinDir()}:$PATH"`;
}

function readmeBashBlockAfter(marker: string): string[] {
	const readme = readRoot("README.md").split(/\r?\n/);
	const heading = readme.indexOf("## Get started");
	if (heading < 0) throw new Error("README.md has no ## Get started section");
	const anchor = readme.findIndex((line, index) => index > heading && line.startsWith(marker));
	if (anchor <= heading) {
		throw new Error(`the Get started section no longer introduces its steps with ${JSON.stringify(marker)}`);
	}
	const open = readme.indexOf("```bash", anchor);
	if (open <= anchor) {
		throw new Error(`${JSON.stringify(marker)} does not open a shell block`);
	}
	const close = readme.indexOf("```", open + 1);
	if (close <= open) {
		throw new Error(`the shell block after ${JSON.stringify(marker)} is never closed`);
	}
	return readme.slice(open + 1, close);
}

function readmeInstallBlock(): string[] {
	return readmeBashBlockAfter("From source");
}

function readmeNpmBlock(): string[] {
	const readme = readRoot("README.md").split(/\r?\n/);
	for (let open = readme.indexOf("```bash"); open >= 0; open = readme.indexOf("```bash", open + 1)) {
		const close = readme.indexOf("```", open + 1);
		if (close <= open) {
			throw new Error("README.md has a shell block that is never closed");
		}
		const block = readme.slice(open + 1, close);
		if (block.some((line) => line.startsWith("npm install -g"))) return block;
	}
	throw new Error("README.md has no shell block that runs npm install -g");
}

export async function checkReadmeInstallBlock(): Promise<void> {
	const pkg = JSON.parse(readRoot("package.json")) as {
		name: string;
		version: string;
	};

	const npmInstall = readmeNpmBlock().find((line) => line.includes("npm install"));
	if (!npmInstall) {
		fail("readme-install-block", "the npm block no longer installs the package");
	} else if (!npmInstall.includes(pkg.name)) {
		fail("readme-install-block", `the npm block must install ${pkg.name}: ${npmInstall}`);
	}

	const block = readmeInstallBlock();
	const expectedExport = installerExportLine();
	if (!block.includes(expectedExport)) {
		fail(
			"readme-install-block",
			`README install block is missing ${JSON.stringify(expectedExport)}: ${JSON.stringify(block)}`,
		);
	}

	const exportedAt = block.findIndex((line) => line.startsWith("export PATH="));
	const versionAt = block.findIndex((line) => line.includes("--version"));
	if (versionAt < 0) {
		fail("readme-install-block", "the block no longer verifies the install");
	} else if (!(exportedAt < versionAt)) {
		fail("readme-install-block", "the export has to come before the command that resolves through PATH");
	}

	const clone = block.find((line) => line.includes("git clone"));
	const installVersion = readmeInstallVersion({ version: pkg.version, changelog: readRoot("CHANGELOG.md") });
	if (!clone) {
		fail("readme-install-block", "the block no longer clones the repository");
	} else {
		const branch = installVersion === null ? "main" : `v${installVersion}`;
		if (!clone.split(/\s+/).some((part, index, parts) => part === "--branch" && parts[index + 1] === branch))
			fail("readme-install-block", `the clone must pin ${branch}: ${clone}`);
	}

	const verify = block.find((line) => line.includes("--version"));
	if (!verify) {
		fail("readme-install-block", "the block no longer verifies the install");
	} else {
		if (!(verify.includes("/pancode") && !/^pancode --version/u.test(verify.trim()))) {
			fail("readme-install-block", `verification must name the installed launcher by path: ${verify}`);
		}
		const binDir = installerBinDir();
		if (!verify.includes(binDir)) {
			fail("readme-install-block", `verification must be the path the installer links (${binDir}): ${verify}`);
		}
	}

	const readme = readRoot("README.md");
	const section = readme.split(/^## /m).find((part) => part.startsWith("Get started\n")) ?? "";
	if (!section.includes("command -v pancode")) {
		fail("readme-install-block", "the README no longer asks which file the bare name reaches");
	}
	if (/`pancode --version` and\s+`[^`]*\/pancode" --version` agree/u.test(section)) {
		fail(
			"readme-install-block",
			"the README must not treat agreeing versions as proof the bare name resolves to this install",
		);
	}

	const scratch = mkdtempSync(join(tmpdir(), "pancode-install-shadow-"));
	try {
		const shadowDir = join(scratch, "shadow");
		const binDir = join(scratch, "bin");
		mkdirSync(shadowDir);
		mkdirSync(binDir);
		const shadow = join(shadowDir, "pancode");
		writeFileSync(shadow, '#!/bin/sh\necho "pancode 0.0.0-other"\n');
		chmodSync(shadow, 0o755);

		const linked = join(scratch, "linked");
		mkdirSync(linked);
		symlinkSync(resolve(join(root, "scripts/maint/install-local.sh")), join(binDir, "pancode"));
		symlinkSync(join(binDir, "pancode"), join(linked, "pancode"));

		const dryRunArgs = ["scripts/maint/install-local.sh", "--dry-run", "--skip-deps", "--no-build"];
		const [run, sameInstall] = await Promise.all([
			runProcess("bash", dryRunArgs, {
				PATH: `${shadowDir}:${process.env.PATH ?? ""}`,
				PANCODE_BIN_DIR: binDir,
			}),
			runProcess("bash", dryRunArgs, {
				PATH: `${linked}:${process.env.PATH ?? ""}`,
				PANCODE_BIN_DIR: binDir,
			}),
		]);

		if (run.status !== 0) {
			fail("readme-install-block", `install-local.sh --dry-run should succeed: ${run.output}`);
		}
		if (!run.output.includes(`another pancode is on your PATH at ${shadow}`)) {
			fail("readme-install-block", `installer must name the shadowing pancode: ${run.output}`);
		}
		if (!run.output.includes(`check it with: ${shadow} --version`)) {
			fail("readme-install-block", `installer must say how to identify the shadowing pancode: ${run.output}`);
		}

		if (sameInstall.output.includes("another pancode is on your PATH")) {
			fail(
				"readme-install-block",
				"a name that resolves through to this launcher must not be reported as a second installation",
			);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export function checkPromptsDocLinks(): void {
	const table = loadFragments();
	const selfAwareness = table.byId.get("identity.self-awareness");
	if (!selfAwareness) {
		fail("prompts", "identity.self-awareness must be registered");
		return;
	}
	if (!table.byId.get("identity.docs-routing")) fail("prompts", "identity.docs-routing must be registered");
	const lookup = table.byId.get("identity.docs-lookup");
	if (!lookup) {
		fail("prompts", "identity.docs-lookup must be registered");
	} else if (
		!/call gateway\(op="call", capability="pancode_docs", args=\{query: <the question>\}\) before answering and before any workspace search/.test(
			lookup.body,
		)
	) {
		fail(
			"prompts",
			'identity.docs-lookup must direct the model to call gateway(op="call", capability="pancode_docs", args={query: <the question>}) before answering and before any workspace search, not merely note that docs exist',
		);
	}
	const named = [...selfAwareness.body.matchAll(/docs\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.md/g)].map((m) => m[0]);
	for (const docRel of named) {
		if (!existsSync(join(root, docRel))) {
			fail("prompts", `${docRel}, named in identity.self-awareness, must exist in the checkout`);
		}
	}
	const pkg = JSON.parse(readRoot("package.json")) as { files: string[] };
	if (!pkg.files.includes("docs/**/*.md")) {
		fail("prompts", "package.json files must include docs/**/*.md");
	}

	const onDisk = collectFiles([join(root, "docs")], [".md"])
		.map((absolute) => relative(root, absolute).replaceAll("\\", "/"))
		.sort();
	const corpus = listDocsCorpus();
	if (!corpus.ok) {
		fail("prompts", `docs corpus failed to load: ${corpus.message}`);
		return;
	}
	const listed = new Set((corpus.payload as { corpus: { files: string[] } }).corpus.files);
	for (const docRel of onDisk) {
		if (!listed.has(docRel)) {
			fail("prompts", `${docRel} is in the checkout but not in the context(scope="docs") corpus`);
		}
	}
	const onDiskSet = new Set(onDisk);
	for (const docRel of listed) {
		if (docRel.startsWith("docs/") && !onDiskSet.has(docRel)) {
			fail("prompts", `${docRel} is in the context(scope="docs") corpus but not in the Markdown reference tree`);
		}
	}
}

const PROMPT_PRECONDITION_EXEMPTIONS: ReadonlyMap<string, string> = new Map([
	[
		"identity.pancode `read`",
		"the citation rule names where a line number comes from; a tool-less connection cites none",
	],
	["operating.worker `write`", "names where a worker's writes reach; a worker without write reads it as a limit"],
	["operating.worker `edit`", "names where a worker's writes reach; a worker without edit reads it as a limit"],
	["wiki.page `code_nav`", "rendered by the codewiki pipeline, whose page writers always admit code_nav"],
	["wiki.plan `code_nav`", "rendered by the codewiki pipeline, whose planners always admit code_nav"],
]);

export async function checkPromptPreconditions(): Promise<void> {
	const { BUILTIN_SLASH_COMMANDS } = await import("../../src/session-control/slash-commands.js");
	const slashCommands = new Set(BUILTIN_SLASH_COMMANDS.map((entry) => entry.name));
	const tools = new Set<string>(ALL_TOOL_NAMES);
	const facts = (surface: SessionFacts["surface"], without?: string): SessionFacts => ({
		surface,
		capabilities: new Set([...tools].filter((tool) => tool !== without)),
		sandbox: true,
		autonomy: "default",
		terminal: true,
		peers: true,
	});
	const used = new Set<string>();
	for (const fragment of loadFragments().byId.values()) {
		const raw = readFileSync(fragment.path, "utf8");
		const bodyLine = raw.slice(0, raw.length - fragment.body.length).split("\n").length - 1;
		const names = new Map<string, number>();
		fragment.body.split("\n").forEach((line, index) => {
			for (const match of line.matchAll(/`([a-z_]+)`/g)) {
				if (tools.has(match[1] ?? "") && !names.has(`\`${match[1]}\``)) names.set(`\`${match[1]}\``, index + 1);
			}
			for (const match of line.matchAll(/(?:^|[\s("'])\/([a-z][a-z-]*)\b/g)) {
				if (slashCommands.has(match[1] ?? "") && !names.has(`/${match[1]}`)) names.set(`/${match[1]}`, index + 1);
			}
		});
		for (const [name, line] of names) {
			const slash = name.startsWith("/");
			const tool = name.slice(1, slash ? undefined : -1);
			if (slash ? fragment.surfaces?.every((surface) => surface === "attended") : fragment.requires?.includes(tool)) {
				continue;
			}
			const rendered = renderRowConditions(fragment.body, slash ? facts("headless") : facts("attended", tool));
			const stillNamed = slash ? new RegExp(`(?:^|[\\s("'])\\/${tool}\\b`, "m").test(rendered) : rendered.includes(name);
			if (!stillNamed) continue;
			const key = `${fragment.id} ${name}`;
			if (PROMPT_PRECONDITION_EXEMPTIONS.has(key)) {
				used.add(key);
				continue;
			}
			fail(
				"prompt-preconditions",
				`${relative(root, fragment.path)}:${bodyLine + line}: ${name} needs ${slash ? "surfaces: [attended] or an {attended} row" : `requires: [${tool}] or a {${tool}} row`}`,
			);
		}
	}
	for (const key of PROMPT_PRECONDITION_EXEMPTIONS.keys()) {
		if (!used.has(key)) fail("prompt-preconditions", `exemption "${key}" no longer matches; delete it`);
	}
}
