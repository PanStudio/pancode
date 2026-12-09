// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { constants, createReadStream, readFileSync, statSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";
import { relativePathEscapes } from "../../core/path-containment.js";
import { unlinkedStateDirectory, withinStateRoot } from "../../core/state-boundary.js";
import { displayImageMimeType, toolResultShotPaths } from "../../core/tool-result-images.js";
import { expandChainMessages } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import type { BashExecutionEntry, MessageEntry, SessionEntry } from "../../domains/session/entries.js";
import { foldSessionArtifacts, resolveSessionArtifactPath } from "../../domains/session/session-artifacts.js";
import { filterEntriesToActivePath } from "../../domains/session/tree/active-path.js";
import { displayToolCall } from "../../tools/gateway-display.js";
import { toolOffloadDir } from "../../tools/result-shaping.js";
import type {
	ArtifactProvider,
	ArtifactProviderDeps,
	ViewArtifact,
	ViewArtifactLoadResult,
} from "../view-artifacts.js";
import { VIEW_ARTIFACT_LINE_CAP, workspaceArtifactFormat } from "../view-artifacts.js";
import {
	isNonEmptyString,
	maybeSizeBytes,
	messagePayload,
	parseTime,
	resultDetails,
	safeTitle,
	sessionEntries,
} from "./shared.js";

function readStringField(record: Record<string, unknown>, key: string): string | null {
	const value = record[key];
	return typeof value === "string" && value.length > 0 ? value : null;
}

function pushCapped(lines: string[], line: string, maxLines: number): boolean {
	if (lines.length >= maxLines) return false;
	lines.push(line);
	return lines.length < maxLines;
}

async function readTextFileLinesCapped(
	path: string,
	maxLines = VIEW_ARTIFACT_LINE_CAP,
	stream = createReadStream(path, { encoding: "utf8", highWaterMark: 64 * 1024 }),
): Promise<{ lines: string[]; truncated: boolean }> {
	const lines: string[] = [];
	let pending = "";
	let truncated = false;
	outer: for await (const chunk of stream) {
		pending += chunk;
		for (;;) {
			const nextBreak = pending.indexOf("\n");
			if (nextBreak < 0) break;
			const line = pending.slice(0, nextBreak).replace(/\r$/, "");
			pending = pending.slice(nextBreak + 1);
			if (!pushCapped(lines, line, maxLines)) {
				truncated = true;
				stream.destroy();
				break outer;
			}
		}
	}
	if (!truncated && pending.length > 0 && !pushCapped(lines, pending.replace(/\r$/, ""), maxLines)) {
		truncated = true;
	}
	if (truncated) {
		lines.push(`[truncated, open file directly: ${path}]`);
	}
	return { lines, truncated };
}

async function loadTextPath(path: string): Promise<ViewArtifactLoadResult> {
	try {
		const { lines } = await readTextFileLinesCapped(path);
		return { lines, format: "text" };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { lines: [`unable to read ${path}: ${message}`], format: "text" };
	}
}

/** The capability a result came from: a gateway op=call names what it ran, as a direct call did. */
function toolNameFor(entry: SessionEntry): string {
	const payload = messagePayload(entry);
	const name = payload?.toolName ?? payload?.name;
	if (typeof name !== "string" || name.length === 0) return "tool";
	return displayToolCall(name, payload?.args, resultDetails(payload?.result)).toolName;
}

function pathFromToolResult(entry: SessionEntry): string | null {
	const payload = messagePayload(entry);
	const details = payload ? resultDetails(payload.result) : null;
	if (!details) return null;
	for (const key of ["fullOutputPath", "outputPath", "artifactPath"] as const) {
		const value = details[key];
		if (typeof value === "string" && value.length > 0) return resolve(value);
	}
	return null;
}

/** Only host-shaped, hash-named files in this session's own scratch directory count as offloads. */
function isSessionOutput(path: string, deps: ArtifactProviderDeps): boolean {
	if (!deps.sessionMeta) return false;
	const id = deps.sessionMeta.id;
	const root = toolOffloadDir(id, deps.stateDir);
	if (basename(root) !== id || dirname(root) !== resolve(deps.stateDir, "scratch")) return false;
	if (dirname(path) !== root || !/^[0-9a-f]{64}\.txt$/u.test(basename(path))) return false;
	return (
		unlinkedStateDirectory(deps.stateDir, root) && withinStateRoot(root, path) && maybeSizeBytes(path) !== undefined
	);
}

async function loadSessionOutput(deps: ArtifactProviderDeps, path: string): Promise<ViewArtifactLoadResult> {
	const missing = { lines: ["Session output is no longer available."], format: "text" as const };
	if (!isSessionOutput(path, deps)) return missing;
	try {
		const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
		try {
			const opened = await handle.stat();
			const named = await lstat(path);
			if (!opened.isFile() || named.dev !== opened.dev || named.ino !== opened.ino || !isSessionOutput(path, deps))
				return missing;
			const stream = handle.createReadStream({ encoding: "utf8", autoClose: false });
			const { lines } = await readTextFileLinesCapped(path, VIEW_ARTIFACT_LINE_CAP, stream);
			return { lines, format: "text" };
		} finally {
			await handle.close();
		}
	} catch {
		return missing;
	}
}

class WorkspaceArtifactContainmentError extends Error {}

async function canonicalWorkspaceArtifactPath(path: string, workspace: string): Promise<string> {
	// Resolve both sides from the live filesystem for every load. The artifact
	// row is durable, but neither an earlier lexical check nor an earlier realpath
	// result is authority after a symlink has changed.
	const canonicalWorkspace = await realpath(workspace);
	const canonicalTarget = await realpath(path);
	const rel = relative(canonicalWorkspace, canonicalTarget);
	if (relativePathEscapes(rel)) {
		throw new WorkspaceArtifactContainmentError("canonical target is outside the recorded workspace");
	}
	return canonicalTarget;
}

async function loadWorkspaceArtifact(
	path: string,
	workspace: string,
	recordedAt: string,
): Promise<ViewArtifactLoadResult> {
	try {
		const canonicalPath = await canonicalWorkspaceArtifactPath(path, workspace);
		const { lines } = await readTextFileLinesCapped(canonicalPath);
		return { lines, format: workspaceArtifactFormat(path) };
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT") {
			return { lines: [`file no longer on disk (recorded at ${recordedAt})`], format: "text" };
		}
		if (error instanceof WorkspaceArtifactContainmentError) {
			return { lines: [`refusing to read ${path}: ${error.message}`], format: "text" };
		}
		const message = error instanceof Error ? error.message : String(error);
		return { lines: [`unable to read ${path}: ${message}`], format: "text" };
	}
}

/** Files successfully produced by artifact/write/edit on the active session branch. */
export class WorkspaceArtifactProvider implements ArtifactProvider {
	readonly category = "workspace" as const;
	private entries: ReadonlyArray<SessionEntry> | undefined;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const workspace = this.deps.sessionMeta?.cwd;
		if (!workspace) return [];
		// Read on first list, not at construction: an ACP read builds every
		// provider to reach one category and must not pay for this one.
		this.entries ??= filterEntriesToActivePath(
			[...sessionEntries(this.deps)],
			this.deps.sessionMeta?.pinnedLeafTurnId ?? undefined,
		);
		return foldSessionArtifacts(this.entries, { workspace }).flatMap((artifact) => {
			const path = resolveSessionArtifactPath(artifact.path, workspace);
			if (path === null) return [];
			const kind = artifact.artifactKind ? ` · ${artifact.artifactKind}` : "";
			const overwriteLabel = `${artifact.overwrites} overwrite${artifact.overwrites === 1 ? "" : "s"}`;
			return [
				{
					id: `workspace:${path}`,
					category: this.category,
					title: safeTitle(`${basename(path)} · ${relative(workspace, path)} · ${artifact.tool}${kind}`, basename(path)),
					timestamp: parseTime(artifact.timestamp),
					sizeBytes: maybeSizeBytes(path),
					path,
					description: `${artifact.tool}${kind} · ${overwriteLabel} · Workspace: ${workspace} · Turn: ${artifact.turnId}`,
					...(this.deps.sessionMeta ? { sessionId: this.deps.sessionMeta.id } : {}),
					toolName: artifact.tool,
					searchText: [
						artifact.path,
						path,
						basename(path),
						artifact.tool,
						artifact.artifactKind ?? "",
						overwriteLabel,
						String(artifact.overwrites),
						artifact.turnId,
					].filter(isNonEmptyString),
					load: () => loadWorkspaceArtifact(path, workspace, artifact.timestamp),
				},
			];
		});
	}
}

export class ToolOutputArtifactProvider implements ArtifactProvider {
	readonly category = "tool-output" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const entries = sessionEntries(this.deps);
		const out: ViewArtifact[] = [];
		const seen = new Set<string>();
		for (const entry of entries) {
			if (entry.kind === "bashExecution" && entry.fullOutputPath) {
				const artifact = this.bashArtifact(entry);
				if (!seen.has(artifact.path ?? artifact.id)) {
					seen.add(artifact.path ?? artifact.id);
					out.push(artifact);
				}
				continue;
			}
			if (entry.kind !== "message" || entry.role !== "tool_result") continue;
			// A chain's settled steps keep their own offloaded outputs; the
			// aggregate result carries none of its own.
			for (const [index, result] of expandChainMessages([entry]).entries()) {
				if (result.kind !== "message" || result.role !== "tool_result") continue;
				const summary = messagePayload(result)?.resultSummary;
				const offload = isRecord(summary) ? readStringField(summary, "offloadPath") : null;
				const path = offload ?? pathFromToolResult(result);
				if (!path || seen.has(path) || (offload !== null && !isSessionOutput(path, this.deps))) continue;
				seen.add(path);
				out.push(this.toolResultArtifact(result, path, index > 0, offload !== null));
			}
		}
		return out;
	}

	private bashArtifact(entry: BashExecutionEntry): ViewArtifact {
		const path = resolve(entry.fullOutputPath ?? "");
		return {
			id: `bash:${entry.turnId}`,
			category: this.category,
			title: safeTitle(`Bash · ${entry.command}`, "Bash output"),
			timestamp: parseTime(entry.timestamp),
			sizeBytes: maybeSizeBytes(path),
			path,
			toolName: "bash",
			searchText: ["bash", entry.turnId, entry.command, path, basename(path)],
			load: () => loadTextPath(path),
		};
	}

	private toolResultArtifact(entry: MessageEntry, path: string, chainStep: boolean, offloaded: boolean): ViewArtifact {
		const deps = this.deps;
		const toolName = toolNameFor(entry);
		const stepCallId = chainStep ? readStringField(messagePayload(entry) ?? {}, "toolCallId") : null;
		const artifact: ViewArtifact = {
			// Steps share their chain's ledger row, so the step's call id keeps them apart.
			id: stepCallId === null ? `tool:${entry.turnId}` : `tool:${entry.turnId}:${stepCallId}`,
			category: this.category,
			title: safeTitle(`${toolName} · ${basename(path)}`, `${toolName} output`),
			timestamp: parseTime(entry.timestamp),
			sizeBytes: maybeSizeBytes(path),
			get path() {
				return !offloaded || isSessionOutput(path, deps) ? path : undefined;
			},
			toolName,
			searchText: [toolName, entry.turnId, path, basename(path)],
			load: () => (offloaded ? loadSessionOutput(deps, path) : loadTextPath(path)),
		};
		const payload = messagePayload(entry);
		const details = payload ? resultDetails(payload.result) : null;
		const runId = readStringField(payload ?? {}, "runId") ?? readStringField(details ?? {}, "runId");
		if (runId !== null) artifact.runId = runId;
		return artifact;
	}
}

/** A screenshot file read for `/views` is refused above this size; its row still names the path. */
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

async function loadScreenshot(path: string): Promise<ViewArtifactLoadResult> {
	const mimeType = displayImageMimeType(path) ?? "image/png";
	try {
		const info = statSync(path);
		if (!info.isFile()) return { lines: [`${path} is not a file`], format: "text" };
		if (info.size > MAX_SCREENSHOT_BYTES)
			return { lines: [path, `${mimeType} · ${info.size} bytes, too large to show here`], format: "text" };
		const data = readFileSync(path).toString("base64");
		return { lines: [path, `${mimeType} · ${info.size} bytes`], format: "image", image: { mimeType, data, path } };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { lines: [`unable to read ${path}: ${message}`], format: "text" };
	}
}

/** Screenshots the session's tool calls wrote (`details.shots`), one row per file still on disk, newest first. */
export class ScreenshotArtifactProvider implements ArtifactProvider {
	readonly category = "screenshots" as const;

	constructor(private readonly deps: ArtifactProviderDeps) {}

	async list(): Promise<ViewArtifact[]> {
		const out: ViewArtifact[] = [];
		const seen = new Set<string>();
		for (const entry of sessionEntries(this.deps)) {
			if (entry.kind !== "message" || entry.role !== "tool_result") continue;
			for (const result of expandChainMessages([entry])) {
				if (result.kind !== "message" || result.role !== "tool_result") continue;
				const payload = messagePayload(result);
				const toolName = toolNameFor(result);
				for (const path of toolResultShotPaths(payload?.result)) {
					if (seen.has(path)) continue;
					seen.add(path);
					const sizeBytes = maybeSizeBytes(path);
					if (sizeBytes === undefined) continue;
					out.push({
						id: `shot:${result.turnId}:${basename(path)}`,
						category: this.category,
						title: safeTitle(`${toolName} · ${basename(path)}`, "Screenshot"),
						timestamp: parseTime(result.timestamp),
						sizeBytes,
						path,
						toolName,
						searchText: ["screenshot", toolName, result.turnId, path, basename(path)],
						load: () => loadScreenshot(path),
					});
				}
			}
		}
		return out;
	}
}
