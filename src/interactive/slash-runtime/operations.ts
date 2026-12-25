// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The slash runtime's session and context operations: `/export`, `/context init`, reset, recall and refresh, run
 * verification, and the chat submissions a command hands to the chat loop.
 */

import { join, relative, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { dateLocal } from "../../core/format-time.js";
import { GLYPH } from "../../core/glyphs.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { ensureProjectIgnore } from "../../core/project-ignore.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { sessionTelemetryContext } from "../../core/telemetry/context.js";
import { isRecord } from "../../core/type-guards.js";
import { runOperatorRecall } from "../../domains/context/working-set/operator-recall.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { writePromptExport } from "../../domains/session/transcript-export.js";
import { filterEntriesToActivePath } from "../../domains/session/tree/active-path.js";
import { stripTerminalSequences } from "../../engine/tui.js";
import { withContinuityReplay } from "../../session-control/model-session-replay.js";
import type { SlashCommandContext } from "../../session-control/slash-command-types.js";
import { verifyRunRecordReport } from "../../session-control/view-artifacts/run-verification.js";
import { createChatPanel } from "../chat-panel.js";
import { rehydrateChatPanelFromTurns } from "../chat-renderer.js";
import { type HtmlSessionExportTurn, renderSessionHtmlWithStatsAsync } from "../export-html/index.js";
import type { SlashRuntimeScope } from "./scope.js";

const EXPORT_RENDER_WIDTH = 100;

function splitEntriesIntoTurns(entries: ReadonlyArray<SessionEntry>): Array<{ entries: SessionEntry[]; at?: string }> {
	const groups: Array<{ entries: SessionEntry[]; at?: string }> = [];
	for (const entry of entries) {
		const isUserTurn =
			entry.kind === "message" && entry.role === "user" && !(isRecord(entry.payload) && entry.payload.synthetic === true);
		if (isUserTurn || groups.length === 0) {
			groups.push({ entries: [entry], ...(entry.timestamp ? { at: entry.timestamp } : {}) });
		} else {
			groups[groups.length - 1]?.entries.push(entry);
		}
	}
	return groups;
}

/** Longest run of consecutive backticks in the rendered transcript, for fence sizing. */
function longestBacktickRun(lines: ReadonlyArray<string>): number {
	let longest = 0;
	for (const line of lines) {
		for (const run of line.match(/`+/gu) ?? []) longest = Math.max(longest, run.length);
	}
	return longest;
}

export function createSlashOperations(
	scope: Pick<
		SlashRuntimeScope,
		| "deps"
		| "cwd"
		| "appendCommandNotice"
		| "submit"
		| "activeDraft"
		| "latestAdmission"
		| "activeAdmissionSignal"
		| "activeAdmissionCaptured"
		| "activeOperatorText"
		| "latestLocalOperation"
	>,
): Pick<
	SlashCommandContext,
	| "exportTranscript"
	| "runInit"
	| "runContextClear"
	| "runContextRecall"
	| "runContextRefresh"
	| "verifyRun"
	| "listWorkerRuns"
	| "submitOperatorNote"
	| "operatorMemory"
	| "submitChat"
	| "runLocalOperation"
	| "render"
> {
	const { deps, cwd, appendCommandNotice } = scope;
	const { submitExpanded, admitChat } = scope.submit;
	let activeContextInit = false;
	return {
		exportTranscript: ({ path: pathArg, prompts }) => {
			const sessionId = deps.chat.getSessionId();
			if (!sessionId) {
				appendCommandNotice("error", "[/export] no active session to export");
				return;
			}
			if (prompts) {
				try {
					const result = writePromptExport({
						sessions: [
							{
								sessionId,
								name: deps.session?.current()?.name ?? null,
								entries: deps.readStructuredEntries(sessionId),
								leafTurnId: deps.session?.leafId(sessionId) ?? null,
							},
						],
						cwd: cwd(),
						...(deps.now ? { now: deps.now } : {}),
						...(pathArg === undefined ? {} : { path: pathArg }),
					});
					appendCommandNotice(result.level, `[/export] ${result.text}`);
				} catch (err) {
					appendCommandNotice("error", `[/export] ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			// The async body runs synchronously up to its first await, so the capture below still happens at dispatch and a
			// failure in it still ends as an error notice.
			return (async () => {
				// What the export reads about the session is captured at dispatch, so a
				// session switch while it renders cannot redirect it. It is scoped to the
				// leaf the session is on, the same way /resume replays (issue #107): with
				// a /tree pin persisted and not yet extended, the file still holds the
				// abandoned branch after the pin, and an unscoped rehydrate exported it as
				// ordinary history (issue #109). No session contract means no pin can
				// exist for this reader, so the file replays whole.
				const leafTurnId = deps.session?.leafId(sessionId) ?? null;
				const sessionMeta = deps.session?.current() ?? null;
				const telemetry = deps.getTelemetry?.() ?? null;
				// The operator names this file by the day they ran the export, so the
				// date in it is their calendar date. The header below keeps the ISO
				// instant, which is the machine-readable half of the same fact.
				const exportedAt = deps.now?.() ?? new Date();
				const workspace = resolve(cwd());
				const requestedPath = pathArg?.trim() ?? "";
				const markdown = requestedPath.toLowerCase().endsWith(".md");
				const projectRoot = requestedPath.length === 0 ? pancodeProjectRoot(workspace, "exports") : null;
				const target =
					projectRoot !== null
						? join(projectRoot, ".pancode", "exports", `${sessionId}-${dateLocal(exportedAt)}.html`)
						: resolve(workspace, requestedPath);
				appendCommandNotice("info", `[/export] exporting session ${sessionId}${GLYPH.ellipsis}`);
				// Commit the notice frame before synchronous transcript rendering holds the event loop.
				await deps.settleVisibleFrame?.("export-notice");
				const turns = deps.readStructuredEntries(sessionId);
				// Same pure render pipeline as the live panel and /resume replay: a
				// throwaway panel is rehydrated from the ledger under the verbose
				// transcript detail policy (every body open, full receipts) with no
				// operator overrides, and rendered at a stable width. HTML converts
				// the resulting ANSI presentation to inline styles; Markdown keeps the
				// prior plain-text fenced transcript. Code blocks drop Pi's fence
				// rows, which the live transcript keeps, so they neither show as
				// border characters in HTML nor widen the Markdown outer fence.
				const exportPanelOptions: Parameters<typeof createChatPanel>[0] = {
					unboundedToolBodies: true,
					bareCodeFences: true,
					getOutputStyle: () => "detailed",
					...(deps.getTelemetry ? { getTelemetry: () => telemetry } : {}),
				};
				const exportPanel = createChatPanel(exportPanelOptions);
				const replaySession = deps.session ? { current: () => sessionMeta } : undefined;
				const fullReplayOptions = withContinuityReplay(
					turns,
					{
						unboundedToolBodies: true,
						includePreCompaction: true,
						...(leafTurnId ? { activeLeafTurnId: leafTurnId } : {}),
					},
					replaySession,
				);
				// The export shows the same continuity the model sees, resolved from
				// the same ledger through the same helper, so the two cannot drift.
				// It is labelled as assistant handoff text and is never rendered as an
				// operator turn.
				rehydrateChatPanelFromTurns(exportPanel, turns, fullReplayOptions);
				// Each phase below hands the loop back before it starts, so keys typed meanwhile are read between them (TUI-10).
				await nextTurn();
				const ansiLines = exportPanel.render(EXPORT_RENDER_WIDTH);
				await nextTurn();
				let body: string;
				let truncationSummary: string | undefined;
				if (markdown) {
					const lines = ansiLines.map(stripTerminalSequences);
					// The fence has to be longer than the longest backtick run the
					// transcript contains, or a body that includes its own fence closes
					// the block early and the rest of the session renders as Markdown.
					// A handoff note is assistant-authored prose that routinely carries
					// fenced code, so this is reachable content, not a hypothetical.
					const fence = "`".repeat(Math.max(3, longestBacktickRun(lines) + 1));
					const header = [`# PanCode session ${sessionId}`, "", `Exported ${exportedAt.toISOString()}`, "", `${fence}text`];
					body = `${[...header, ...lines, fence, ""].join("\n")}`;
				} else {
					let rendered = await renderSessionHtmlWithStatsAsync({
						sessionId,
						exportedAt: exportedAt.toISOString(),
						ansiLines,
					});
					if (rendered.truncated) {
						const activeBranch = filterEntriesToActivePath(turns, leafTurnId ?? undefined);
						const turnGroups = splitEntriesIntoTurns(activeBranch);
						if (turnGroups.length > 1) {
							const renderedTurns: HtmlSessionExportTurn[] = [];
							for (const [index, group] of turnGroups.entries()) {
								const panel = createChatPanel(exportPanelOptions);
								const sliceEntries = index === 0 ? group.entries.slice(0, 1) : group.entries;
								rehydrateChatPanelFromTurns(panel, sliceEntries, {
									unboundedToolBodies: true,
									includePreCompaction: true,
									...(index === 0 && fullReplayOptions.continuityBlocks !== undefined
										? { continuityBlocks: fullReplayOptions.continuityBlocks }
										: {}),
								});
								renderedTurns.push({ lines: panel.render(EXPORT_RENDER_WIDTH), ...(group.at ? { at: group.at } : {}) });
								if (index % 32 === 31) await nextTurn();
							}
							rendered = await renderSessionHtmlWithStatsAsync({
								sessionId,
								exportedAt: exportedAt.toISOString(),
								ansiLines: [],
								turns: renderedTurns,
							});
						}
						if (rendered.truncated && rendered.keptTurns !== undefined && rendered.totalTurns !== undefined) {
							truncationSummary = `truncated: kept ${rendered.keptTurns.toLocaleString("en-US")} of ${rendered.totalTurns.toLocaleString("en-US")} turns; use markdown export for all`;
						} else if (rendered.truncated) {
							truncationSummary = "truncated to HTML size limit; use markdown export for all";
						}
					}
					body = rendered.html;
				}
				if (projectRoot !== null) ensureProjectIgnore(projectRoot);
				// A transcript is as private as the session file it copies.
				safeResourceWrite(target, body, { encoding: "utf8", mode: 0o600 });
				const fromWorkspace = relative(workspace, target);
				const shownPath = relativePathEscapes(fromWorkspace) ? target : fromWorkspace || ".";
				appendCommandNotice(
					truncationSummary !== undefined ? "warn" : "success",
					truncationSummary !== undefined
						? `[/export] wrote ${shownPath} (${truncationSummary})`
						: `[/export] wrote ${body.split("\n").length - 1} lines to ${shownPath}`,
				);
			})().catch((err) => {
				appendCommandNotice("error", `[/export] ${err instanceof Error ? err.message : String(err)}`);
			});
		},
		runInit: (options) => {
			const onInit = deps.onInit;
			if (!onInit) {
				deps.io.stderr("[/context init] context init not wired; pass onInit to startInteractive\n");
				return;
			}
			if (activeContextInit) {
				deps.io.stderr("[/context init] bootstrap already running\n");
				return;
			}
			activeContextInit = true;
			// The operation's result card carries what init wrote and warned about,
			// so this call asks for no output channel of its own.
			void Promise.resolve()
				.then(() => onInit(options))
				.then(() => {
					if (!options.preview) deps.dismissContextBootstrapNotices();
					deps.refreshFooter();
				})
				.catch((err) => {
					appendCommandNotice("error", `[/context init] ${err instanceof Error ? err.message : String(err)}`);
				})
				.finally(() => {
					activeContextInit = false;
					deps.requestRender();
				});
		},
		runContextClear: () => {
			if (!deps.onContextClear) {
				deps.io.stderr("[/context reset] context reset not wired; pass onContextClear to startInteractive\n");
				return;
			}
			deps.openContextReset();
		},
		...(deps.session
			? {
					runContextRecall: (ref: string) => {
						const session = deps.session;
						if (!session) return;
						// The operation's result card states a failed recall, so the error
						// notice below only covers a run that never reported one.
						let reported = false;
						const outcome = runOperatorRecall(ref, {
							getSessionId: () => session.current()?.id ?? null,
							onActivity: (event) => {
								if (event.operation?.outcome !== undefined) reported = true;
								deps.bus.emit("context.activity_changed", event);
							},
							hasSession: () => session.current() !== null,
							readEntries: () => {
								const sessionId = deps.chat.getSessionId();
								return sessionId ? deps.readStructuredEntries(sessionId) : [];
							},
							activeLeafTurnId: () => {
								const meta = session.current();
								return meta ? (session.leafId(meta.id) ?? undefined) : undefined;
							},
							appendEntry: (entry) => session.appendEntry(entry),
							onRecalled: (payload) =>
								deps.bus.emit("context.recalled", payload, sessionTelemetryContext(session.current()?.id)),
							...(deps.now ? { now: () => (deps.now?.() ?? new Date()).getTime() } : {}),
						});
						if (!outcome.ok) {
							if (!reported) appendCommandNotice("error", outcome.message);
							return;
						}
						appendCommandNotice("success", outcome.headline);
						// The body is transcript output, not a notice: notices collapse
						// newlines, and a recalled build log is worth nothing on one line.
						// It is a replay block either way, so it never enters model context.
						deps.io.stdout(`${outcome.body}\n`);
						deps.requestRender();
					},
				}
			: {}),
		runContextRefresh: () => {
			if (!deps.onContextRefresh) {
				deps.io.stderr("[/context refresh] context refresh not wired; pass onContextRefresh to startInteractive\n");
				return;
			}
			void deps
				.onContextRefresh()
				.catch((err) => {
					const msg = err instanceof Error ? err.message : String(err);
					deps.io.stderr(`[/context refresh] ${msg}\n`);
				})
				.finally(deps.requestRender);
		},
		verifyRun: (runId) => verifyRunRecordReport(deps.stateDir, runId),
		...(deps.listWorkerRuns ? { listWorkerRuns: deps.listWorkerRuns } : {}),
		// The user-turn path, minus expansion. A worker's answer is literal text:
		// running it through the prompt, skill, and @file expanders would let a
		// worker's output name a file the operator never mentioned.
		submitOperatorNote: (text) =>
			void submitExpanded({ text, images: [], workingContextPaths: [], pendingSkillRequests: [], workerResult: true }),
		...(deps.chat.operatorMemory ? { operatorMemory: deps.chat.operatorMemory } : {}),
		submitChat: (text) => {
			const draft = scope.activeDraft;
			scope.activeDraft = undefined;
			if (draft) draft.claimed = true;
			scope.latestAdmission = admitChat(
				text,
				scope.activeAdmissionSignal,
				scope.activeAdmissionCaptured,
				scope.activeOperatorText,
				draft,
			);
		},
		runLocalOperation: (operation) => {
			scope.latestLocalOperation = scope.latestLocalOperation.catch(() => undefined).then(operation);
		},
		render: deps.requestRender,
	};
}
