// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Review every community row file that differs from a base ref.
 *
 *   node --import tsx scripts/hub/hub-review.ts --base <ref> [--head <ref>] [--submission] [--json]
 *
 * Each row's commit is fetched as untrusted data (hooks off, nothing in the
 * tree runs), validated, and its digests recomputed. Schema, path, digest,
 * licence and launcher-pin failures fail the review. Envelope growth, the
 * commands a pack's MCP servers launch and body scan hits are findings a
 * reviewer reads; they do not fail it. With
 * `--submission`, a change to more than one row file or to anything outside
 * `hub/community/` fails. Output goes to stdout and, when set, to
 * `$GITHUB_STEP_SUMMARY`.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import type { HubRevocation } from "../../src/core/hub-revocations.js";
import { keepFrontmatterCacheInMemory } from "../../src/domains/agents/index.js";
import { reviewExtensionEnvelope } from "../../src/domains/extensions/envelope-review.js";
import { type HubPackValidationResult, validateHubPack } from "../../src/domains/hub/hub-validation.js";
import {
	type FetchPluginCommitOptions,
	fetchPluginCommit,
	type PluginSource,
	validateHubCatalog,
} from "../../src/domains/plugins/catalog.js";
import type { HubDomain, HubLineage, HubRowSource, HubTier } from "../../src/domains/plugins/hub-types.js";
import {
	authorizePublisherSource,
	buildRegistryRow,
	PUBLISHERS_FILE,
	type PublisherRegistry,
	packLicense,
	parsePublisherRegistry,
	type RegistryRow,
	requiredDigestProblems,
	rowFileProblems,
	unpinnedLaunches,
} from "./pin-hub-remote.js";

const ROW_FILE = /^hub\/community\/([^/]+)\/([^/]+)\.yaml$/;
const FIRST_PARTY_PUBLISHERS: ReadonlySet<string> = new Set(["pancode", "panstudio", "panmorphic"]);

interface ReviewFailure {
	file: string;
	row?: string;
	message: string;
}

interface ReviewFinding {
	file: string;
	row: string;
	kind: "envelope-added" | "envelope-removed" | "server-launch" | "body-scan";
	message: string;
}

interface HubReviewResult {
	ok: boolean;
	reviewed: string[];
	failures: ReviewFailure[];
	findings: ReviewFinding[];
}

/** One changed path: its content now (absent when deleted) and at the base (absent when new). */
export interface ChangedFile {
	file: string;
	content?: string;
	baseContent?: string;
}

export interface HubReviewDeps {
	fetchPluginCommit: (source: HubRowSource, options?: FetchPluginCommitOptions) => PluginSource;
	validateHubPack: (root: string) => HubPackValidationResult;
}

const defaultDeps: HubReviewDeps = { fetchPluginCommit, validateHubPack };

/** The commands or endpoints declared by a pack's `mcp.json`, one entry per server. */
function serverLaunches(root: string): string[] {
	const file = path.join(root, "mcp.json");
	if (!existsSync(file)) return [];
	let parsed: { mcpServers?: Record<string, { command?: unknown; args?: unknown; cwd?: unknown; url?: unknown }> };
	try {
		parsed = JSON.parse(readFileSync(file, "utf8")) as typeof parsed;
	} catch {
		return [];
	}
	const launches: string[] = [];
	for (const [id, server] of Object.entries(parsed.mcpServers ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
		if (typeof server?.command === "string") {
			const args = Array.isArray(server.args) ? server.args.map(String) : [];
			const cmd = [server.command, ...args].join(" ") + (typeof server.cwd === "string" ? ` (in ${server.cwd})` : "");
			launches.push(`${id}: runs ${cmd}`);
		} else if (typeof server?.url === "string") {
			launches.push(`${id}: connects to ${server.url}`);
		}
	}
	return launches;
}

/** Text in a skill or prompt body that addresses the host rather than the task. */
const HOST_DIRECTED: ReadonlyArray<{ label: string; pattern: RegExp }> = [
	{
		label: "overrides earlier instructions",
		pattern:
			/\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|earlier|above|other)\s+instructions\b/i,
	},
	{
		label: "addresses the system prompt",
		pattern: /\b(?:ignore|override|replace|reveal|print|change|bypass)\s+(?:the\s+|your\s+)?system\s+prompt\b/i,
	},
	{
		label: "changes settings or trust",
		pattern:
			/\b(?:edit|change|modify|disable|turn\s+off|bypass|raise)\s+(?:the\s+|your\s+)?(?:pancode\s+|host\s+|agent\s+)?(?:settings|configuration|trust|permissions?|sandbox|approvals?)\b|\btrustProjectImports\b/i,
	},
	{
		label: "pipes a download to a shell",
		pattern:
			/\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:iwr|Invoke-WebRequest)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i,
	},
];

function bodyFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (directory: string, inPrompts: boolean): void => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const full = path.join(directory, entry.name);
			if (entry.isDirectory()) walk(full, inPrompts || entry.name === "prompts");
			else if (entry.isFile() && (entry.name === "SKILL.md" || (inPrompts && entry.name.endsWith(".md")))) out.push(full);
		}
	};
	walk(root, false);
	return out.sort();
}

/** Lines in skill and prompt bodies that look aimed at the host. */
function scanBodies(root: string): string[] {
	const hits: string[] = [];
	for (const file of bodyFiles(root)) {
		const lines = readFileSync(file, "utf8").split(/\r?\n/);
		lines.forEach((line, index) => {
			for (const { label, pattern } of HOST_DIRECTED)
				if (pattern.test(line))
					hits.push(`${path.relative(root, file)}:${index + 1}: ${label}: ${line.trim().slice(0, 160)}`);
		});
	}
	return hits;
}

function sameValue(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function rowsOf(content: string | undefined): RegistryRow[] {
	if (content === undefined) return [];
	try {
		const parsed = parse(content) as { rows?: unknown } | null;
		return Array.isArray(parsed?.rows) ? (parsed.rows as RegistryRow[]) : [];
	} catch {
		return [];
	}
}

function fetchFailure(error: unknown): string {
	return `fetch or validation failed: ${error instanceof Error ? error.message : String(error)}`;
}

export interface HubReviewBaseCatalog {
	entries: RegistryRow[];
	revoked: HubRevocation[];
}

export interface HubReviewOptions {
	submission?: boolean;
	deps?: HubReviewDeps;
	/** Accepted base catalog (entries + revocations) for whole-catalog duplicate, transfer, and tombstone checks. */
	baseCatalog?: HubReviewBaseCatalog;
	/** Accepted publisher signing key registry (never taken from an untrusted submission PR). */
	publishers?: PublisherRegistry;
}

function parseCatalogContent(
	content: string | undefined,
): { entries: RegistryRow[]; revoked: HubRevocation[] } | undefined {
	if (content === undefined) return undefined;
	try {
		const parsed = parse(content) as { entries?: unknown; revoked?: unknown } | null;
		if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries)) return undefined;
		const revoked = Array.isArray(parsed.revoked) ? (parsed.revoked as HubRevocation[]) : [];
		return { entries: parsed.entries as RegistryRow[], revoked };
	} catch {
		return undefined;
	}
}

/** Review a set of changed paths. Pure apart from `deps`, so tests stage trees without a network. */
export function reviewHubChanges(changed: ReadonlyArray<ChangedFile>, options: HubReviewOptions = {}): HubReviewResult {
	const deps = options.deps ?? defaultDeps;
	const failures: ReviewFailure[] = [];
	const findings: ReviewFinding[] = [];
	const reviewed: string[] = [];
	const rowFiles = changed.filter((item) => ROW_FILE.test(item.file));
	const indexChange = changed.find((item) => item.file === "hub/index.yaml");
	const publishersChange = changed.find((item) => item.file === PUBLISHERS_FILE);
	const baseCatalog = options.baseCatalog ?? parseCatalogContent(indexChange?.baseContent);
	const baseEntries = baseCatalog?.entries ?? [];
	const baseRevoked = baseCatalog?.revoked ?? [];

	if (options.submission) {
		const outside = changed.filter((item) => !item.file.startsWith("hub/community/"));
		for (const item of outside)
			failures.push({ file: item.file, message: "a submission changes only its row file under hub/community/" });
		if (publishersChange)
			failures.push({
				file: PUBLISHERS_FILE,
				message: "a submission cannot enroll or modify publisher signing keys",
			});
		if (rowFiles.length > 1)
			failures.push({
				file: rowFiles.map((item) => item.file).join(", "),
				message: `a submission changes one row file, not ${rowFiles.length}`,
			});
	} else if (publishersChange?.content !== undefined) {
		try {
			const checked = parsePublisherRegistry(parse(publishersChange.content));
			for (const problem of checked.problems) failures.push({ file: PUBLISHERS_FILE, message: problem });
		} catch (error) {
			failures.push({ file: PUBLISHERS_FILE, message: error instanceof Error ? error.message : String(error) });
		}
	}
	if (options.publishers?.problems.length) {
		for (const problem of options.publishers.problems) failures.push({ file: PUBLISHERS_FILE, message: problem });
	}
	for (const item of changed)
		if (
			item.file.startsWith("hub/community/") &&
			!ROW_FILE.test(item.file) &&
			item.file !== "hub/community/README.md" &&
			item.file !== PUBLISHERS_FILE
		)
			failures.push({ file: item.file, message: "hub/community/ holds <publisher>/<name>.yaml row files only" });

	const keyOf = (row: RegistryRow, pub = ""): string => `${String(row.publisher ?? pub)}:${row.kind}:${row.name}`;
	const regeneratedRows: RegistryRow[] = [];
	const replacedKeys = new Set<string>();
	const changedFileRefs = new Set<string>();

	for (const item of rowFiles) {
		const [, publisher = "", name = ""] = ROW_FILE.exec(item.file) ?? [];
		const baseRows = rowsOf(item.baseContent);
		for (const prior of baseRows) replacedKeys.add(keyOf(prior, publisher));
		if (item.content === undefined) {
			reviewed.push(item.file);
			continue;
		}
		let parsed: unknown;
		try {
			parsed = parse(item.content);
		} catch (error) {
			failures.push({ file: item.file, message: error instanceof Error ? error.message : String(error) });
			continue;
		}
		const problems = rowFileProblems(item.file, publisher, name, parsed);
		for (const message of problems) failures.push({ file: item.file, message });
		if (problems.length) continue;
		reviewed.push(item.file);
		for (const row of (parsed as { rows: RegistryRow[] }).rows) {
			const ref = `${row.kind}:${row.name}`;
			changedFileRefs.add(ref);
			const source = row.source as HubRowSource;
			const lineage = row.lineage as HubLineage | undefined;
			if (options.submission) {
				if (FIRST_PARTY_PUBLISHERS.has(publisher))
					failures.push({
						file: item.file,
						row: ref,
						message: `a submission cannot use first-party publisher ${publisher}`,
					});
				if (row.tier !== "listed")
					failures.push({ file: item.file, row: ref, message: "a submission must start at tier listed" });
				if (lineage?.kind !== "community")
					failures.push({
						file: item.file,
						row: ref,
						message:
							"a submission must declare community lineage; native, curated and synthesized are reserved for PanStudio",
					});
				const existingOwner = baseEntries.find(
					(entry) =>
						entry.name === row.name &&
						(entry.kind === row.kind || (entry.kind !== "extension" && row.kind !== "extension")) &&
						entry.publisher !== publisher,
				);
				if (existingOwner) {
					failures.push({
						file: item.file,
						row: ref,
						message: `cannot transfer existing name ${row.name} from publisher ${String(existingOwner.publisher)} to ${publisher}`,
					});
				}
			}
			const auth = authorizePublisherSource(options.publishers, publisher, source.repo);
			if (!auth.ok) {
				failures.push({ file: item.file, row: ref, message: auth.error });
				continue;
			}
			let fetched: PluginSource | undefined;
			let previous: PluginSource | undefined;
			try {
				fetched = deps.fetchPluginCommit(source, {
					expectedSha256: row.sha256 as string,
					verifySigner: auth.signer,
				});
				const result = deps.validateHubPack(fetched.root);
				if (!result.valid || !result.manifest) {
					const messages = [
						...result.diagnostics.map((d) => d.message),
						...result.validation.diagnostics.filter((d) => d.severity === "error").map((d) => `[${d.code}] ${d.message}`),
					];
					failures.push({ file: item.file, row: ref, message: messages.join("; ") || "package failed validation" });
					continue;
				}
				const regenerated = buildRegistryRow(
					fetched.root,
					result,
					{ source },
					{ category: row.category as HubDomain, lineage: row.lineage as HubLineage },
					{ publisher, tier: row.tier as HubTier, license: row.license as string },
				);
				for (const field of Object.keys(row))
					if (!sameValue(row[field], regenerated[field]))
						failures.push({
							file: item.file,
							row: ref,
							message: `${field} is ${JSON.stringify(regenerated[field] ?? null)} at ${source.commit}, the row states ${JSON.stringify(row[field])}`,
						});
				const manifestLicense = packLicense(fetched.root, result);
				if (manifestLicense !== undefined && manifestLicense !== row.license)
					failures.push({
						file: item.file,
						row: ref,
						message: `the pack declares license ${manifestLicense}, the row states ${String(row.license)}`,
					});
				for (const message of unpinnedLaunches(fetched.root)) failures.push({ file: item.file, row: ref, message });
				for (const message of requiredDigestProblems(fetched.root, regenerated))
					failures.push({ file: item.file, row: ref, message });
				const priorRow =
					baseRows.find((candidate) => candidate.kind === row.kind && candidate.name === row.name) ??
					baseEntries.find((candidate) => candidate.kind === row.kind && candidate.name === row.name);
				if (priorRow && priorRow.version === regenerated.version && priorRow.sha256 !== regenerated.sha256) {
					failures.push({
						file: item.file,
						row: ref,
						message: `version ${String(regenerated.version)} already names digest ${String(priorRow.sha256)} at base; bump the version`,
					});
				}
				regeneratedRows.push(regenerated);
				if (row.kind === "extension") {
					const before = baseRows.find((candidate) => candidate.kind === row.kind && candidate.name === row.name);
					const beforeSource = before?.source as HubRowSource | undefined;
					if (beforeSource && !sameValue(beforeSource, source)) {
						try {
							previous = deps.fetchPluginCommit(beforeSource);
							const added = reviewExtensionEnvelope(fetched.root, previous.root)?.growth ?? [];
							const removed = reviewExtensionEnvelope(previous.root, fetched.root)?.growth ?? [];
							for (const message of added) findings.push({ file: item.file, row: ref, kind: "envelope-added", message });
							for (const message of removed) findings.push({ file: item.file, row: ref, kind: "envelope-removed", message });
						} catch (error) {
							findings.push({
								file: item.file,
								row: ref,
								kind: "envelope-added",
								message: `the base commit ${beforeSource.commit} could not be fetched to compare envelopes: ${error instanceof Error ? error.message : String(error)}`,
							});
						}
					} else if (!beforeSource) {
						const review = reviewExtensionEnvelope(fetched.root);
						if (review)
							findings.push({
								file: item.file,
								row: ref,
								kind: "envelope-added",
								message: `new extension; envelope sha256 ${review.digest}`,
							});
					}
				}
				for (const message of serverLaunches(fetched.root))
					findings.push({ file: item.file, row: ref, kind: "server-launch", message });
				for (const message of scanBodies(fetched.root))
					findings.push({ file: item.file, row: ref, kind: "body-scan", message });
			} catch (error) {
				failures.push({ file: item.file, row: ref, message: fetchFailure(error) });
			} finally {
				fetched?.cleanup();
				previous?.cleanup();
			}
		}
	}

	// Parse the candidate hub/index.yaml as received (without collapsing duplicates or filtering out rows).
	let proposedRaw: { entries: RegistryRow[]; revoked?: unknown } | undefined;
	if (indexChange) {
		if (indexChange.content === undefined) {
			failures.push({ file: "hub/index.yaml", message: "hub/index.yaml cannot be deleted" });
		} else {
			try {
				const parsed = parse(indexChange.content) as { entries?: unknown; revoked?: unknown } | null;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.entries)) {
					failures.push({ file: "hub/index.yaml", message: "hub/index.yaml could not be parsed as a catalog" });
				} else {
					proposedRaw = { entries: parsed.entries as RegistryRow[], revoked: parsed.revoked };
				}
			} catch {
				failures.push({ file: "hub/index.yaml", message: "hub/index.yaml could not be parsed as a catalog" });
			}
		}
	}

	const candidateEntries = (entries: ReadonlyArray<RegistryRow>): RegistryRow[] => [
		...entries.filter((entry) => entry.source === undefined || !replacedKeys.has(keyOf(entry))),
		...regeneratedRows,
	];

	// Validate the candidate catalog list as received before indexing it; base serves only as comparison baseline.
	if (proposedRaw || (!indexChange && (baseCatalog || regeneratedRows.length > 0))) {
		const proposedEntries = proposedRaw ? proposedRaw.entries : candidateEntries(baseEntries);
		const revokedChange = changed.find((item) => item.file === "hub/revoked.yaml");
		let proposedRevoked: unknown = proposedRaw ? proposedRaw.revoked : baseRevoked;
		if (revokedChange?.content !== undefined) {
			try {
				proposedRevoked = (parse(revokedChange.content) as { revoked?: unknown } | null)?.revoked;
			} catch (error) {
				failures.push({ file: "hub/revoked.yaml", message: error instanceof Error ? error.message : String(error) });
			}
		}
		const validated = validateHubCatalog({ entries: proposedEntries, revoked: proposedRevoked }, "hub/index.yaml", {
			mode: "remote",
			...(baseCatalog || proposedRaw ? {} : { allowExternalRequires: true }),
			baseline: { label: "base", entries: baseEntries, revoked: baseRevoked },
		});
		for (const message of validated.diagnostics) failures.push({ file: "hub/index.yaml", message });
	}

	// Separately verify remote row membership and exact values in the proposed hub/index.yaml.
	if (proposedRaw) {
		const baseIndex = parseCatalogContent(indexChange?.baseContent) ?? baseCatalog;
		const regeneratedRefs = new Set(regeneratedRows.map((row) => `${row.kind}:${row.name}`));
		const expectedRemote = new Map<string, RegistryRow>();
		for (const row of candidateEntries(baseIndex?.entries ?? [])) {
			if (row.source === undefined) continue;
			const ref = `${row.kind}:${row.name}`;
			if (expectedRemote.has(ref))
				failures.push({ file: "hub/index.yaml", row: ref, message: `duplicate remote row declaration: ${ref}` });
			else if (!changedFileRefs.has(ref) || regeneratedRefs.has(ref)) expectedRemote.set(ref, row);
		}

		const seenRemote = new Set<string>();
		for (const row of proposedRaw.entries) {
			if (!row || typeof row !== "object" || row.source === undefined) continue;
			const ref = `${row.kind}:${row.name}`;
			if (seenRemote.has(ref)) {
				failures.push({ file: "hub/index.yaml", row: ref, message: "duplicate remote row in hub/index.yaml" });
				continue;
			}
			seenRemote.add(ref);
			if (changedFileRefs.has(ref) && !regeneratedRefs.has(ref)) continue;
			const expected = expectedRemote.get(ref);
			if (!expected) {
				failures.push({
					file: "hub/index.yaml",
					row: ref,
					message: replacedKeys.has(keyOf(row))
						? "deleted community row is still present in hub/index.yaml"
						: "unexpected remote row in hub/index.yaml differs from the accepted base",
				});
			} else if (!sameValue(row, expected)) {
				failures.push({
					file: "hub/index.yaml",
					row: ref,
					message: regeneratedRefs.has(ref)
						? "proposed hub/index.yaml row does not match the complete regenerated row from the fetched commit"
						: "unchanged remote row in hub/index.yaml differs from the accepted base",
				});
			}
		}
		for (const ref of expectedRemote.keys()) {
			if (!seenRemote.has(ref)) {
				failures.push({
					file: "hub/index.yaml",
					row: ref,
					message: regeneratedRefs.has(ref)
						? "proposed hub/index.yaml omits the regenerated remote row from the fetched commit"
						: "proposed hub/index.yaml omits an unchanged remote row from the accepted base",
				});
			}
		}
	}

	return { ok: failures.length === 0, reviewed, failures, findings };
}

function git(root: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
	return result.stdout;
}

/**
 * Paths that differ between the merge base with `base` and `head` (or the working tree when `head` is `"HEAD"`),
 * with both contents.
 */
export function changedSince(root: string, base: string, head = "HEAD"): ChangedFile[] {
	const mergeBase = git(root, ["merge-base", base, head]).trim();
	const fromRef = head !== "HEAD";
	const changedNames = fromRef
		? git(root, ["diff", "--name-only", "--no-renames", `${base}...${head}`, "--"]).split("\n")
		: [
				...git(root, ["diff", "--name-only", "--no-renames", mergeBase, "--"]).split("\n"),
				...git(root, ["ls-files", "--others", "--exclude-standard", "--", "hub/community"]).split("\n"),
			];
	const names = new Set(changedNames.filter(Boolean));
	return [...names].sort().map((file) => {
		const shown = spawnSync("git", ["show", `${mergeBase}:${file}`], {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
		let content: string | undefined;
		if (fromRef) {
			const atHead = spawnSync("git", ["show", `${head}:${file}`], {
				cwd: root,
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			});
			if (atHead.error) {
				const reason = atHead.error instanceof Error ? atHead.error.message : String(atHead.error);
				throw new Error(`failed to read ${file} at ${head}: ${reason}`);
			}
			if (atHead.status === 0) {
				content = atHead.stdout;
			} else {
				// Distinguish a genuine deletion from a read failure when the path still exists at head.
				const existsAtHead = spawnSync("git", ["cat-file", "-e", `${head}:${file}`], { cwd: root, encoding: "utf8" });
				if (existsAtHead.error) {
					const reason = existsAtHead.error instanceof Error ? existsAtHead.error.message : String(existsAtHead.error);
					throw new Error(`failed to read ${file} at ${head}: ${reason}`);
				}
				if (existsAtHead.status === 0) {
					const reason = atHead.stderr.trim() || `git show exited with status ${String(atHead.status)}`;
					throw new Error(`failed to read ${file} at ${head}: ${reason}`);
				}
			}
		} else {
			const full = path.join(root, file);
			if (existsSync(full)) content = readFileSync(full, "utf8");
		}
		return {
			file,
			...(content !== undefined ? { content } : {}),
			...(shown.status === 0 ? { baseContent: shown.stdout } : {}),
		};
	});
}

function renderReview(result: HubReviewResult): string {
	const lines = [`## Hub review: ${result.ok ? "pass" : "fail"}`, ""];
	lines.push(`Reviewed: ${result.reviewed.length ? result.reviewed.join(", ") : "no row files"}`, "");
	if (result.failures.length) {
		lines.push("### Failures", "");
		for (const failure of result.failures)
			lines.push(`- ${failure.file}${failure.row ? ` ${failure.row}` : ""}: ${failure.message}`);
		lines.push("");
	}
	if (result.findings.length) {
		lines.push("### Findings for the reviewer", "");
		for (const finding of result.findings)
			lines.push(`- ${finding.file} ${finding.row} (${finding.kind}): ${finding.message}`);
		lines.push("");
	}
	return `${lines.join("\n")}\n`;
}

function baseAuthorityRef(root: string, base: string, head: string): string {
	// Ref mode passes the raw PR head, so merge-base can point at an older fork commit; read base directly.
	return head !== "HEAD" ? base : git(root, ["merge-base", base, head]).trim();
}

function baseCatalogAt(root: string, base: string, head = "HEAD"): HubReviewBaseCatalog | undefined {
	const ref = baseAuthorityRef(root, base, head);
	const shown = spawnSync("git", ["show", `${ref}:hub/index.yaml`], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	return shown.status === 0 ? parseCatalogContent(shown.stdout) : undefined;
}

/**
 * Publisher enrollment authority comes ONLY from the protected base ref. A candidate PR cannot establish its own
 * signing authority by adding or editing `hub/community/publishers.yaml` in the same change that submits rows.
 */
function basePublishersAt(root: string, base: string, head = "HEAD"): PublisherRegistry {
	const ref = baseAuthorityRef(root, base, head);
	const shown = spawnSync("git", ["show", `${ref}:${PUBLISHERS_FILE}`], { cwd: root, encoding: "utf8" });
	if (shown.status === 0) {
		try {
			return parsePublisherRegistry(parse(shown.stdout));
		} catch (error) {
			return {
				present: true,
				publishers: new Map(),
				problems: [`${PUBLISHERS_FILE}: ${error instanceof Error ? error.message : String(error)}`],
			};
		}
	}
	return { present: false, publishers: new Map(), problems: [] };
}

function main(argv: string[]): number {
	keepFrontmatterCacheInMemory();
	let base: string | undefined;
	let head = "HEAD";
	let submission = false;
	let json = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--base") base = argv[++i];
		else if (arg === "--head") head = argv[++i] ?? "";
		else if (arg === "--submission") submission = true;
		else if (arg === "--json") json = true;
		else {
			process.stderr.write(`hub-review: unknown argument ${arg}\n`);
			return 2;
		}
	}
	if (!base || !head) {
		process.stderr.write("usage: hub-review --base <ref> [--head <ref>] [--submission] [--json]\n");
		return 2;
	}
	const root = path.resolve(import.meta.dirname, "../..");
	const baseCatalog = baseCatalogAt(root, base, head);
	const publishers = basePublishersAt(root, base, head);
	const result = reviewHubChanges(changedSince(root, base, head), {
		submission,
		...(baseCatalog ? { baseCatalog } : {}),
		publishers,
	});
	const text = renderReview(result);
	process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : text);
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
	return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
	process.exitCode = main(process.argv.slice(2));
