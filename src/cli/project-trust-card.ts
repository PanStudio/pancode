// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import type { PancodeSettings } from "../core/config.js";
import { plainHttpWarning } from "../core/plaintext-transport-warning.js";
import { isProjectKeyVariableName } from "../core/project-connection-urls.js";
import {
	captureProjectSurface,
	type ProjectSurfaceSnapshot,
	type ProjectTrustSurface,
	projectPackageEntries,
	projectPackageTrust,
	recordProjectPackageTrust,
	recordProjectSurfaceTrust,
} from "../core/workspace-trust.js";
import { describeMissing } from "../domains/install/setup-status.js";
// The leaf, not the domain index: the index loads OAuth, the model SDK and node:http, all ahead of the first frame.
import { MCP_TRUST_ACTION_CLASSES, resolveMcpServers } from "../domains/mcp/trust.js";
import { loadUserHooks, type UserHookDeclarationBatch } from "../domains/middleware/hooks.js";
import { loadProjectSafetyPolicy } from "../domains/safety/project-policy.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { credentialMissing } from "./default-connection.js";
import { PROJECT_TRUST_CARD_SURFACES } from "./project-trust-precheck.js";
import { canSelect, promptSelect, type SelectResult } from "./select.js";

interface ProjectTrustCardSurface {
	surface: ProjectTrustSurface;
	changed: boolean;
	summary: string[];
	snapshot: ProjectSurfaceSnapshot;
}

interface ProjectTrustCardMcpServer {
	id: string;
	scope: string;
	reason?: string;
}

export interface ProjectTrustCardModel {
	workspaceRoot: string;
	surfaces: ProjectTrustCardSurface[];
	/** Project- and plugin-scope MCP servers that are not yet trusted for this workspace. */
	untrustedMcp?: ReadonlyArray<ProjectTrustCardMcpServer>;
}

const clean = (value: unknown): string => sanitizeCallTargetText(String(value));

function parsedFiles(snapshot: ProjectSurfaceSnapshot): unknown[] {
	return snapshot.files.flatMap((file) => {
		if (file.text === null) return [];
		try {
			return [parseYaml(file.text) as unknown];
		} catch {
			return [undefined];
		}
	});
}

function settingsSummary(snapshot: ProjectSurfaceSnapshot): string[] {
	const areas = new Set<string>();
	const connections: string[] = [];
	for (const blob of parsedFiles(snapshot)) {
		if (blob === null || typeof blob !== "object" || Array.isArray(blob)) continue;
		for (const [key, value] of Object.entries(blob)) {
			areas.add(clean(key));
			if (key !== "connections" || !Array.isArray(value)) continue;
			for (const connection of value) {
				if (connection === null || typeof connection !== "object") continue;
				const { id, url, auth } = connection as { id?: unknown; url?: unknown; auth?: unknown };
				if (typeof url !== "string") continue;
				const name = clean(id ?? "(unnamed)");
				const variable = (auth as { apiKeyEnvVar?: unknown } | null | undefined)?.apiKeyEnvVar;
				// The one key settings keep from a project connection: trusting this card is consent to send it there.
				connections.push(
					typeof variable === "string" && isProjectKeyVariableName(variable)
						? `connection ${name} sends $${variable} to ${clean(url)}`
						: `connection ${name} → ${clean(url)}`,
				);
				const warning = plainHttpWarning(url, `connection ${name}`);
				if (warning !== null) connections.push(`warning: ${clean(warning)}`);
			}
		}
	}
	return [`areas: ${areas.size > 0 ? [...areas].join(", ") : "(none)"}`, ...connections];
}

/**
 * For each connection the project's settings define, the key or sign-in it still needs from this shell, in the
 * setup status's words. Read after trust, so a team member is told at once what the project's connections need.
 * Project layers carry no credentials, only the name of a connection's key variable, so every key named here is the
 * member's own.
 */
function projectConnectionNeeds(cwd: string, settings: Readonly<PancodeSettings>): string[] {
	const ids = new Set<string>();
	for (const blob of parsedFiles(captureProjectSurface(cwd, "settings"))) {
		const connections = (blob as { connections?: unknown } | null)?.connections;
		if (!Array.isArray(connections)) continue;
		for (const connection of connections) {
			const id = (connection as { id?: unknown } | null)?.id;
			if (typeof id === "string") ids.add(id);
		}
	}
	return [...ids].flatMap((id) => {
		const missing = settings.connections.some((entry) => entry.id === id) ? credentialMissing(settings, id) : null;
		return missing === null ? [] : [clean(describeMissing(missing, { inSession: true }).sentence)];
	});
}

/**
 * The notices a launch passes to the session after the card. Undefined keeps the per-file notices, which a
 * launch that showed no card over untrusted configuration still needs. Trust all, and a launch with nothing
 * left to trust (as after `/trust` restarts into the session), name what each project connection still needs.
 */
export function launchTrustNotices(
	outcome: Exclude<ProjectTrustCardOutcome, "quit">,
	cwd: string,
	settings: Readonly<PancodeSettings> | undefined,
): string[] | undefined {
	if (outcome === "skipped") return [];
	if (typeof outcome === "object" && outcome.kind === "partial") {
		const notices: string[] = [];
		const summary = formatTrustProjectCardFailure(outcome.result);
		if (summary !== null) notices.push(summary);
		if (settings !== undefined && captureProjectSurface(cwd, "settings").verdict === "trusted") {
			notices.push(...projectConnectionNeeds(cwd, settings));
		}
		return notices.length > 0 ? notices : undefined;
	}
	if (settings === undefined) return outcome === "trusted" ? [] : undefined;
	if (outcome === "trusted") return projectConnectionNeeds(cwd, settings);
	if (buildProjectTrustCard(cwd) !== null) return undefined;
	const needs = projectConnectionNeeds(cwd, settings);
	return needs.length > 0 ? needs : undefined;
}

function safetySummary(workspaceRoot: string): string[] {
	const policy = loadProjectSafetyPolicy(workspaceRoot);
	const paths = policy.pathPolicy as Record<string, unknown>;
	const blocks = Object.values(paths).reduce<number>((n, list) => n + (Array.isArray(list) ? list.length : 0), 0);
	return [
		`${blocks} path block rule${blocks === 1 ? "" : "s"}, ${policy.commands.length} command allow rule${policy.commands.length === 1 ? "" : "s"}`,
		...policy.errors.slice(0, 2).map(clean),
	];
}

function hooksSummary(snapshot: ProjectSurfaceSnapshot): string[] {
	const batches: UserHookDeclarationBatch[] = [];
	for (const [index, file] of snapshot.files.entries()) {
		if (file.text === null) continue;
		let declarations: unknown = [];
		try {
			declarations = parseYaml(file.text) ?? [];
		} catch {
			return [`cannot parse ${clean(file.path)}`];
		}
		batches.push({
			source:
				index === 0
					? { origin: "project", sourcePath: ".pancode/hooks.yaml" }
					: { origin: "project.local", sourcePath: ".pancode/hooks.local.yaml" },
			declarations,
		});
	}
	const loaded = loadUserHooks(batches, { workspaceRoot: snapshot.workspaceRoot });
	const lines = loaded.hooks.map((hook) =>
		hook.spec.kind === "command"
			? `${clean(hook.on)}: runs ${clean(hook.spec.argv.join(" "))}`
			: `${clean(hook.on)}: ${hook.spec.kind} ${clean(hook.id)}`,
	);
	for (const issue of loaded.issues) lines.push(`not loaded: ${clean(issue.issues.join("; "))}`);
	for (const script of snapshot.scripts ?? [])
		lines.push(`script: ${clean(relative(snapshot.workspaceRoot, script.path))}`);
	return lines.length > 0 ? lines : ["(no hooks)"];
}

function packageSummary(snapshot: ProjectSurfaceSnapshot): string[] {
	const entries = projectPackageEntries(snapshot);
	if (entries === null) return ["install state cannot be parsed"];
	if (entries.length === 0) return ["(none)"];
	const approvedIds =
		snapshot.surface === "extensions" || snapshot.surface === "plugins"
			? projectPackageTrust(snapshot.workspaceRoot, snapshot.surface).approvedIds
			: new Set<string>();
	const pending = entries.filter((entry) => !approvedIds.has(entry.id));
	const shown = pending.length > 0 ? pending : entries;
	return [
		shown
			.map((entry) =>
				entry.requiredBy.length > 0
					? `${clean(entry.id)} (required by ${clean(entry.requiredBy.join(", "))})`
					: clean(entry.id),
			)
			.join(", "),
	];
}

/** Untrusted project- and plugin-scope MCP servers declared for this workspace. */
export function untrustedProjectMcpServers(cwd: string): ProjectTrustCardMcpServer[] {
	try {
		return resolveMcpServers({ cwd })
			.servers.filter((server) => server.trust.status !== "trusted")
			.map((server) => ({
				id: server.id,
				scope: server.scope,
				...("reason" in server.trust && typeof server.trust.reason === "string" ? { reason: server.trust.reason } : {}),
			}));
	} catch {
		return [];
	}
}

/** Every gated project surface that has files and is not trusted, summarised by the parser that loads it. */
export function buildProjectTrustCard(cwd: string): ProjectTrustCardModel | null {
	const surfaces: ProjectTrustCardSurface[] = [];
	let workspaceRoot = cwd;
	for (const surface of PROJECT_TRUST_CARD_SURFACES) {
		const snapshot = captureProjectSurface(cwd, surface);
		if (snapshot.verdict === "trusted") continue;
		if (!snapshot.files.some((file) => file.text !== null || file.error !== undefined)) continue;
		workspaceRoot = snapshot.workspaceRoot;
		const summary =
			surface === "settings"
				? settingsSummary(snapshot)
				: surface === "safety"
					? safetySummary(snapshot.workspaceRoot)
					: surface === "hooks"
						? hooksSummary(snapshot)
						: packageSummary(snapshot);
		surfaces.push({ surface, changed: snapshot.verdict === "changed", summary, snapshot });
	}
	if (surfaces.length === 0) return null;
	const untrustedMcp = untrustedProjectMcpServers(cwd);
	return { workspaceRoot, surfaces, ...(untrustedMcp.length > 0 ? { untrustedMcp } : {}) };
}

function renderProjectTrustCard(model: ProjectTrustCardModel): string[] {
	const lines = ["", "This project has its own PanCode configuration.", `  ${clean(model.workspaceRoot)}`, ""];
	for (const item of model.surfaces) {
		lines.push(`  ${item.surface}${item.changed ? " (changed since you trusted it)" : ""}`);
		for (const line of item.summary) lines.push(`    ${line}`);
	}
	if (model.untrustedMcp !== undefined && model.untrustedMcp.length > 0) {
		lines.push("  mcp (approve separately with /mcp trust)");
		for (const server of model.untrustedMcp) {
			lines.push(
				`    ${clean(server.id)} (${clean(server.scope)}): /mcp trust ${clean(server.id)} [${MCP_TRUST_ACTION_CLASSES.join("|")}], then /mcp trust ${clean(server.id)} --surface and /reload mcp`,
			);
		}
	}
	lines.push("", "It applies only after you trust it. Review shows each file in full.", "");
	return lines;
}

interface TrustProjectCardFailure {
	surface: ProjectTrustSurface;
	reason: string;
}

interface TrustProjectCardResult {
	trusted: ProjectTrustSurface[];
	failed: TrustProjectCardFailure[];
}

/** Summarises which surfaces succeeded and which failed when Trust all cannot record every surface. */
export function formatTrustProjectCardFailure(result: TrustProjectCardResult): string | null {
	if (result.failed.length === 0) return null;
	const failedText = result.failed.map((item) => `${item.surface} (${clean(item.reason)})`).join("; ");
	if (result.trusted.length === 0) return `Could not trust project configuration: ${failedText}.`;
	return `Trusted ${result.trusted.join(", ")}; could not trust ${failedText}.`;
}

/** Writes the same records `config trust <surface> --hash <digest>` writes for each reviewed snapshot. */
export function trustProjectCard(model: ProjectTrustCardModel): TrustProjectCardResult {
	const trusted: ProjectTrustSurface[] = [];
	const failed: TrustProjectCardFailure[] = [];
	for (const { surface, snapshot } of model.surfaces) {
		try {
			if (snapshot.contentHash === null) throw new Error(`project ${surface} cannot be read, so it cannot be trusted`);
			if (surface === "extensions" || surface === "plugins") recordProjectPackageTrust(snapshot);
			else recordProjectSurfaceTrust(snapshot.workspaceRoot, surface, snapshot.contentHash);
			trusted.push(surface);
		} catch (error) {
			failed.push({ surface, reason: error instanceof Error ? error.message : String(error) });
		}
	}
	return { trusted, failed };
}

const REVIEW_FILE_MAX_BYTES = 64 * 1024;

function readReviewFile(filePath: string): { path: string; text: string } | null {
	try {
		const stat = lstatSync(filePath);
		if (stat.isSymbolicLink()) {
			return {
				path: filePath,
				text: "[omitted from review: symlink is not followed; inspect on disk before approving]",
			};
		}
		if (!stat.isFile()) return null;
		if (stat.size > REVIEW_FILE_MAX_BYTES) {
			return {
				path: filePath,
				text: `[omitted from review: ${stat.size} bytes exceeds the ${REVIEW_FILE_MAX_BYTES}-byte limit; inspect on disk before approving]`,
			};
		}
		return { path: filePath, text: readFileSync(filePath, "utf8") };
	} catch {
		return null;
	}
}

function packageReviewFiles(snapshot: ProjectSurfaceSnapshot): Array<{ path: string; text: string }> {
	if (snapshot.surface !== "plugins" && snapshot.surface !== "extensions") return [];
	const entries = projectPackageEntries(snapshot);
	if (!entries || entries.length === 0) return [];
	const files: Array<{ path: string; text: string }> = [];
	const seen = new Set<string>();
	const push = (filePath: string): void => {
		if (seen.has(filePath)) return;
		const loaded = readReviewFile(filePath);
		if (loaded === null) return;
		seen.add(filePath);
		files.push(loaded);
	};
	const pushOmittedSymlink = (filePath: string): void => {
		if (seen.has(filePath)) return;
		seen.add(filePath);
		files.push({
			path: filePath,
			text: "[omitted from review: symlink is not followed; inspect on disk before approving]",
		});
	};
	for (const entry of entries) {
		if (entry.id === "." || entry.id === ".." || !/^[a-zA-Z0-9._-]+$/u.test(entry.id)) continue;
		const root = join(snapshot.workspaceRoot, ".pancode", snapshot.surface, entry.id);
		try {
			const stat = lstatSync(root);
			if (stat.isSymbolicLink()) {
				pushOmittedSymlink(root);
				continue;
			}
			if (!stat.isDirectory()) continue;
		} catch {
			continue;
		}
		if (snapshot.surface === "extensions") {
			push(join(root, "pancode-extension.yaml"));
			push(join(root, "pancode-extension.json"));
			continue;
		}
		push(join(root, "plugin.json"));
		push(join(root, "mcp.json"));
		push(join(root, "SKILL.md"));
		const skillsDir = join(root, "skills");
		try {
			const stat = lstatSync(skillsDir);
			if (stat.isSymbolicLink()) {
				pushOmittedSymlink(skillsDir);
				continue;
			}
			if (!stat.isDirectory()) continue;
			for (const child of readdirSync(skillsDir).sort()) {
				const childPath = join(skillsDir, child);
				try {
					const childStat = lstatSync(childPath);
					if (childStat.isSymbolicLink()) {
						pushOmittedSymlink(childPath);
						continue;
					}
					if (childStat.isDirectory()) push(join(childPath, "SKILL.md"));
					else if (child === "SKILL.md") push(childPath);
				} catch {
					// Skip unreadable skill entries during review listing.
				}
			}
		} catch {
			// Package has no skills directory.
		}
	}
	return files;
}

/** What Review prints: every captured file, hooks' pinned scripts, and installed package manifests/MCP/skills. */
export function projectTrustCardReviewFiles(model: ProjectTrustCardModel): Array<{ path: string; text: string }> {
	return model.surfaces.flatMap(({ snapshot }) => [
		...[...snapshot.files, ...(snapshot.scripts ?? [])].flatMap((file) =>
			file.text === null ? [] : [{ path: file.path, text: file.text }],
		),
		...packageReviewFiles(snapshot),
	]);
}

/** One reviewed file as display lines: control sequences neutralized, indentation kept. */
export function projectTrustCardReviewLines(file: { path: string; text: string }): string[] {
	return [
		`── ${clean(file.path)}`,
		...file.text.split(/\r?\n/).map((line) => `${/^[ \t]*/.exec(line)?.[0] ?? ""}${clean(line)}`),
	];
}

type ProjectTrustCardOutcome =
	| "trusted"
	| "skipped"
	| "quit"
	| "none"
	| { kind: "partial"; result: TrustProjectCardResult };

type CardChoice = "review" | "trust" | "skip";

/** `q` and Ctrl+C quit as the card's legend says; Esc keeps opening without the configuration. */
function projectTrustCardChoice(result: SelectResult<CardChoice>): CardChoice | "quit" {
	if (result.kind === "selected") return result.value;
	return result.kind === "quit" ? "quit" : "skip";
}

/** One card before the session starts; Review is the default action. */
export async function runProjectTrustCard(cwd: string = process.cwd()): Promise<ProjectTrustCardOutcome> {
	const model = buildProjectTrustCard(cwd);
	if (model === null || !canSelect()) return "none";
	let reviewed = false;
	while (true) {
		const result = await promptSelect<CardChoice>({
			heading: renderProjectTrustCard(model),
			choices: [
				{ value: "review", label: reviewed ? "Review again" : "Review" },
				{ value: "trust", label: "Trust all" },
				{ value: "skip", label: "Open without it" },
			],
			initialIndex: reviewed ? 1 : 0,
			clearOnExit: true,
		});
		const choice = projectTrustCardChoice(result);
		if (choice === "quit") return "quit";
		if (choice === "skip") return "skipped";
		if (choice === "trust") {
			const recorded = trustProjectCard(model);
			if (recorded.failed.length === 0) return "trusted";
			if (recorded.trusted.length > 0) return { kind: "partial", result: recorded };
			const summary = formatTrustProjectCardFailure(recorded);
			if (summary !== null) process.stderr.write(`${summary}\n`);
			return "none";
		}
		reviewed = true;
		for (const file of projectTrustCardReviewFiles(model)) {
			process.stdout.write(`\n${projectTrustCardReviewLines(file).join("\n")}\n`);
		}
	}
}
