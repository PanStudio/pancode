// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `/report` where there is no review overlay to press send in (ACP, and the GUI that reads its catalog): the
 * preview is one command's text and sending is a second, deliberate command. Nothing here sends during a preview.
 */

import { sha256Hex } from "../../core/hash.js";
import type { NoticeLevel } from "../../core/views/notice-words.js";
import { rememberIdentity } from "./body.js";
import { type BuiltBundle, buildBundle, type ConsentScopes, consentText, saveBuiltBundle } from "./bundle.js";
import { REPORT_ID, type ReportDraft } from "./draft.js";
import type { ReportSessionFacts } from "./environment.js";
import { observeSession } from "./observe.js";
import { outboxEntry, updateOutbox } from "./outbox.js";
import {
	composeReportDraft,
	detectHostReportTransport,
	forgetReport,
	hostReportSendDeps,
	planReport,
	REPORT_THANKS,
	type ReportHostDeps,
	type ReportPlan,
	relatedLine,
	reportHostProbes,
	reportRows,
	resultLine,
	runReportSend,
	sentLine,
	upgradeHint,
} from "./plan.js";
import { readReportDraft, saveReportDraft } from "./store.js";
import { routeFor } from "./transport.js";
import type { ReportKind } from "./vocabulary.js";

export interface ReportTextReply {
	level: NoticeLevel;
	text: string;
	/** The draft the reply is about and its outbox state, for a client that builds its own dialog. */
	report?: { draftId: string; state: string };
}

export type ReportTextDuplicate = { comment: number } | "new";

/** A diagnostic bundle the reporter asked for and consented to on this call; there is no standing consent. */
export interface ReportTextBundle {
	scopes: ConsentScopes;
	transcript: { turns: number; toolOutput: boolean } | null;
	models: "keep" | "anonymize";
}

export interface ReportTextHost {
	plan(input: { kind: ReportKind | "security"; summary?: string; bundle?: ReportTextBundle }): Promise<ReportTextReply>;
	send(draftId: string, choices?: { duplicate?: ReportTextDuplicate }): Promise<ReportTextReply>;
	sendBatch(draftIds?: ReadonlyArray<string>): Promise<ReportTextReply>;
	status(): Promise<ReportTextReply>;
	forget(id: string): Promise<ReportTextReply>;
}

export interface ReportTextDeps extends ReportHostDeps {
	session?: () => { id: string; facts?: ReportSessionFacts } | null;
}

/** Body lines a text preview shows, so the actions, gates and send line still fit an ACP command result. */
const REPORT_TEXT_BODY_LINES = 150;

/** The plan as text: destination, title, the body in a fence, masks, the numbered actions and how to send it. */
function formatReportPlanText(plan: ReportPlan, draftId: string, bundle?: BuiltBundle): string {
	const body = plan.rendered.body.replace(/\n$/u, "");
	const fence = body.includes("```") ? "~~~~" : "```";
	const shownLines = body.split("\n").filter((line) => line.trim() !== "");
	const hidden = Math.max(0, shownLines.length - REPORT_TEXT_BODY_LINES);
	return [
		`${plan.postedAs === "writes a file" ? "Writes a file for" : "Goes to"} ${plan.destination} (${plan.postedAs}); nothing sent yet`,
		`Draft: ${draftId}`,
		`Title: ${plan.rendered.title}`,
		hidden > 0
			? `Body (${Buffer.byteLength(plan.rendered.body, "utf8")} bytes; this view leaves out blank lines and shows the first ${REPORT_TEXT_BODY_LINES} lines):`
			: `Body, exactly as it will be sent (${Buffer.byteLength(plan.rendered.body, "utf8")} bytes; this view leaves out blank lines):`,
		`${fence}markdown`,
		hidden > 0 ? shownLines.slice(0, REPORT_TEXT_BODY_LINES).join("\n") : body,
		fence,
		...(hidden > 0
			? [`${hidden} more body lines are not shown here; \`pancode report show ${draftId}\` shows the whole body.`]
			: []),
		plan.maskSummary,
		...(bundle === undefined ? ["No diagnostic bundle is attached."] : bundleLines(bundle)),
		...(plan.credit ? ["Credit: the report block asks for credit in the release notes (credit: yes)."] : []),
		"Sending will, in this order:",
		...plan.actions.map((action, index) => `  ${index + 1}. ${action}`),
		...(plan.rateWarning !== null ? [plan.rateWarning] : []),
		...(plan.gates.length > 0 ? ["Cannot send yet:", ...plan.gates.map((gate) => `  - ${gate}`)] : []),
		`Nothing was sent. To send: \`/report send ${draftId}\`. To change the text, run \`pancode report show ${draftId}\` in a terminal, or ask the agent to redraft.`,
	].join("\n");
}

/** The bundle a preview carries: its size and the recorded scope text; saved locally only on send. */
function bundleLines(built: BuiltBundle): string[] {
	const text = consentText();
	const { summary } = built;
	return [
		`A diagnostic bundle is attached (${summary.bytes} bytes, ${summary.records} telemetry records); once you send, it stays on this machine and this build does not upload it. Recorded scope (${summary.scopesGranted.join(" and ")}):`,
		...summary.scopesGranted.map((scope) => `  ${text[scope]}`),
		...(summary.transcript !== null ? [`  ${text.transcript}`] : []),
	];
}

/** Resolve explicit ids (deduplicated in order) or all pending drafts chronologically for ACP batch send. */
function resolveTextBatchDrafts(
	stateDir: string,
	draftIds?: ReadonlyArray<string>,
): { ok: true; drafts: ReportDraft[]; skipped: string[] } | { ok: false; reply: ReportTextReply } {
	const drafts: ReportDraft[] = [];
	const skipped: string[] = [];
	if (draftIds !== undefined && draftIds.length > 0) {
		const seen = new Set<string>();
		for (const id of draftIds) {
			if (seen.has(id)) continue;
			seen.add(id);
			if (!REPORT_ID.test(id)) return { ok: false, reply: { level: "error", text: `not a report id: ${id}` } };
			const entry = outboxEntry(stateDir, id);
			if (entry !== null && (entry.state === "sent" || entry.state === "withdrawn")) {
				skipped.push(`${id} is already ${entry.state}${entry.url !== null ? `: ${entry.url}` : ""}`);
				continue;
			}
			if (entry?.state === "sending") {
				skipped.push(`${id} is in state "sending"; run \`pancode report send ${id}\` in a terminal to check`);
				continue;
			}
			const saved = readReportDraft(stateDir, id);
			if (saved === null)
				return { ok: false, reply: { level: "error", text: `no saved draft ${id}; /report status lists them` } };
			drafts.push(saved);
		}
		return { ok: true, drafts, skipped };
	}
	for (const row of reportRows(stateDir)) {
		if (row.state !== "draft") continue;
		const saved = readReportDraft(stateDir, row.id);
		if (saved !== null) drafts.push(saved);
	}
	drafts.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { ok: true, drafts, skipped };
}

export function createReportTextHost(deps: ReportTextDeps): ReportTextHost {
	const env = deps.env ?? process.env;
	const { identity, findGh, offline } = reportHostProbes(deps, env);
	// The exact text this host last showed per draft. A draft saved elsewhere (the agent's report tool, a shell), or
	// rewritten on disk after its preview, is shown here again before any send, so an ACP send always follows a
	// preview of that exact text.
	const shown = new Map<string, string>();
	// The bundle each preview built and showed, saved only when that draft is sent.
	const bundles = new Map<string, BuiltBundle>();
	const digest = (rendered: { title: string; body: string }): string => sha256Hex(`${rendered.title}\0${rendered.body}`);

	return {
		async plan(input) {
			if (input.kind === "security") {
				const route = routeFor("security");
				return {
					level: "info",
					text: `Security problems go to a private advisory, not a public issue. Only the maintainers see it:\n${route.name === "security" ? route.url : ""}`,
				};
			}
			const current = deps.session?.() ?? null;
			const who = await identity();
			const composed = composeReportDraft({
				kind: input.kind,
				surface: "acp",
				// ACP has no editor, so the summary is also the "What happened" text.
				...(input.summary !== undefined ? { title: input.summary, happened: input.summary } : {}),
				session:
					current === null
						? null
						: {
								id: current.id,
								observations: observeSession(deps.stateDir, current.id),
								...(current.facts ? { facts: current.facts } : {}),
							},
				...(deps.now ? { now: deps.now() } : {}),
			});
			// Shown with this directory's identity, so a later resume elsewhere still masks what this preview masked.
			const draft = rememberIdentity(composed, who);
			let built: BuiltBundle | undefined;
			if (input.bundle !== undefined) {
				try {
					built = await buildBundle(draft, {
						consent: { scopes: input.bundle.scopes },
						...(input.bundle.transcript ? { transcript: input.bundle.transcript } : {}),
						identity: who,
						stateDir: deps.stateDir,
						models: input.bundle.models,
						write: false,
						...(deps.now ? { now: deps.now() } : {}),
					});
				} catch (error) {
					return {
						level: "error",
						text: `Nothing was attached or saved: ${error instanceof Error ? error.message : String(error)}`,
					};
				}
			}
			const plan = planReport(draft, { identity: who, transport: await offline(), stateDir: deps.stateDir });
			saveReportDraft(deps.stateDir, draft);
			updateOutbox(deps.stateDir, draft.id, {
				kind: draft.kind,
				title: plan.rendered.title,
				state: "draft",
				...(draft.sessionId !== null ? { sessionId: draft.sessionId } : {}),
			});
			shown.set(draft.id, digest(plan.rendered));
			if (built !== undefined) bundles.set(draft.id, built);
			else bundles.delete(draft.id);
			return {
				level: plan.gates.length > 0 ? "warn" : "info",
				text: formatReportPlanText(plan, draft.id, built),
				report: { draftId: draft.id, state: "draft" },
			};
		},

		async send(draftId, choices = {}) {
			const entry = outboxEntry(deps.stateDir, draftId);
			if (entry !== null && (entry.state === "sent" || entry.state === "withdrawn"))
				return {
					level: "info",
					text: `${draftId} is already ${entry.state}${entry.url !== null ? `: ${entry.url}` : ""}`,
					report: { draftId, state: entry.state },
				};
			const draft = readReportDraft(deps.stateDir, draftId);
			if (draft === null) return { level: "error", text: `no saved draft ${draftId}; /report status lists them` };
			// An agent's draft is sent only from the operator's terminal review, here as in the CLI.
			if (draft.origin === "agent")
				return {
					level: "warn",
					text: `Nothing was sent. An agent's draft is reviewed in a terminal: run \`pancode report send ${draftId}\` yourself.`,
					report: { draftId, state: "draft" },
				};
			const who = await identity();
			const plan = planReport(draft, { identity: who, transport: { kind: "file" }, stateDir: deps.stateDir });
			if (plan.gates.length > 0)
				return {
					level: "warn",
					text: [
						`Nothing was sent. ${draftId} cannot be sent yet:`,
						...plan.gates.map((gate) => `  - ${gate}`),
						`Run \`pancode report send ${draftId}\` in a terminal to edit it.`,
					].join("\n"),
					report: { draftId, state: "draft" },
				};
			const seen = shown.get(draftId);
			if (seen !== digest(plan.rendered)) {
				shown.set(draftId, digest(plan.rendered));
				const preview = planReport(draft, { identity: who, transport: await offline(), stateDir: deps.stateDir });
				const lead =
					seen === undefined
						? `${draftId} was not shown here before, so here it is first.`
						: `Nothing was sent. ${draftId} changed since it was shown here, so here it is again.`;
				return {
					level: "info",
					text: `${lead}\n${formatReportPlanText(preview, draftId, bundles.get(draftId))}`,
					report: { draftId, state: "draft" },
				};
			}
			const built = bundles.get(draftId);
			if (built !== undefined) saveBuiltBundle(deps.stateDir, draft, built, deps.now?.());
			const gh = await findGh();
			const transport = await detectHostReportTransport(deps, env, gh);
			let matches: string[] = [];
			const outcome = await runReportSend(
				draft,
				plan.rendered,
				hostReportSendDeps({
					deps,
					env,
					identity: who,
					transport,
					choices,
					includeReplyCheck: false,
					onDuplicate: (verdict, allowed, number) => {
						matches = [
							"This may already be reported:",
							`  ${"issue" in verdict ? relatedLine(verdict.issue) : ""}`,
							...(verdict.kind === "upgrade"
								? [`  You are on ${verdict.installed}; the latest is ${verdict.latest}. Upgrading first may fix it.`]
								: []),
							"Nothing was sent. Choose one:",
							...(allowed.includes("comment") ? [`  /report send ${draftId} --comment ${number}`] : []),
							...(allowed.includes("new") ? [`  /report send ${draftId} --new`] : []),
							"  or do nothing",
						];
					},
				}),
			);
			if (outcome.kind === "stopped")
				return { level: "warn", text: matches.join("\n"), report: { draftId: outcome.draft.id, state: "draft" } };
			const result = outcome.result;
			const state = outboxEntry(deps.stateDir, outcome.draft.id)?.state ?? "draft";
			return {
				level: result.status === "failed" ? "error" : "success",
				text: result.status === "failed" ? sentLine(outcome) : `${sentLine(outcome)}\n${REPORT_THANKS}`,
				report: { draftId: outcome.draft.id, state },
			};
		},

		async sendBatch(draftIds) {
			const resolved = resolveTextBatchDrafts(deps.stateDir, draftIds);
			if (!resolved.ok) return resolved.reply;
			const { drafts, skipped } = resolved;
			if (drafts.length === 0) {
				const text =
					skipped.length > 0
						? `Nothing to send.\n${skipped.join("\n")}`
						: "No unsent drafts to send; /report status lists them.";
				return { level: "info", text };
			}
			// Strict R-12 boundary: never send agent-origin drafts over ACP; check before any probe or transport call.
			const agentDrafts = drafts.filter((draft) => draft.origin === "agent");
			if (agentDrafts.length > 0) {
				const command =
					draftIds !== undefined && draftIds.length > 0
						? `pancode report send ${drafts.map((draft) => draft.id).join(" ")}`
						: "pancode report send --all";
				return {
					level: "warn",
					text: `Nothing was sent. Agent-drafted reports (${agentDrafts.map((draft) => draft.id).join(", ")}) must be reviewed in a terminal: run \`${command}\` yourself.`,
				};
			}
			const who = await identity();
			const planned = drafts.map((draft) => ({
				draft,
				plan: planReport(draft, { identity: who, transport: { kind: "file" }, stateDir: deps.stateDir }),
			}));
			const gated = planned.filter((item) => item.plan.gates.length > 0);
			if (gated.length > 0) {
				return {
					level: "warn",
					text: [
						"Nothing was sent. Some drafts cannot be sent yet:",
						...gated.flatMap((item) => [
							`  ${item.draft.id}:`,
							...item.plan.gates.map((gate) => `    - ${gate}`),
							`    Run \`pancode report send ${item.draft.id}\` in a terminal to edit it.`,
						]),
					].join("\n"),
				};
			}
			const unshown = planned.filter((item) => shown.get(item.draft.id) !== digest(item.plan.rendered));
			if (unshown.length > 0) {
				const previewTransport = await offline();
				const blocks: string[] = ["Nothing was sent. Previewing drafts not yet shown here (or changed since last shown):"];
				for (const item of unshown) {
					shown.set(item.draft.id, digest(item.plan.rendered));
					const preview = planReport(item.draft, { identity: who, transport: previewTransport, stateDir: deps.stateDir });
					blocks.push("", formatReportPlanText(preview, item.draft.id, bundles.get(item.draft.id)));
				}
				const resend =
					draftIds !== undefined && draftIds.length > 0
						? `/report send ${drafts.map((draft) => draft.id).join(" ")}`
						: "/report send --all";
				blocks.push("", `Run \`${resend}\` again to send all ${drafts.length} drafts.`);
				return { level: "info", text: blocks.join("\n") };
			}
			const gh = await findGh();
			const transport = await detectHostReportTransport(deps, env, gh);
			const lines: string[] = [...skipped];
			let anyFailed = false;
			let anyStopped = false;
			let anySucceeded = false;
			let hint: string | null = null;
			for (const item of planned) {
				const built = bundles.get(item.draft.id);
				if (built !== undefined) saveBuiltBundle(deps.stateDir, item.draft, built, deps.now?.());
				let duplicateHint = "";
				try {
					const outcome = await runReportSend(
						item.draft,
						item.plan.rendered,
						hostReportSendDeps({
							deps,
							env,
							identity: who,
							transport,
							choices: {},
							includeReplyCheck: false,
							onDuplicate: (verdict, allowed, number) => {
								const issue = "issue" in verdict ? relatedLine(verdict.issue) : "";
								const choices = [
									...(allowed.includes("comment") ? [`/report send ${item.draft.id} --comment ${number}`] : []),
									...(allowed.includes("new") ? [`/report send ${item.draft.id} --new`] : []),
								];
								duplicateHint = `may duplicate ${issue}${choices.length > 0 ? ` (${choices.join(" or ")})` : ""}`;
							},
						}),
					);
					if (outcome.kind === "stopped") {
						anyStopped = true;
						lines.push(`${item.draft.id}: stopped (${duplicateHint || "duplicate match"})`);
					} else if (outcome.result.status === "failed") {
						anyFailed = true;
						lines.push(`${item.draft.id}: ${resultLine(outcome.result)}`);
					} else {
						anySucceeded = true;
						hint ??= upgradeHint(outcome);
						lines.push(`${item.draft.id}: ${resultLine(outcome.result)}`);
					}
				} catch (error) {
					anyFailed = true;
					lines.push(`${item.draft.id}: Not sent: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			if (hint !== null) lines.push(hint);
			if (anySucceeded) lines.push(REPORT_THANKS);
			return {
				level: anyFailed ? "error" : anyStopped ? "warn" : "success",
				text: lines.join("\n"),
			};
		},

		async status() {
			const rows = reportRows(deps.stateDir);
			if (rows.length === 0) return { level: "info", text: "no reports yet; /report bug <summary> starts one" };
			const lines = ["id | state | kind | title | url"];
			for (const row of rows)
				lines.push(
					[
						row.id,
						row.state,
						row.kind,
						row.title,
						row.url ?? "",
						...(row.lastSeen !== null ? [`GitHub: ${row.lastSeen}`] : []),
					].join(" | "),
				);
			return { level: "info", text: lines.join("\n") };
		},

		async forget(id) {
			const result = forgetReport(deps.stateDir, id);
			if (!result.ok) return { level: "error", text: result.reason };
			return { level: "success", text: result.message };
		},
	};
}
