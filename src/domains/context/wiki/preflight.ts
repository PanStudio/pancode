// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Read-only wiki preflight estimator.
 *
 * Computes the pages to write, resolved route/model, likely time, and likely
 * USD cost (or `"not priced"`) with zero model calls and zero disk writes.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { PancodeSettings } from "../../../core/defaults.js";
import { routeOf, targetWithDefaultModel } from "../../../core/route-layers.js";
import { agentRole, type RoleSpec } from "../../../core/routes.js";
import { renderPricing, renderUsdEstimate } from "../../../core/telemetry/render.js";
import {
	calculatePricingCostUsd,
	canonicalizeWireModelId,
	type EffectivePricing,
	getRuntimeRegistry,
	type ProvidersContract,
	resolveEffectivePricing,
} from "../../providers/index.js";
import { readCodewiki } from "../codewiki/artifact.js";
import { isIndexablePath, languageForPath } from "../codewiki/paths.js";
import { CODEWIKI_VERSION, type Codewiki, type CodewikiFile } from "../codewiki/schema.js";
import { findResumableWikiStagingDir } from "./generate.js";
import { readWikiMeta } from "./meta.js";
import { effectiveOwnerCeiling, planWikiGeneration, type ResolvedWikiDepth, type WikiDepth } from "./plan.js";
import { MAX_PAGE_ATTEMPTS, pendingPages, readWikiPlanFile } from "./plan-store.js";
import { readWikiSnapshotSync } from "./reader-snapshot.js";
import { captureWikiSourceContent } from "./source-content.js";

const WIKI_AGENT_ID = "wiki-writer";
const SIDE_ROUTE_ROLE: RoleSpec = {
	id: "side",
	group: "side",
	wants: "fast",
	verbs: ["chat"],
	tools: false,
	images: false,
	fallsBackToMain: false,
};
const PLANNER_ESTIMATED_INPUT_TOKENS = 24_000;
const PLANNER_ESTIMATED_OUTPUT_TOKENS = 3_000;
const PAGE_ESTIMATED_INPUT_TOKENS = 18_000;
const PAGE_ESTIMATED_OUTPUT_TOKENS = 3_500;
const CLOUD_STEP_SECONDS = 45;
const LOCAL_STEP_SECONDS = 90;

const LOCAL_PROVIDER_RE = /^(?:ollama|llama|lmstudio|local|vllm|llamacpp|llama-cpp)/i;
const RFC1918_172_RE = /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/;
const IPV4_LOOPBACK_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const RFC1918_10_RE = /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const RFC1918_192_RE = /^192\.168\.\d{1,3}\.\d{1,3}$/;

export type WikiPreflightAction = "generate" | "update" | "continue";

export interface WikiPreflightRouteInput {
	connection?: string;
	model?: string;
	useSideRoute?: boolean;
}

export interface ComputeWikiPreflightInput {
	cwd: string;
	action: WikiPreflightAction;
	settings: PancodeSettings;
	providers: Pick<ProvidersContract, "getConnection" | "list">;
	depth?: WikiDepth;
	replan?: boolean;
	retryPending?: boolean;
	onlyPages?: ReadonlyArray<string>;
	maxPages?: number;
	concurrency?: number;
	route?: WikiPreflightRouteInput;
}

export interface WikiPreflightResult {
	action: WikiPreflightAction;
	status: "ready" | "no-wiki" | "up-to-date" | "nothing-to-continue";
	pagesPlanned: number;
	pendingPages: number;
	pagesToWrite: number;
	maxPagesToWrite: number;
	needsPlanPass: boolean;
	depth?: ResolvedWikiDepth;
	connectionId: string | null;
	model: string | null;
	routeLabel: string;
	isLocal: boolean;
	pageConcurrency: number;
	estimatedTokens: { input: number; output: number };
	pricing: EffectivePricing | null;
	likelyCost: string;
	likelyTime: string;
	resumingStaging: boolean;
	pagePaths: string[];
}

const MAX_STUB_FILE_BYTES = 2 * 1024 * 1024;
const TEST_PATH_RE =
	/(?:^|\/)(?:tests?|__tests__|spec|specs)\/|(?:^|\/)test_[^/]+$|\.(?:test|spec)\.[^./]+$|_test\.[^./]+$/i;

function countFileLines(cwd: string, relPath: string, buffer: Buffer): number {
	let fd: number | undefined;
	try {
		fd = openSync(join(cwd, relPath), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_STUB_FILE_BYTES) return 0;
		let remaining = stat.size;
		let newlines = 0;
		let lastByte = -1;
		while (remaining > 0) {
			const count = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
			if (count === 0) break;
			for (let index = 0; index < count; index += 1) {
				if (buffer[index] === 0x0a) newlines += 1;
			}
			lastByte = buffer[count - 1] ?? lastByte;
			remaining -= count;
		}
		return lastByte === 0x0a ? newlines : newlines + 1;
	} catch {
		return 0;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function buildInMemoryCodewikiStub(cwd: string, workspaceFiles: readonly string[]): Codewiki {
	const buffer = Buffer.allocUnsafe(64 * 1024);
	const files: CodewikiFile[] = [];
	for (const relPath of workspaceFiles) {
		if (!isIndexablePath(relPath)) continue;
		const lang = languageForPath(relPath);
		if (!lang) continue;
		const role = lang === "config" ? "config" : TEST_PATH_RE.test(relPath) ? "test" : "module";
		const loc = lang === "config" ? 0 : countFileLines(cwd, relPath, buffer);
		files.push({
			id: relPath,
			path: relPath,
			lang,
			loc,
			role,
			hash: "",
			imports: [],
		});
	}
	return {
		version: CODEWIKI_VERSION,
		language: "unknown",
		files,
		symbols: [],
		edges: [],
	};
}

function isLocalEndpoint(provider: string | undefined, url: string | undefined): boolean {
	if (provider && LOCAL_PROVIDER_RE.test(provider)) return true;
	if (!url) return false;
	try {
		const rawHost = new URL(url).hostname.toLowerCase();
		const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
		return (
			host === "localhost" ||
			host === "::1" ||
			host === "0.0.0.0" ||
			host.endsWith(".local") ||
			IPV4_LOOPBACK_RE.test(host) ||
			RFC1918_10_RE.test(host) ||
			RFC1918_192_RE.test(host) ||
			RFC1918_172_RE.test(host)
		);
	} catch {
		return false;
	}
}

function formatLikelyTime(seconds: number): string {
	if (seconds <= 0) return "< 1m";
	const minutes = seconds / 60;
	if (minutes < 1) return "< 1m";
	const roundedMinutes = Math.round(minutes);
	if (roundedMinutes < 60) return `~${roundedMinutes}m`;
	const hours = Math.floor(roundedMinutes / 60);
	const mins = roundedMinutes % 60;
	return mins === 0 ? `~${hours}h` : `~${hours}h ${mins}m`;
}

function filterOnlyPages(paths: string[], onlyPages: ReadonlyArray<string> | undefined): string[] {
	if (!onlyPages) return paths;
	const allowed = new Set(onlyPages);
	return paths.filter((path) => allowed.has(path));
}

export function computeWikiPreflight(input: ComputeWikiPreflightInput): WikiPreflightResult {
	const { cwd, action, settings, providers } = input;
	const role = input.route?.useSideRoute ? SIDE_ROUTE_ROLE : agentRole(WIKI_AGENT_ID, "balanced");
	const resolution = routeOf(settings, role);
	const first = resolution.targets[0];
	const resolvedTarget = first ? targetWithDefaultModel(settings, first) : null;
	const connectionId = input.route?.connection ?? resolvedTarget?.connection ?? null;
	const connection = connectionId ? providers.getConnection(connectionId) : undefined;
	const statusEntry = connectionId ? providers.list().find((entry) => entry.connection.id === connectionId) : undefined;
	const runtime = statusEntry?.runtime ?? (connection ? getRuntimeRegistry().get(connection.runtime) : undefined);
	const requestedModel = input.route?.model ?? resolvedTarget?.model ?? connection?.defaultModel ?? null;
	const wireModelId =
		requestedModel && statusEntry ? canonicalizeWireModelId(statusEntry, requestedModel) : requestedModel;
	const routeLabel =
		connectionId && wireModelId ? `${connectionId}/${wireModelId}` : (wireModelId ?? connectionId ?? "unresolved");
	const isLocal = runtime?.tier === "local-native" || isLocalEndpoint(connection?.runtime, connection?.url);
	const defaultConcurrency = isLocal ? 1 : 3;
	const pageConcurrency =
		input.concurrency !== undefined && Number.isFinite(input.concurrency) && input.concurrency >= 1
			? Math.floor(input.concurrency)
			: defaultConcurrency;
	const pricing =
		connection && runtime && wireModelId ? resolveEffectivePricing(connection, runtime, wireModelId) : null;

	const stagingDir = findResumableWikiStagingDir(cwd);
	const stagedPlan = stagingDir ? readWikiPlanFile(stagingDir) : null;
	const existingMeta = readWikiMeta(cwd);

	let status: WikiPreflightResult["status"] = "ready";
	let pagesPlanned = 0;
	let pendingCount = 0;
	let candidateOwners = 0;
	let needsPlanPass = false;
	let resumingStaging = false;
	let depth: ResolvedWikiDepth | undefined;
	let pagePaths: string[] = [];

	if (action === "generate") {
		if (stagedPlan && !input.replan) {
			resumingStaging = true;
			pagesPlanned = stagedPlan.pages.length;
			depth = stagedPlan.depth;
			const owed = pendingPages(stagedPlan, input.retryPending).map((page) => page.path);
			pagePaths = filterOnlyPages(owed, input.onlyPages);
			pendingCount = pagePaths.length;
			needsPlanPass = false;
		} else {
			const codewiki = readCodewiki(cwd);
			const workspaceFiles = Object.keys(captureWikiSourceContent(cwd));
			const effectiveCodewiki = codewiki ?? buildInMemoryCodewikiStub(cwd, workspaceFiles);
			const requestedDepth = input.depth ?? existingMeta?.generation?.requestedDepth ?? "auto";
			const generation = planWikiGeneration(effectiveCodewiki, requestedDepth, { workspaceFiles });
			depth = generation.depth;
			pagesPlanned = generation.plan.pages.length;
			candidateOwners = generation.plan.pages.filter((page) => page.path !== "architecture.md").length;
			pagePaths = filterOnlyPages(
				generation.plan.pages.map((page) => page.path),
				input.onlyPages,
			);
			pendingCount = pagePaths.length;
			needsPlanPass = true;
		}
	} else if (action === "update") {
		if (!existingMeta) {
			status = "no-wiki";
		} else {
			const snapshot = readWikiSnapshotSync(cwd);
			const contentPages = snapshot.pages.filter((page) => !page.generated);
			const savedPlan = existingMeta.plan;
			const planByPath = new Map((savedPlan?.pages ?? []).map((p) => [p.path, p]));
			const changedPaths = contentPages
				.filter((page) => {
					const planPage = planByPath.get(page.path);
					if (planPage && planPage.status !== "written" && !planPage.refreshPending) {
						return false;
					}
					if (!input.retryPending && planPage && planPage.status !== "written" && planPage.attempts >= MAX_PAGE_ATTEMPTS) {
						return false;
					}
					return page.status === "changed" || (page.status === "pending" && planPage?.refreshPending === true);
				})
				.map((page) => page.path);
			resumingStaging = false;
			depth = savedPlan?.depth ?? existingMeta.generation?.depth;
			pagePaths = filterOnlyPages(changedPaths, input.onlyPages);
			pagesPlanned = savedPlan?.pages.length ?? contentPages.length;
			candidateOwners = (savedPlan?.pages ?? contentPages).filter((page) => page.path !== "architecture.md").length;
			pendingCount = pagePaths.length;
			needsPlanPass = Boolean(input.replan);
			if (pendingCount === 0 && !input.replan) status = "up-to-date";
		}
	} else {
		// continue
		const activePlan = stagedPlan ?? existingMeta?.plan ?? null;
		resumingStaging = stagedPlan !== null;
		if (!activePlan) {
			status = "nothing-to-continue";
		} else {
			depth = activePlan.depth ?? existingMeta?.generation?.depth;
			pagesPlanned = activePlan.pages.length;
			const remaining = activePlan.pages.filter((page) => page.status !== "written").map((page) => page.path);
			pagePaths = filterOnlyPages(remaining, input.onlyPages);
			pendingCount = pagePaths.length;
			needsPlanPass = false;
			if (pendingCount === 0) status = "nothing-to-continue";
		}
	}

	const boundedMaxPages = input.maxPages !== undefined ? Math.max(0, Math.floor(input.maxPages)) : undefined;
	const pagesToWrite =
		status !== "ready" ? 0 : boundedMaxPages !== undefined ? Math.min(pendingCount, boundedMaxPages) : pendingCount;
	let maxPagesToWrite = pagesToWrite;
	if (status === "ready" && needsPlanPass && input.onlyPages === undefined && depth !== undefined) {
		const strategyCap = effectiveOwnerCeiling(depth, candidateOwners) + 1;
		maxPagesToWrite = Math.max(
			pagesToWrite,
			boundedMaxPages !== undefined ? Math.min(strategyCap, boundedMaxPages) : strategyCap,
		);
	}
	const selectedPaths = status === "ready" ? pagePaths.slice(0, pagesToWrite) : [];

	const estimatedTokens =
		status !== "ready" || (maxPagesToWrite === 0 && !needsPlanPass)
			? { input: 0, output: 0 }
			: {
					input: (needsPlanPass ? PLANNER_ESTIMATED_INPUT_TOKENS : 0) + maxPagesToWrite * PAGE_ESTIMATED_INPUT_TOKENS,
					output: (needsPlanPass ? PLANNER_ESTIMATED_OUTPUT_TOKENS : 0) + maxPagesToWrite * PAGE_ESTIMATED_OUTPUT_TOKENS,
				};

	let likelyCost: string;
	if (!pricing || pricing.pricedBy === "none") {
		likelyCost = "not priced";
	} else if (pricing.pricedBy === "free") {
		likelyCost = renderPricing({
			usd: { kind: "measured", value: 0, source: "local-count" },
			pricedBy: "free",
			...(pricing.freeRule !== undefined ? { freeRule: pricing.freeRule } : {}),
		});
	} else {
		likelyCost = renderUsdEstimate(calculatePricingCostUsd(pricing.rates, estimatedTokens));
	}

	const stepSeconds = isLocal ? LOCAL_STEP_SECONDS : CLOUD_STEP_SECONDS;
	const waves = maxPagesToWrite > 0 ? Math.ceil(maxPagesToWrite / pageConcurrency) : 0;
	const totalSeconds = status !== "ready" ? 0 : (needsPlanPass ? stepSeconds : 0) + waves * stepSeconds;
	const likelyTime = formatLikelyTime(totalSeconds);

	return {
		action,
		status,
		pagesPlanned,
		pendingPages: pendingCount,
		pagesToWrite,
		maxPagesToWrite,
		needsPlanPass,
		...(depth !== undefined ? { depth } : {}),
		connectionId,
		model: wireModelId,
		routeLabel,
		isLocal,
		pageConcurrency,
		estimatedTokens,
		pricing,
		likelyCost,
		likelyTime,
		resumingStaging,
		pagePaths: selectedPaths,
	};
}

export function formatWikiPreflight(
	preview: WikiPreflightResult,
	options?: { confirmCommand?: string; controlHints?: ReadonlyArray<string> },
): string {
	if (preview.status === "no-wiki") {
		return "Wiki update preview: no existing wiki found. Run generate first.";
	}
	if (preview.status === "up-to-date") {
		return `Wiki update preview: all ${preview.pagesPlanned} planned page${preview.pagesPlanned === 1 ? "" : "s"} are up to date (0 pages to write).`;
	}
	if (preview.status === "nothing-to-continue") {
		return "Wiki continue preview: no pending wiki pages to continue.";
	}
	const hasUpperBound = preview.maxPagesToWrite > preview.pagesToWrite;
	const pageUnit = preview.pagesToWrite === 1 ? "page" : "pages";
	const pageNotes: string[] = [];
	if (hasUpperBound) {
		pageNotes.push("the planning pass decides");
	}
	if (preview.pendingPages > preview.pagesToWrite) {
		pageNotes.push(`capped from ${preview.pendingPages} pending`);
	}
	if (preview.pagesPlanned > 0 && preview.pagesPlanned !== preview.pagesToWrite) {
		pageNotes.push(`${preview.pagesPlanned} planned`);
	}
	if (preview.resumingStaging) {
		pageNotes.push("resuming staged checkpoint");
	}
	if (preview.needsPlanPass) {
		pageNotes.push("includes planning pass");
	}
	const pagesLine = hasUpperBound
		? `  pages: ${preview.pagesToWrite} to ${preview.maxPagesToWrite} pages${pageNotes.length > 0 ? ` (${pageNotes.join("; ")})` : ""}`
		: `  pages: ${preview.pagesToWrite} ${pageUnit} to write${pageNotes.length > 0 ? ` (${pageNotes.join("; ")})` : ""}`;
	const likelyTimeLabel = hasUpperBound ? `up to ${preview.likelyTime}` : preview.likelyTime;
	const likelyCostLabel =
		hasUpperBound && preview.likelyCost !== "not priced" ? `up to ${preview.likelyCost}` : preview.likelyCost;
	const lines = [
		`Wiki ${preview.action} preview${preview.depth ? ` (${preview.depth})` : ""}:`,
		pagesLine,
		`  model: ${preview.routeLabel}`,
		`  likely time: ${likelyTimeLabel}`,
		`  likely cost: ${likelyCostLabel}`,
	];
	if (options?.confirmCommand) {
		lines.push(`  confirm: ${options.confirmCommand}`);
	}
	for (const hint of options?.controlHints ?? []) {
		lines.push(`  ${hint}`);
	}
	return lines.join("\n");
}
