// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { answerView, asideBlock, draftCounts, draftsView } from "../client/chat/aside-model.js";
import type { Attachment } from "../client/chat/attachments-model.js";
import {
	acceptsType,
	admitAttachment,
	attachmentRefusal,
	attachmentSize,
	attachmentSummary,
	decodeTextFile,
	fittedSize,
} from "../client/chat/attachments-model.js";
import { branchView } from "../client/chat/branch-model.js";
import { slashNotice } from "../client/chat/composer-model.js";
import { contextView } from "../client/chat/context-model.js";
import { contextWorkView } from "../client/chat/context-work-model.js";
import { handoffDone, handoffRefusal } from "../client/chat/handoff-model.js";
import {
	pressRestore,
	REWIND_EMPTY,
	REWIND_RESUME,
	REWIND_RUNNING,
	REWIND_UNAVAILABLE,
	restoreBlocked,
	restoreButton,
	rewindEmpty,
	rewindUnavailable,
	snapshotDiffers,
	snapshotTurn,
	snapshotWhy,
} from "../client/chat/rewind-model.js";
import { MENU_FORMS, UNLISTED_COMMANDS } from "../client/chat/slash-actions.js";
import type { SlashFacts } from "../client/chat/slash-model.js";
import {
	aliasEntries,
	argumentHint,
	exactEntry,
	extensionEntries,
	filterSlashEntries,
	parseSlashLine,
	promptEntries,
	resolveAlias,
	SLASH_ALIASES,
	slashEntries,
} from "../client/chat/slash-model.js";
import { descriptionParts, visualActions } from "../client/chat/visual-actions-model.js";
import type { Notice } from "../client/design/notification-model.js";
import { problemHeading, problemNotice, withNotice } from "../client/design/notification-model.js";
import { revealScroll } from "../client/interaction/reveal-model.js";
import { rowAfterKey } from "../client/interaction/row-keys-model.js";
import type { SearchDraft } from "../client/shell/search-draft-model.js";
import { observed, startDraft, typed } from "../client/shell/search-draft-model.js";
import { answeredInOverview, answeredTurns, RENAME_AFTER_ANSWER, renameBlocker } from "../client/shell/shell-model.js";
import type { CallsReportDto, CostReportDto, WhyStoppedDto } from "../client/telemetry/session-journal-model.js";
import { projectCalls, projectCostGroups, projectWhyStopped } from "../client/telemetry/session-journal-model.js";
import type { CacheBreak } from "../client/telemetry/timeline-model.js";
import { TIMELINE_KINDS, timelineKinds, timelinePage, timelineRows } from "../client/telemetry/timeline-model.js";
import {
	TURN_FILE_MAX,
	TURN_FILE_MAX_BYTES,
	TURN_IMAGE_MAX,
	TURN_IMAGES_MAX_BASE64,
} from "../contracts/attachments.js";
import type { SessionTree } from "../contracts/branches.js";
import { ProblemCode } from "../contracts/common.js";
import type { WireContextLedger } from "../contracts/context-ledger.js";
import type { ContextOperation } from "../contracts/context-work.js";
import type { Quantity, TimelineEntry } from "../contracts/wire.js";
import { withLedgerDisplay } from "../server/services/context-display.js";

describe("aside-model", () => {
	const capability = {
		version: 1 as const,
		ask: "_pancode/aside/ask",
		draft: "_pancode/aside/draft",
		cancel: "_pancode/aside/cancel",
		draftCounts: { min: 1, max: 4, default: 3 },
	};

	test("an aside is offered by an open conversation whose agent announced it, running or not", () => {
		assert.match(asideBlock(undefined, true) ?? "", /cannot answer beside/);
		assert.match(asideBlock(capability, false) ?? "", /not open/);
		assert.equal(asideBlock(capability, true), null);
	});

	test("draft counts start at two, because one draft has nothing to be judged against", () => {
		assert.deepEqual(draftCounts(capability), { counts: [2, 3, 4], initial: 3 });
		assert.deepEqual(draftCounts({ ...capability, draftCounts: { min: 1, max: 2, default: 1 } }), {
			counts: [2],
			initial: 2,
		});
	});

	test("an answer reads as answered, canceled, refused or failed, and says when it was cut", () => {
		assert.deepEqual(answerView({ status: "answered", text: "README.md", truncated: false }), {
			tone: "success",
			word: "Answered",
			text: "README.md",
			note: "Not added to the conversation.",
		});
		assert.equal(answerView({ status: "aborted", text: "Part", truncated: false }).word, "Canceled");
		assert.match(answerView({ status: "answered", text: "x", truncated: true }).note, /shortened/);
		assert.deepEqual(answerView({ status: "refused", reason: "a turn is in flight" }), {
			tone: "warn",
			word: "Not asked",
			text: null,
			note: "a turn is in flight",
		});
		assert.equal(answerView({ status: "failed", reason: "endpoint reset" }).tone, "fail");
	});

	test("drafts show the judge's pick and shares, or why there is no judgment", () => {
		const judged = draftsView({
			status: "drafted",
			aborted: false,
			candidates: [
				{ label: "A", status: "drafted", text: "Table.", truncated: false },
				{ label: "B", status: "drafted", text: "List.", truncated: false },
			],
			judgment: {
				status: "judged",
				picked: "A",
				probabilities: { A: 0.7, B: 0.3 },
				sound: { A: true, B: null },
				source: "jev/sys1",
				elapsedMs: 264,
			},
		});
		assert.equal(judged.summary, "jev/sys1 picked A in 264 ms.");
		assert.deepEqual(
			judged.cards.map((card) => [card.label, card.picked, card.share, card.sound]),
			[
				["A", true, "70%", "Sound"],
				["B", false, "30%", "Undecided"],
			],
		);
		const unjudged = draftsView({
			status: "drafted",
			aborted: false,
			candidates: [
				{ label: "A", status: "drafted", text: "Table.", truncated: false },
				{ label: "B", status: "failed", reason: "endpoint reset" },
			],
			judgment: { status: "unjudged", reason: "not judged: a draft failed or came back empty" },
		});
		assert.equal(unjudged.summary, "Not judged: a draft failed or came back empty.");
		assert.deepEqual(unjudged.cards[1], {
			label: "B",
			picked: false,
			share: null,
			sound: null,
			text: null,
			failed: "endpoint reset",
			truncated: false,
		});
		assert.equal(draftsView({ status: "drafted", aborted: true, candidates: [] }).summary, "Canceled before a judgment.");
		assert.equal(
			draftsView({ status: "refused", reason: "a turn is in flight" }).summary,
			"Not drafted: a turn is in flight.",
		);
	});
});

describe("attachments-model", () => {
	const image = (id: string, length: number): Attachment => ({
		id,
		kind: "image",
		name: `${id}.png`,
		mimeType: "image/png",
		data: "A".repeat(length),
		width: 10,
		height: 10,
	});

	const file = (id: string, text: string): Attachment => ({
		id,
		kind: "file",
		name: `${id}.md`,
		text,
		bytes: new TextEncoder().encode(text).length,
	});

	test("only the types the agent can read are offered", () => {
		for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) assert.equal(acceptsType(type), true);
		for (const type of ["image/svg+xml", "image/heic", "application/pdf", ""]) assert.equal(acceptsType(type), false);
	});

	test("large images are drawn down to the longest edge and small ones are left alone", () => {
		assert.deepEqual(fittedSize(4000, 3000), { width: 1568, height: 1176 });
		assert.deepEqual(fittedSize(1000, 3136), { width: 500, height: 1568 });
		assert.deepEqual(fittedSize(800, 600), { width: 800, height: 600 });
		assert.deepEqual(fittedSize(0, 0), { width: 1, height: 1 });
	});

	test("a request stops at the image count and at the bytes one agent line can carry", () => {
		const full = Array.from({ length: TURN_IMAGE_MAX }, (_, index) => image(`i${index}`, 10));
		assert.match(String(admitAttachment(full, image("next", 10)).ok === false && "refused"), /refused/);
		const heavy = [image("big", TURN_IMAGES_MAX_BASE64 - 100)];
		const refused = admitAttachment(heavy, image("more", 200));
		assert.equal(refused.ok, false);
		assert.match(refused.ok ? "" : refused.reason, /more\.png would make this request too large/);
		assert.equal(admitAttachment(heavy, image("fits", 100)).ok, true);
	});

	test("attachments are summarized in words and refused while a turn runs", () => {
		assert.equal(attachmentSummary([]), "");
		assert.equal(attachmentSummary([image("a", 4096)]), "1 image, about 3 KiB");
		assert.equal(attachmentRefusal([image("a", 4)], false), null);
		assert.equal(attachmentRefusal([], true), null);
		assert.match(attachmentRefusal([image("a", 4)], true) ?? "", /Attachments go with a new request/);
	});

	test("a text file is read as UTF-8 text or refused with the reason, before anything is sent", () => {
		const encode = (text: string) => new TextEncoder().encode(text);
		const read = decodeTextFile("notes.md", encode("# Soil\nsample A: 4.2\n"));
		assert.deepEqual(read, { ok: true, text: "# Soil\nsample A: 4.2\n", bytes: 21 });
		const binary = decodeTextFile("photo.bin", new Uint8Array([0x50, 0x4b, 0x00, 0x03]));
		assert.match(binary.ok ? "" : binary.reason, /photo\.bin is not a text file/);
		const latin1 = decodeTextFile("old.txt", new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
		assert.match(latin1.ok ? "" : latin1.reason, /old\.txt is not UTF-8 text/);
		const control = decodeTextFile("term.log", encode("ok\u001b[31mred"));
		assert.match(control.ok ? "" : control.reason, /term\.log is not a text file/);
		const huge = decodeTextFile("dump.csv", new Uint8Array(TURN_FILE_MAX_BYTES + 1).fill(0x61));
		assert.match(huge.ok ? "" : huge.reason, /dump\.csv is larger than/);
		// Checked before the size cap: a PDF of any size attaches through an @path reference (#438).
		const paper = new Uint8Array(TURN_FILE_MAX_BYTES + 1);
		paper.set(encode("%PDF-1.7\n"));
		const pdf = decodeTextFile("paper.pdf", paper);
		assert.match(pdf.ok ? "" : pdf.reason, /paper\.pdf is a PDF\. Type @ and its path/);
	});

	test("files and images share one request budget, counted as the bytes the agent line will carry", () => {
		const files = Array.from({ length: TURN_FILE_MAX }, (_, index) => file(`f${index}`, "x"));
		const counted = admitAttachment(files, file("next", "x"));
		assert.match(counted.ok ? "" : counted.reason, /at most 4 files/);
		// Four images do not use up the file slots, and the reverse.
		const images = Array.from({ length: TURN_IMAGE_MAX }, (_, index) => image(`i${index}`, 10));
		assert.equal(admitAttachment(images, file("notes", "x")).ok, true);
		assert.equal(admitAttachment(files, image("shot", 10)).ok, true);
		// Escaping can double a file's bytes on the wire, so a file weighs twice its size.
		const heavy = [image("big", TURN_IMAGES_MAX_BASE64 - 100)];
		assert.equal(admitAttachment(heavy, file("half", "x".repeat(50))).ok, true);
		const over = admitAttachment(heavy, file("over", "x".repeat(51)));
		assert.match(over.ok ? "" : over.reason, /over\.md would make this request too large/);
	});

	test("mixed attachments are summarized by kind", () => {
		assert.equal(attachmentSummary([file("a", "x".repeat(2048))]), "1 file, about 2 KiB");
		assert.equal(
			attachmentSummary([image("a", 4096), file("b", "x".repeat(1024)), file("c", "y")]),
			"1 image and 2 files, about 4 KiB",
		);
		assert.match(attachmentRefusal([file("a", "x")], true) ?? "", /Attachments go with a new request/);
	});

	test("a small attachment reads in bytes, never as 0 KiB", () => {
		// A 64×64 PNG is a few hundred bytes.
		assert.equal(attachmentSummary([image("a", 400)]), "1 image, about 300 bytes");
		assert.equal(attachmentSize(1), "1 byte");
		assert.equal(attachmentSize(1023), "1023 bytes");
		assert.equal(attachmentSize(1024), "1 KiB");
	});
});

describe("branch-model", () => {
	type Node = SessionTree["nodes"][number];
	const node = (id: string, parentId: string | null, kind: Node["kind"], active: boolean, preview: string | null = id) =>
		({ id, parentId, kind, at: "2026-09-26T09:00:00.000Z", label: null, preview, active, selectable: true }) as Node;

	const tree = (nodes: Node[], leafId: string | null): SessionTree => ({
		version: 1,
		sessionId: "s1",
		leafId,
		parentSessionId: null,
		parentTurnId: null,
		nodes,
		truncated: false,
	});

	test("branches indent only where a turn continues more than once, and tool steps fold into replies", () => {
		const view = branchView(
			tree(
				[
					node("u1", null, "user", true, "Survey the site"),
					node("c1", "u1", "tool_call", true),
					node("r1", "c1", "tool_result", true),
					node("a1", "r1", "assistant", true, "Two samples found"),
					node("u2", "a1", "user", false, "Measure the first"),
					node("a2", "u2", "assistant", false),
					node("u3", "a1", "user", true, "Measure the second"),
					node("a3", "u3", "assistant", true),
					node("k1", "a3", "compaction", true, null),
				],
				"k1",
			),
		);
		assert.deepEqual(
			view.rows.map((row) => [row.id, row.depth, row.word, row.tip]),
			[
				["u1", 0, "Request", false],
				["a1", 0, "Reply", false],
				["u2", 1, "Request", false],
				["a2", 1, "Reply", false],
				["u3", 1, "Request", false],
				["a3", 1, "Reply", true],
				["k1", 1, "Compacted here", false],
			],
		);
		assert.equal(view.foldedSteps, 2);
		assert.equal(view.branchPoints, 1);
		assert.equal(view.rows.find((row) => row.id === "k1")?.selectable, false, "a compaction is not a place to stand");
		assert.equal(view.rows.find((row) => row.id === "k1")?.text, "(no text recorded)");
		assert.equal(view.forkedFrom, null);
	});

	test("a forked conversation names where it came from, and an empty one has no tip", () => {
		const empty = branchView({ ...tree([], null), parentSessionId: "parent", parentTurnId: "a1", truncated: true });
		assert.deepEqual(empty.rows, []);
		assert.deepEqual(empty.forkedFrom, { sessionId: "parent", turnId: "a1" });
		assert.equal(empty.truncated, true);
	});
});

describe("context-model", () => {
	const WIRE: WireContextLedger = {
		version: 1,
		provider: "mini",
		model: "gemma",
		contextWindow: 131072,
		contextWindowSource: "loaded",
		contextWindowSlots: { slots: 4, totalTokens: 524288 },
		usedTokens: 20480,
		reserveTokens: 16384,
		freeTokens: 94208,
		percent: 15.625,
		measured: true,
		compactionThreshold: 0.8,
		compactionAuto: true,
		projectPreload: null,
		projectHandbookFiles: ["PANCODE.md"],
		toolCount: 14,
		groups: [{ category: "messages", label: "Conversation", tokens: 16384, percent: 12.5 }],
		lastCompaction: { stage: "summary", tokensBefore: 90000, tokensAfter: 12000, trigger: "auto" },
		promptCache: {
			shellReused: true,
			cacheReadTokens: 8000,
			cacheWriteTokens: null,
			uncachedInputTokens: 400,
			backendVerdict: "cold",
		},
	};
	const LEDGER = withLedgerDisplay(WIRE);

	test("the context view words the agent's accounting and says whether it was measured", () => {
		const view = contextView(LEDGER);
		assert.equal(view.route, "mini · gemma");
		assert.equal(view.window, "131,072 tokens, one of 4 slots sharing 524,288 tokens, read from the loaded model.");
		assert.equal(view.accounting, "20,480 tokens in use (15.6%), anchored to provider-reported usage.");
		assert.deepEqual(view.rows, [{ key: "messages", label: "Conversation", tokens: "16,384", share: "12.5%" }]);
		assert.equal(view.compaction, "Compacts automatically at 80% of the window.");
		assert.equal(view.lastCompaction, "Last compaction (auto): estimated 90,000 tokens to 12,000 tokens.");
		assert.equal(
			view.cache,
			"Session shell reused; 8,000 tokens read from the provider cache; the backend reprocessed the prompt prefix.",
		);
	});

	test("an unknown window is said, not shown as zero, and estimates say so", () => {
		const view = contextView(
			withLedgerDisplay({
				...WIRE,
				contextWindow: 0,
				percent: null,
				measured: false,
				promptCache: null,
				lastCompaction: null,
			}),
		);
		assert.equal(view.window, "Window size not reported, so no share of it can be shown.");
		assert.equal(view.accounting, "20,480 tokens in use, estimated until the provider reports usage.");
		assert.equal(view.free, "Free space not reported.");
		assert.equal(view.cache, null);
	});

	test("the window bar's parts come worded from the server, the smallest categories folded into one", () => {
		const groups = [
			{ category: "system", label: "System prompt", tokens: 4096, percent: 3.125 },
			{ category: "messages", label: "Conversation", tokens: 16384, percent: 12.5 },
			{ category: "tools", label: "Tools", tokens: 1310, percent: 1 },
			{ category: "memory", label: "Memory", tokens: 655, percent: 0.5 },
			{ category: "skills", label: "Skills", tokens: 262, percent: 0.2 },
		];
		const { segments } = withLedgerDisplay({ ...WIRE, groups }).display;
		assert.deepEqual(
			segments.map(({ label, share }) => [label, share]),
			[
				["Conversation", "12.5%"],
				["System prompt", "3.1%"],
				["Tools", "1.0%"],
				["Other", "0.7%"],
			],
		);
		assert.equal(segments[3]?.fill, 0.7, "the folded part's width is the folded shares");
		assert.deepEqual(withLedgerDisplay({ ...WIRE, contextWindow: 0, groups }).display.segments, []);
	});

	test("a folded part holding a category with no reported share reads not reported, not a smaller sum", () => {
		const groups = [
			{ category: "system", label: "System prompt", tokens: 4096, percent: 3.125 },
			{ category: "messages", label: "Conversation", tokens: 16384, percent: 12.5 },
			{ category: "tools", label: "Tools", tokens: 1310, percent: 1 },
			{ category: "memory", label: "Memory", tokens: 655, percent: null },
			{ category: "skills", label: "Skills", tokens: 262, percent: 0.2 },
		];
		const { segments } = withLedgerDisplay({ ...WIRE, groups }).display;
		assert.deepEqual(
			segments.map(({ label, share, fill }) => [label, share, fill]),
			[
				["Conversation", "12.5%", 12.5],
				["System prompt", "3.1%", 3.125],
				["Tools", "1.0%", 1],
				["Other", "not reported", 0],
			],
		);
	});

	test("a compaction that summarized nothing says so, as the terminal does", () => {
		const compaction = (facts: NonNullable<ContextOperation["facts"]>): ContextOperation => ({
			version: 1,
			id: "op-1",
			kind: "compaction",
			sessionId: null,
			cwd: "/work",
			origin: "automatic",
			reason: "",
			startedAt: "2026-11-14T08:00:00.000Z",
			outcome: "completed",
			facts,
		});
		const evicted = contextWorkView(compaction([{ kind: "removed", unit: "observations", count: 12 }]));
		assert.equal(evicted.label, "Complete · no summary");
		assert.match(evicted.message ?? "", /nothing was summarized/u);
		assert.equal(contextWorkView(compaction([])).label, "Complete · no summary");
		const summarized = contextWorkView(compaction([{ kind: "summarized", unit: "messages", count: 40 }]));
		assert.deepEqual([summarized.label, summarized.message], ["Complete", null]);
	});
});

describe("handoff-model", () => {
	test("a handoff refusal names what happened and keeps the service's own sentence", () => {
		assert.deepEqual(
			handoffRefusal({
				status: "refused",
				level: "warn",
				code: "stale",
				reason: "draw it up again. Nothing was written",
			}),
			{ tone: "warning", title: "The conversation moved on", detail: "Draw it up again. Nothing was written." },
		);
		assert.equal(
			handoffRefusal({ status: "refused", level: "error", code: "novel", reason: "x." }).title,
			"PanCode refused the handoff",
		);
		assert.equal(handoffRefusal({ status: "refused", level: "error", code: "provider", reason: "x" }).tone, "error");
	});

	test("a committed handoff warns only when a step after the seed failed", () => {
		assert.equal(handoffDone([]).warning, null);
		assert.match(
			handoffDone(["handoff note failed: disk full"]).warning?.detail ?? "",
			/disk full\. The new conversation is seeded/,
		);
	});
});

describe("notification-model", () => {
	test("a problem titled with its own code gets a heading a person can act on", () => {
		assert.equal(problemHeading({ code: "conflict", title: "conflict" }), "Not possible right now");
		assert.equal(problemHeading({ code: "upstream_acp", title: "upstream acp" }), "PanCode engine problem");
		assert.equal(problemHeading({ code: "validation", title: "" }), "Check the input");
		// The client's own titles already read as headings and are kept.
		assert.equal(problemHeading({ code: "unavailable", title: "Server unavailable" }), "Server unavailable");
		// A code the table does not know still starts with a capital.
		assert.equal(problemHeading({ code: "rate_limited", title: "rate limited" }), "Rate limited");
	});

	test("every problem code has its own non-empty heading", () => {
		for (const member of ProblemCode.anyOf) {
			const code = member.const;
			const heading = problemHeading({ code, title: code.replaceAll("_", " ") });
			assert.ok(heading.trim().length > 0, code);
			assert.notEqual(heading, code.replaceAll("_", " "), code);
		}
	});

	test("three identical unscoped problems are one notice counted three times", () => {
		const problem = { code: "validation", title: "validation", detail: "Name is required.", instance: "req-1" };
		let list: Notice[] = [];
		for (let at = 0; at < 3; at += 1) {
			const repeat = { ...problem, instance: `req-${at}` };
			list = withNotice(list, { ...problemNotice(list, repeat, undefined, `fresh-${at}`), ttl: null, at });
		}
		assert.equal(list.length, 1);
		assert.equal(list[0]?.occurrences, 3);
		assert.equal(list[0]?.title, "Check the input");
		// A different detail is a different problem.
		const other = { ...problem, detail: "Path is required." };
		list = withNotice(list, { ...problemNotice(list, other, undefined, "fresh-x"), ttl: null, at: 3 });
		assert.equal(list.length, 2);
	});

	test("two background reads refused with the same text are one notice, and the list keeps the newest five", () => {
		const problem = {
			code: "unsupported",
			title: "unsupported",
			detail: "This PanCode build does not report telemetry.",
			instance: "req",
		};
		let list: Notice[] = [];
		list = withNotice(list, { ...problemNotice(list, problem, "usage", "a"), ttl: null, at: 0 });
		list = withNotice(list, { ...problemNotice(list, problem, "usage-summary", "b"), ttl: null, at: 1 });
		assert.deepEqual(
			list.map((notice) => [notice.id, notice.occurrences]),
			[["a", 2]],
		);
		// Different visible text from another scope is a different notice.
		const other = { ...problem, detail: "This PanCode build does not report costs." };
		list = withNotice(list, { ...problemNotice(list, other, "usage-summary", "c"), ttl: null, at: 2 });
		assert.deepEqual(
			list.map((notice) => notice.id),
			["a", "c"],
		);
		for (let at = 0; at < 6; at += 1) {
			list = withNotice(list, { id: `n-${at}`, tone: "info", title: `Notice ${at}`, ttl: null, at: 3 + at });
		}
		assert.deepEqual(
			list.map((notice) => notice.id),
			["n-1", "n-2", "n-3", "n-4", "n-5"],
		);
	});
});

describe("rewind-model", () => {
	test("an empty snapshot list reads as the empty-state sentence", () => {
		assert.equal(rewindEmpty([]), REWIND_EMPTY);
		assert.equal(rewindEmpty([{ n: 1, at: "2026-01-01T00:00:00Z", reason: "turn-start", differs: 0, skipped: 0 }]), null);
	});

	test("restore is refused while a turn runs or an approval waits, and the dialog needs an open task", () => {
		assert.equal(restoreBlocked({ running: true, approvalPending: false }), REWIND_RUNNING);
		assert.notEqual(restoreBlocked({ running: false, approvalPending: true }), null);
		assert.equal(restoreBlocked({ running: false, approvalPending: false }), null);
		assert.deepEqual(pressRestore("armed", true), { next: "idle", run: false });
		assert.equal(rewindUnavailable("parked", undefined), REWIND_RESUME);
		assert.equal(rewindUnavailable("open", false), REWIND_UNAVAILABLE);
		assert.equal(rewindUnavailable("open", true), null);
	});

	test("restoring takes two presses", () => {
		assert.equal(restoreButton("idle"), "Restore files");
		const first = pressRestore("idle", false);
		assert.deepEqual(first, { next: "armed", run: false });
		assert.equal(restoreButton(first.next), "Confirm restore");
		assert.deepEqual(pressRestore(first.next, false), { next: "idle", run: true });
	});

	test("snapshot rows say why, how much differs and which turn", () => {
		assert.equal(snapshotWhy({ reason: "destructive", tool: "bash" }), "Before a destructive command · bash");
		assert.equal(snapshotWhy({ reason: "turn-start", tool: "store" }), "Before a turn changed files");
		assert.equal(snapshotWhy({ reason: "something-new" }), "something-new");
		assert.equal(snapshotDiffers(0), "Matches the current files");
		assert.equal(snapshotDiffers(3), "3 files differ from now");
		assert.equal(snapshotDiffers(null), null);
		assert.deepEqual(snapshotTurn([{ id: "a" }, { id: "b" }], "b"), { turnId: "b", label: "Turn 2" });
		assert.equal(snapshotTurn([{ id: "a" }], "z"), null);
	});
});

describe("row-keys-model", () => {
	test("Up, Down, j and k step between rows without wrapping, and Home and End jump", () => {
		const on = (at: number) => ({ at, on: true });
		assert.equal(rowAfterKey("ArrowDown", on(0), 3), 1);
		assert.equal(rowAfterKey("j", on(1), 3), 2);
		assert.equal(rowAfterKey("ArrowDown", on(2), 3), 2, "the last row stays");
		assert.equal(rowAfterKey("k", on(2), 3), 1);
		assert.equal(rowAfterKey("ArrowUp", on(0), 3), 0, "the first row stays");
		assert.equal(rowAfterKey("Home", on(2), 3), 0);
		assert.equal(rowAfterKey("End", on(0), 3), 2);
		for (const key of ["ArrowRight", "J", "Enter", " "]) assert.equal(rowAfterKey(key, on(1), 3), -1, key);
		assert.equal(rowAfterKey("ArrowDown", on(0), 0), -1, "an empty list leaves the key alone");
	});

	test("from between rows (a group heading or button), Down takes the next row and Up the one before", () => {
		// Focus on the list itself, before any row.
		assert.equal(rowAfterKey("ArrowDown", { at: 0, on: false }, 4), 0);
		assert.equal(rowAfterKey("ArrowUp", { at: 0, on: false }, 4), 0);
		// Focus on a group's "New task" button after the first two rows.
		assert.equal(rowAfterKey("j", { at: 2, on: false }, 4), 2);
		assert.equal(rowAfterKey("k", { at: 2, on: false }, 4), 1);
		// Past the last row.
		assert.equal(rowAfterKey("ArrowDown", { at: 4, on: false }, 4), 3);
	});

	test("a scrolling tab bar moves only as far as it must to show its current tab (gui-verify 9)", () => {
		// A 390px bar at rest, its current tab at 472..586 as the audit measured.
		assert.equal(revealScroll(0, 358, 472, 114), 228, "a tab past the right edge scrolls in to the edge");
		assert.equal(revealScroll(300, 358, 100, 80), 100, "a tab past the left edge scrolls in to the edge");
		assert.equal(revealScroll(50, 358, 100, 80), 50, "a tab in view leaves the bar where it is");
		assert.equal(revealScroll(0, 100, 40, 200), 40, "a tab wider than the bar shows its start");
	});
});

describe("search-draft-model", () => {
	const typeAll = (draft: SearchDraft, values: readonly string[]) => values.reduce(typed, draft);
	const observeAll = (draft: SearchDraft, urls: readonly string[]) => urls.reduce(observed, draft);

	test("late echoes of the operator's own keystrokes keep the draft", () => {
		const draft = typeAll(startDraft(""), ["a", "ab", "abc"]);
		const settled = observeAll(draft, ["a", "ab", "abc"]);
		assert.equal(settled.value, "abc");
		assert.deepEqual(settled.sent, []);
	});

	test("echoes interleaved with typing never rewind the box", () => {
		let draft = typed(startDraft(""), "a");
		draft = typed(draft, "ab");
		draft = observed(draft, "a");
		assert.equal(draft.value, "ab");
		draft = typed(draft, "abc");
		draft = observed(draft, "ab");
		assert.equal(draft.value, "abc");
		draft = observed(draft, "abc");
		assert.deepEqual(draft, { value: "abc", sent: [] });
	});

	test("an echo that skips the intermediates clears what was sent", () => {
		const draft = observed(typeAll(startDraft(""), ["a", "ab", "abc"]), "abc");
		assert.deepEqual(draft, { value: "abc", sent: [] });
	});

	test("an outside URL value is adopted", () => {
		const draft = observed(typeAll(startDraft("old"), ["a", "ab"]), "");
		assert.deepEqual(draft, { value: "", sent: [] });
		assert.deepEqual(observed(startDraft("abc"), "xyz"), { value: "xyz", sent: [] });
	});

	test("a Backspace is not undone by the echo of the longer value", () => {
		const draft = typeAll(startDraft(""), ["ab", "a"]);
		const afterFirst = observed(draft, "ab");
		assert.equal(afterFirst.value, "a");
		assert.deepEqual(observed(afterFirst, "a"), { value: "a", sent: [] });
	});

	test("the sent list stays bounded", () => {
		const values = Array.from({ length: 100 }, (_, index) => "x".repeat(index + 1));
		const draft = typeAll(startDraft(""), values);
		assert.equal(draft.sent.length, 32);
		assert.equal(draft.sent.at(-1), values.at(-1));
		assert.equal(draft.value, values.at(-1));
	});
});

describe("session-journal-model", () => {
	const q = (value: number, display: string, ref = "session:s1#calls") => ({
		fact: { kind: "measured" as const, value, source: "provider" as const },
		display,
		ref,
	});

	const emptyPricedBy = { provider: 1, "connection-rates": 0, catalog: 0, free: 0, none: 0 };

	test("projects why-stopped with failure causes, waits, cache impact, and autonomy halt", () => {
		const report: WhyStoppedDto = {
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-04-18T18:00:00.000Z",
			kind: "why-stopped",
			sessionId: "s1",
			state: "turn-failed",
			lastTurn: {
				at: "2026-04-18T17:59:00.000Z",
				turnId: "t1",
				stopReason: "error",
				cause: "rate_limited",
				stage: "stream",
				retries: 2,
				callIds: ["call_1"],
				noAnswer: "empty",
			},
			lastCalls: [],
			workerStops: [{ runId: "run_7", cause: "rate_limited" }],
			causes: [
				{
					cause: "rate_limited",
					calls: q(2, "2", "session:s1#calls@cause=rate_limited"),
					lastAt: "2026-04-18T17:59:00.000Z",
				},
			],
			waits: [{ on: "budget", calls: q(1, "1"), waited: q(4200, "4.2s", "session:s1#admissionWait@wait=budget") }],
			cache: { rePrefilled: q(1200, "1.2k"), breakUsd: q(0.02, "$0.02") },
			roundTrips: { rounds: q(1, "1"), tax: q(500, "500") },
			spend: { tokens: q(4000, "4k", "session:s1#total"), usd: q(0.05, "$0.05", "session:s1#usd") },
			budget: [],
			quota: [],
			autonomy: {
				halt: { at: "2026-04-18T17:58:00.000Z", kind: "judge" },
				ended: null,
				openDecisions: 2,
				kinds: [],
			},
			findings: [],
		};

		const view = projectWhyStopped(report);
		assert.equal(view.tone, "fail");
		assert.equal(view.stateLabel, "Failed");
		assert.match(view.headline, /rate limited/);
		assert.match(view.headline, /2 retries/);
		assert.deepEqual(
			view.details.map((d) => d.label),
			[
				"Session tokens",
				"Session spend",
				"Cache re-prefilled",
				"Cache break cost",
				"Bookkeeping rounds",
				"Round-trip tax",
				"Wait (budget)",
				"Failure (rate limited)",
			],
		);
		assert.deepEqual(view.notes, ["Worker stops: run_7 (rate limited).", "Autonomy halted (judge) · 2 open decisions."]);
	});

	test("says why the last turn stopped in words, not the wire's stop reason", () => {
		const report = (stopReason: NonNullable<WhyStoppedDto["lastTurn"]>["stopReason"]): WhyStoppedDto => ({
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-04-18T18:00:00.000Z",
			kind: "why-stopped",
			sessionId: "s1",
			state: "turn-completed",
			lastTurn: {
				at: "2026-04-18T17:59:00.000Z",
				turnId: "t1",
				stopReason,
				cause: null,
				stage: null,
				retries: 0,
				callIds: [],
			},
			lastCalls: [],
			causes: [],
			waits: [],
			cache: { rePrefilled: q(0, "0"), breakUsd: q(0, "$0") },
			roundTrips: { rounds: q(0, "0"), tax: q(0, "0") },
			spend: { tokens: q(0, "0"), usd: q(0, "$0") },
			budget: [],
			quota: [],
			autonomy: { halt: null, ended: null, openDecisions: 0, kinds: [] },
			findings: [],
		});
		assert.deepEqual(
			(["stop", "toolUse", "length", "error", "aborted", "unknown"] as const).map(
				(reason) => projectWhyStopped(report(reason)).headline,
			),
			[
				"Last turn stopped: answer complete",
				"Last turn stopped: tool call requested",
				"Last turn stopped: output limit reached",
				"Last turn stopped: error",
				"Last turn stopped: canceled",
				"Last turn stopped: reason not recorded",
			],
		);
	});

	test("orders calls newest first with explainable token, cost, and timing fields", () => {
		const baseCall = (callId: string, startedAt: string, disposition: CallsReportDto["calls"][number]["disposition"]) =>
			({
				callId,
				attemptId: `att_00000000-0000-4000-8000-00000000000${callId.slice(-1)}`,
				attempt: 1,
				agent: { role: "main", id: "main" },
				owner: { sessionId: "s1" },
				startedAt,
				settledAt: startedAt,
				connection: {
					connectionId: "anthropic",
					runtimeId: "rt",
					api: "messages",
					requestedModel: "claude-sonnet",
					reportedModel: { fact: { kind: "measured", value: "claude-sonnet-4" }, display: "claude-sonnet-4" },
				},
				roundKind: "user",
				toolChoice: "auto",
				disposition,
				stop: disposition === "incomplete" ? { reason: "error", failure: "rate_limited" } : { reason: "toolUse" },
				usage: null,
				usd: q(0.01, "$0.01", "own:s1#usd"),
				pricedBy: "provider",
				stages: null,
				timing: {
					ttft: q(320, "320ms", "own:s1#ttft"),
					modelTime: q(1000, "1.0s"),
					settle: q(1200, "1.2s", "own:s1#settle"),
					admissionWait: q(0, "0ms"),
					harness: q(10, "10ms"),
					network: q(50, "50ms"),
					tool: q(0, "0ms"),
				},
				admission: null,
				transport: {
					kind: "http",
					continuation: { fact: { kind: "measured", value: null }, display: "none" },
					requestBytes: q(100, "100 B"),
					sessionPinnedToSse: { fact: { kind: "measured", value: false }, display: "no" },
					connectionReused: { fact: { kind: "measured", value: true }, display: "yes" },
					session: { fact: { kind: "measured", value: null }, display: "—" },
					websocketFailures: q(0, "0"),
					sseFallbacks: q(0, "0"),
					pinReason: null,
					recovery: null,
				},
				cache: {
					verdict: "hot",
					expectedColdReasons: [],
					firstDivergentSection: { fact: { kind: "measured", value: null }, display: "—" },
					rePrefilled: q(0, "0"),
					uncachedPrefill: q(0, "0"),
					breakUsd: q(0, "$0"),
				},
				quota: null,
				responseId: null,
				billing: null,
				economics: { status: "not-captured" },
			}) as unknown as CallsReportDto["calls"][number];

		const report: CallsReportDto = {
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-04-18T18:00:00.000Z",
			kind: "calls",
			sessionId: "s1",
			runId: null,
			filter: {},
			calls: [
				baseCall("call_1", "2026-04-18T17:58:00.000Z", "settled"),
				baseCall("call_2", "2026-04-18T17:59:00.000Z", "incomplete"),
			],
			matched: 2,
		};

		const rows = projectCalls(report);
		assert.deepEqual(
			rows.map((r) => r.at),
			["2026-04-18T17:59:00.000Z", "2026-04-18T17:58:00.000Z"],
		);
		assert.equal(rows[0]?.tone, "fail");
		assert.equal(rows[1]?.tone, "success");
		assert.equal(rows[0]?.title, "main · anthropic / claude-sonnet-4");
		assert.equal(rows[1]?.details.find((d) => d.label === "Stop")?.value, "tool call requested");
	});

	test("projects cost breakdown rows with explainable calls, tokens, and USD", () => {
		const report = {
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-04-18T18:00:00.000Z",
			kind: "cost",
			scope: { sessionId: "s1" },
			groupBy: "model",
			total: { calls: q(3, "3"), tokens: q(9000, "9k"), usd: q(0.12, "$0.12"), pricedBy: emptyPricedBy },
			groups: [
				{
					key: "claude-sonnet",
					calls: q(3, "3", "session:s1#calls@model=claude-sonnet"),
					tokens: q(9000, "9k", "session:s1#total@model=claude-sonnet"),
					usd: q(0.12, "$0.12", "session:s1#usd@model=claude-sonnet"),
					cacheShare: q(82, "82%", "session:s1#cacheShare@model=claude-sonnet"),
					pricedBy: emptyPricedBy,
					callShare: q(100, "100%"),
					audience: null,
				},
			],
			economy: { status: "unavailable" },
		} as unknown as CostReportDto;

		const rows = projectCostGroups(report);
		assert.equal(rows.length, 1);
		assert.equal(rows[0]?.label, "claude-sonnet");
		assert.equal(rows[0]?.usd.factRef, "session:s1#usd@model=claude-sonnet");
		assert.equal(rows[0]?.cacheShare?.value, "82%");
	});
});

describe("session-rename", () => {
	test("a task can be renamed once it is saved or PanCode has answered in it", () => {
		assert.equal(renameBlocker({ saved: false, answered: 0 }), RENAME_AFTER_ANSWER);
		assert.equal(renameBlocker({ saved: false, answered: 1 }), null);
		assert.equal(renameBlocker({ saved: true, answered: 0 }), null);
	});

	test("answered turns count only finished answers, never the running one", () => {
		assert.equal(answeredTurns([{ status: "succeeded" }, { status: "running" }, { status: "failed" }]), 1);
		assert.equal(answeredInOverview({ turnCount: 6, currentTurnId: null }), 6);
		assert.equal(answeredInOverview({ turnCount: 1, currentTurnId: "t1" }), 0);
		assert.equal(answeredInOverview({ turnCount: 0, currentTurnId: "t1" }), 0);
	});
});

describe("slash-model", () => {
	const command = (name: string, extra: Record<string, unknown> = {}) =>
		({ name, summary: `${name} summary`, usage: `/${name}`, group: "Work", args: {}, ...extra }) as never;

	const catalog = {
		version: 1 as const,
		commands: [
			command("context", {
				requiresSubcommand: true,
				args: {
					subcommands: {
						compact: { positionals: [{ name: "instructions", required: false, rest: true }] },
						init: {},
					},
				},
			}),
			command("doctor"),
			command("status"),
		],
		prompts: [{ name: "review-pr", description: "Review a pull request" }],
	};

	const facts = (over: Partial<SlashFacts> = {}): SlashFacts => ({
		capabilities: { commands: true, telemetry: true, branches: { fork: true } } as never,
		catalog,
		paneAvailable: true,
		...over,
	});

	test("a terminal name resolves to the app's control for it, and the catalog's own names stay the catalog's", () => {
		const compact = resolveAlias("/compact keep the API notes", facts());
		assert.deepEqual(compact?.alias.target, {
			kind: "command",
			command: "context",
			subcommand: "compact",
			passRest: true,
		});
		assert.equal(compact?.rest, "keep the API notes");
		assert.deepEqual(resolveAlias("/model", facts())?.alias.target, { kind: "control", control: "model" });
		assert.deepEqual(resolveAlias("/rename  Release notes ", facts()), {
			alias: {
				name: "rename",
				summary: "Rename this session",
				target: { kind: "control", control: "rename" },
				needsText: true,
			},
			rest: "Release notes",
		});
		assert.equal(resolveAlias("/nope", facts()), null);
		assert.equal(resolveAlias("/status", facts()), null, "a name the catalog has is the catalog's");
		assert.equal(resolveAlias("/review-pr 42", facts()), null, "a prompt template is the agent's");
		assert.equal(resolveAlias("plain /model", facts()), null);
		const dev = resolveAlias("/extensions dev", facts());
		assert.equal(dev?.alias.name, "extensions dev");
		assert.equal(dev?.alias.target.kind, "notice");
	});

	test("a name this task cannot serve says so instead of reaching the agent", () => {
		const notice = (text: string, over: Partial<SlashFacts>) => {
			const target = resolveAlias(text, facts(over))?.alias.target;
			return target?.kind === "notice" ? target.message : null;
		};
		const noContext = { version: 1 as const, commands: [command("doctor")], prompts: [] };
		assert.equal(notice("/compact", { catalog: noContext }), "/compact is not available in this session.");
		assert.equal(notice("/init", { catalog: undefined }), "/init is not available in this session.");
		assert.equal(
			notice("/tree", { capabilities: { commands: true } as never }),
			"/tree is not available in this session.",
		);
		assert.equal(notice("/usage", { paneAvailable: false }), "/usage is not available in this session.");
		assert.equal(
			notice("/quit", {}),
			"In the terminal, /quit exits PanCode. On the desktop, close this session from the session menu or close the window.",
		);
		assert.equal(notice("/panes", {}), "/panes is a terminal command and has no equivalent in PanCode on the desktop.");
	});

	test("the slash list offers what this task can serve under Also works, after everything it lists itself", () => {
		const listed = slashEntries(facts());
		const also = aliasEntries(facts(), listed);
		const names = also.map((entry) => entry.name);
		assert.ok(also.every((entry) => entry.group === "Also works"));
		for (const name of ["compact", "init", "model", "new", "help", "rename", "cost"])
			assert.ok(names.includes(name), name);
		assert.ok(!names.includes("status"), "the catalog's status is listed as the catalog's");
		assert.ok(!names.includes("quit") && !names.includes("panes"), "a notice is not something to pick");
		assert.ok(!names.some((name) => listed.some((entry) => entry.name === name)), "no name is listed twice");
		const bare = aliasEntries(facts({ capabilities: { commands: true } as never, paneAvailable: false }), []).map(
			(entry) => entry.name,
		);
		assert.ok(!bare.includes("tree") && !bare.includes("usage"), "a capability the task lacks hides its names");
		assert.deepEqual(aliasEntries(facts({ capabilities: undefined }), []), []);
	});

	test("every terminal command a browser can serve lands on a control, and the rest say why", () => {
		const full = facts({
			capabilities: {
				commands: true,
				telemetry: true,
				branches: { fork: true },
				aside: { ask: true, draft: true },
				extensions: true,
				fleet: true,
				board: true,
				context: true,
			} as never,
			catalog: {
				...catalog,
				commands: [
					...catalog.commands,
					command("fleet", { requiresSubcommand: true, args: { subcommands: { share: {} } } }),
					command("memory", { requiresSubcommand: true, args: { subcommands: { seed: {} } } }),
				],
			},
		});
		const target = (text: string) => resolveAlias(text, full)?.alias.target;
		// The terminal's own names (src/session-control/slash-commands.ts) that are not catalog commands here.
		assert.deepEqual(target("/btw what does the retry loop do"), { kind: "action", action: "btw" });
		assert.equal(resolveAlias("/btw what does the retry loop do", full)?.rest, "what does the retry loop do");
		assert.deepEqual(target("/draft split the parser"), { kind: "action", action: "draft" });
		assert.deepEqual(target("/reload"), { kind: "action", action: "extensions" });
		assert.deepEqual(target("/view"), { kind: "pane", view: "artifacts" });
		assert.deepEqual(target("/files"), { kind: "control", control: "mention" });
		assert.deepEqual(target("/trust"), { kind: "pane", view: "session" });
		// A bare hub the catalog refuses opens what the terminal opens; its verbs stay the catalog's.
		const entries = slashEntries(full);
		const pane = (text: string) => {
			const entry = exactEntry(entries, text);
			return entry?.kind === "pane" ? entry.view : null;
		};
		assert.equal(pane("/fleet"), "agents");
		assert.deepEqual(pane("/memory"), { view: "board", section: "memory" });
		assert.equal(exactEntry(entries, "/memory seed note"), null);
		// Without the capability, the name says so rather than reaching the agent as a prompt.
		const bare = facts({ capabilities: { commands: true } as never, paneAvailable: false });
		for (const name of ["btw", "draft", "reload", "view", "trust"])
			assert.equal(resolveAlias(`/${name}`, bare)?.alias.target.kind, "notice", name);
		// Every terminal-only name is a notice, never a prompt.
		for (const name of ["restart", "upgrade", "panes"])
			assert.equal(resolveAlias(`/${name}`, full)?.alias.target.kind, "notice", name);
		assert.ok(!SLASH_ALIASES.some((spec) => spec.names.includes("files") && spec.target.kind === "notice"));
	});

	test("the palette lists the agent's prompt templates last and finds rows by the terminal's ladder", () => {
		// Live (gui-r3 #1): `/wtfp` listed nothing though the session announced 37 wtfp:* templates.
		const prompt = (name: string, description: string, hint?: string) => ({
			name,
			description,
			...(hint ? { input: { hint } } : {}),
		});
		const withPack = {
			...catalog,
			prompts: [
				prompt("wtfp:map", "Map the paper", "[arguments]"),
				prompt("wtfp:help", "Show the WTF-P guide"),
				prompt("doctor", "Shadowed by the command"),
				prompt("review-pr", "Review a pull request", "<pr>"),
			],
		};
		const listed = slashEntries(facts({ catalog: withPack }));
		const typed = [...listed, ...promptEntries(facts({ catalog: withPack }), listed)];
		const names = (query: string) => filterSlashEntries(typed, query).map((entry) => entry.name);
		assert.deepEqual(names("wtfp"), ["wtfp:help", "wtfp:map"]);
		assert.deepEqual(
			promptEntries(facts({ catalog: withPack }), listed).map((entry) => entry.name),
			["review-pr", "wtfp:help", "wtfp:map"],
			"a template named like a command is the command's",
		);
		// Live (gui-fix4): every row said "Prompt template"; it says what the terminal's palette says.
		assert.deepEqual(
			promptEntries(facts({ catalog: withPack }), listed).map(({ name, summary, hint }) => [name, summary, hint]),
			[
				["review-pr", "Review a pull request", "<pr>"],
				["wtfp:help", "Show the WTF-P guide", ""],
				["wtfp:map", "Map the paper", "[arguments]"],
			],
		);
		assert.equal(filterSlashEntries(typed, "wtfp:map ").length, 0, "a template name and a space is its arguments");
		// Live (gui-fix5): `/wtf ` still listed wtfp:* while the composer judged `/wtf` a finished, unknown name.
		assert.deepEqual(names("wtf "), [], "a name and a space is finished, as the composer judges it");
		assert.equal(exactEntry(typed, "/wtfp:map"), null, "a typed template goes to the agent");
		assert.equal(names("ctx")[0], "context compact", "letters in order find a name");
		assert.deepEqual(names("comp").slice(0, 1), ["context compact"], "a later word of the name ranks before letters");
		assert.equal(
			argumentHint({
				flags: [{ name: "--connection", takesValue: true, valueName: "connection" }],
				positionals: [{ name: "task", required: true, rest: true }],
			} as never),
			"[--connection <connection>] <task>",
		);
	});

	test("a template row carries the terminal's marks and runs bare without an argument hint", () => {
		// Live (gui-fix5): picking /wtfp:contribute waited for arguments it does not take, and an unavailable or
		// reference template read like any other row.
		const withMarks = {
			...catalog,
			prompts: [
				{ name: "wtfp:contribute", description: "Contribute upstream" },
				{ name: "wtfp:map", description: "Map the paper", input: { hint: "[arguments]" } },
				{ name: "wtfp:card", description: "Keys", _meta: { "pancode/prompt": { displayOnly: true as const } } },
				{
					name: "wtfp:gone",
					description: "Prompt template (unavailable)",
					_meta: { "pancode/prompt": { unavailable: "package wtfp is not installed" } },
				},
			],
		};
		const listed = slashEntries(facts({ catalog: withMarks }));
		assert.deepEqual(
			promptEntries(facts({ catalog: withMarks }), listed).map((entry) =>
				entry.kind === "prompt" ? [entry.name, entry.summary, entry.runsBare, entry.unavailable] : null,
			),
			[
				["wtfp:card", "reference · Keys", true, null],
				["wtfp:contribute", "Contribute upstream", true, null],
				["wtfp:gone", "unavailable: package wtfp is not installed", true, "package wtfp is not installed"],
				["wtfp:map", "Map the paper", false, null],
			],
		);
	});

	test("the palette lists the loaded extensions' commands after the templates, a takeover in its template's place", () => {
		// Live (gui-r4 #2): `/ext:wtfp:*` was missing from the palette, and typing one was refused as not available.
		const withDesk = {
			...catalog,
			prompts: [
				{ name: "wtfp:progress", description: "Template the takeover replaces" },
				{ name: "wtfp:map", description: "Map the paper" },
			],
			extensionCommands: [
				{ name: "ext:wtfp:desk", description: "Enter the WTF-P writing desk." },
				{ name: "wtfp:progress", description: "Paper progress, computed locally." },
			],
		};
		const listed = slashEntries(facts({ catalog: withDesk }));
		const typed = [
			...listed,
			...promptEntries(facts({ catalog: withDesk }), listed),
			...extensionEntries(facts({ catalog: withDesk }), listed),
		];
		const rows = (query: string) => filterSlashEntries(typed, query).map((entry) => [entry.name, entry.group]);
		assert.deepEqual(rows("wtfp"), [
			["wtfp:map", "Prompt templates"],
			["wtfp:progress", "Extension commands"],
		]);
		assert.deepEqual(rows("ext:"), [["ext:wtfp:desk", "Extension commands"]]);
		assert.equal(exactEntry(typed, "/ext:wtfp:desk"), null, "a typed extension command goes to the agent");
		assert.equal(slashNotice("/ext:wtfp:desk", withDesk, "submit"), null);
		assert.equal(resolveAlias("/ext:wtfp:desk", facts({ catalog: withDesk })), null);
	});

	test("commands the app serves elsewhere are not listed, and still run when typed", () => {
		const withHostWriters = {
			...catalog,
			commands: [
				...catalog.commands,
				command("export"),
				command("archive"),
				command("eggs"),
				command("report", { requiresSubcommand: true, args: { subcommands: { bug: {}, status: {} } } }),
			],
		};
		const listed = slashEntries(facts({ catalog: withHostWriters })).map((entry) => entry.name);
		for (const name of ["export", "eggs", "report bug", "report status"])
			assert.ok(!listed.includes(name), `${name} is listed`);
		assert.ok(listed.includes("doctor"));
		assert.ok(listed.includes("archive"), "no other control exports or imports a session");
		assert.ok(listed.includes("report"), "the Report a problem dialog keeps the name");
		assert.equal(parseSlashLine("/export", withHostWriters)?.kind, "command");
		assert.equal(parseSlashLine("/report status", withHostWriters)?.kind, "command");
	});

	test("the Task actions menu opens forms only for commands the harness admits over ACP", async () => {
		const handlers = new URL("../../../src/session-control/slash-handlers/", import.meta.url);
		const registry = [new URL("../../../src/session-control/slash-commands.ts", import.meta.url)];
		for (const name of (await readdir(handlers)).filter((file) => file.endsWith(".ts")).sort())
			registry.push(new URL(name, handlers));
		const source = (await Promise.all(registry.map((file) => readFile(file, "utf8")))).join("\n");
		for (const form of MENU_FORMS) {
			const at = source.indexOf(`\t\tname: "${form.name}",`);
			assert.ok(at >= 0, `${form.name} is not a harness command`);
			const admission = /\n\t\tacp: ([^\n]+)/u.exec(source.slice(at))?.[1];
			assert.ok(admission !== undefined && !admission.startsWith("false"), `${form.name} is refused over ACP`);
			assert.ok(!UNLISTED_COMMANDS.has(form.name));
		}
	});

	test("every engine command in the Actions menu reads as a written title, and reset names what it resets", () => {
		// Live: the menu listed "Mcp", "Oracle", "Poll", and titled /context reset, which can delete PanCode.md,
		// "Reset conversation memory".
		const engine = {
			version: 1 as const,
			commands: [
				command("context", {
					requiresSubcommand: true,
					args: { subcommands: { reset: {}, recover: {}, compact: {} } },
				}),
				command("mcp", { args: { subcommands: { list: {}, trust: {} } } }),
				command("oracle"),
				command("poll"),
				command("run"),
				command("loop"),
			],
			prompts: [],
		};
		const titles = new Map(
			visualActions(slashEntries(facts({ catalog: engine })), "").map((a) => [a.entry.name, a.title]),
		);
		assert.equal(titles.get("context reset"), "Reset project context");
		assert.equal(titles.get("context recover"), "Resume a paused handoff");
		assert.equal(titles.get("mcp"), "MCP servers");
		assert.equal(titles.get("mcp trust"), "Trust an MCP server");
		assert.equal(titles.get("oracle"), "Ask an advisor");
		assert.equal(titles.get("run"), "Run an agent");
		for (const bare of ["Mcp", "Mcp list", "Mcp trust", "Oracle", "Poll", "Run", "Loop"])
			assert.equal([...titles.values()].includes(bare), false, bare);
	});

	test("an action's description shows its backtick spans as code", () => {
		assert.deepEqual(descriptionParts("Invoke a skill, or use `off` to clear active skill tools"), [
			{ code: false, text: "Invoke a skill, or use " },
			{ code: true, text: "off" },
			{ code: false, text: " to clear active skill tools" },
		]);
		assert.deepEqual(descriptionParts("an odd ` mark"), [{ code: false, text: "an odd ` mark" }]);
	});

	test("the Actions list is one column on a phone", () => {
		// Live at 400 px: two columns left each title three words wide and every description five lines tall.
		const css = readFileSync(new URL("../client/chat/visual-actions.css", import.meta.url), "utf8");
		assert.match(
			css,
			/@media \(max-width: 560px\) \{\s*\.visual-actions__rows \{\s*grid-template-columns: minmax\(0, 1fr\);/,
		);
	});
});

describe("timeline-model", () => {
	const quantity = (display: string, ref: string): Quantity => ({
		fact: { kind: "measured", value: Number.parseFloat(display.replace(/[^0-9.]/gu, "")) || 0, source: "local-count" },
		display,
		ref: ref as Quantity["ref"],
	});
	const shown = (display: string, value: number) => ({
		fact: { kind: "measured", value, source: "local-count" } as const,
		display,
	});

	const call = {
		kind: "call",
		at: "2026-10-30T10:00:01.000Z",
		endAt: "2026-10-30T10:00:03.000Z",
		callId: "call-1",
		attemptId: "attempt-1",
		agent: { role: "main", id: "session-1" },
		turnId: "turn-1",
		runId: null,
		disposition: "settled",
		failure: null,
		stages: { settle: 2000, firstToken: 500, send: { start: 100, end: 200 } },
		timing: {
			ttft: quantity("500ms", "session:s#ttft"),
			modelTime: quantity("1.50s", "session:s#modelTime"),
			settle: quantity("2.00s", "session:s#settle"),
			admissionWait: quantity("none", "session:s#admissionWait"),
		},
		tokens: quantity("~5,050 est", "session:s#tokens"),
		usd: quantity("not measured", "session:s#usd"),
		cacheVerdict: "hot",
	} as unknown as TimelineEntry;
	const entries: TimelineEntry[] = [
		{ kind: "session", at: "2026-10-30T10:00:00.000Z", event: "opened", detail: null },
		call,
		{
			kind: "context",
			at: "2026-10-30T10:00:02.000Z",
			snapshotId: "snap-1",
			source: "reconciled",
			window: {
				desired: 200_000,
				effective: 128_000,
				source: "catalog",
				display: { desired: "200,000", effective: "128,000" },
			},
			estimated: null,
			reconciled: shown("9,342", 9342),
			turnId: "turn-1",
			callId: null,
		},
		{
			kind: "gap",
			at: "2026-10-30T10:00:04.000Z",
			sink: "calls",
			reason: "writer-drop",
			count: 3,
			countShown: shown("3", 3),
		},
		{
			kind: "gap",
			at: "2026-10-30T10:00:04.000Z",
			sink: "calls",
			reason: "torn-tail",
			count: 1,
			countShown: shown("1", 1),
		},
		{
			kind: "turn",
			at: "2026-10-30T10:00:05.000Z",
			turnId: "turn-1",
			stopReason: "error",
			cause: "provider_error",
			stage: "send",
			retries: 2,
			retriesShown: shown("2", 2),
			callIds: [],
		},
	] as TimelineEntry[];

	test("a timeline row carries the server's words for every figure, and a call's quantities keep their references", () => {
		const rows = timelineRows(entries);
		assert.deepEqual(
			rows.map((row) => row.kind),
			["Session", "Model call", "Context", "Journal gap", "Journal gap", "Turn"],
		);
		const [, model, context, gap, , turn] = rows;
		assert.deepEqual(model?.details.slice(0, 2), [
			{ label: "Tokens", value: "~5,050 est", factRef: "session:s#tokens" },
			{ label: "Cost", value: "not measured", factRef: "session:s#usd" },
		]);
		assert.deepEqual(
			model?.stages.map((bar) => bar.stage),
			["send", "model"],
		);
		assert.deepEqual(
			context?.details.map((detail) => [detail.label, detail.value]),
			[
				["Window", "128,000"],
				["Window asked for", "200,000"],
				["Window from", "catalog"],
				["Provider count", "9,342"],
			],
		);
		assert.deepEqual(gap?.details, [{ label: "Records lost", value: "3", factRef: null }]);
		assert.equal(turn?.tone, "fail");
		assert.deepEqual(turn?.details.at(-1), { label: "Retries", value: "2", factRef: null });
		// Two entries of a kind at one instant keep distinct keys.
		assert.equal(new Set(rows.map((row) => row.key)).size, rows.length);
	});

	test("a call the cache report lists as a break names its bill and where its prefix diverged", () => {
		const cacheBreak = {
			callId: "call-1",
			attemptId: "attempt-1",
			at: "2026-10-30T10:00:03.000Z",
			verdict: "cold",
			expectedColdReasons: ["prompt_recompiled"],
			firstDivergentSection: { fact: { kind: "measured", value: "memory", source: "provider" }, display: "memory" },
			rePrefilled: quantity("4,000", "session:s#rePrefilled"),
			uncachedPrefill: quantity("4,000", "session:s#uncachedPrefill"),
			breakUsd: quantity("$0.0120", "session:s#breakUsd"),
		} as unknown as CacheBreak;
		const model = timelineRows(entries, [cacheBreak]).find((row) => row.kind === "Model call");
		assert.equal(model?.tone, "warn");
		assert.match(model?.title ?? "", / · cache break$/);
		assert.deepEqual(model?.details.slice(-4), [
			{ label: "Re-prefilled", value: "4,000", factRef: "session:s#rePrefilled" },
			{ label: "Break cost", value: "$0.0120", factRef: "session:s#breakUsd" },
			{ label: "Diverged at", value: "memory", factRef: null },
			{ label: "Expected cold", value: "prompt recompiled", factRef: null },
		]);
	});

	test("the timeline pages newest first, says how many earlier rows a page left out, and filters by kind", () => {
		const rows = timelineRows(entries);
		const first = timelinePage(rows, "", 2);
		assert.deepEqual(
			first.rows.map((row) => row.kind),
			["Turn", "Journal gap"],
		);
		assert.equal(first.earlier, 4);
		const gaps = timelinePage(rows, "Journal gap", 100);
		assert.equal(gaps.rows.length, 2);
		assert.equal(gaps.earlier, 0);
		assert.deepEqual(timelineKinds(rows), ["Model call", "Turn", "Session", "Journal gap", "Context"]);
		assert.equal(Object.keys(TIMELINE_KINDS).length, 17);
	});
});
