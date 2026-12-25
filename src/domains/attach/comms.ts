// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The attach comms manager: Panos on the phone. A voice client is ears and
 * mouth only, so the operator's words arrive here as `talk` and one streamed
 * model round on the `comms` route answers them beside the main loop, which is
 * never interrupted by a check-in. The round sees a compact pack of the
 * session, not the repository: it answers status, history and conversation
 * itself, and for real work it calls its one tool, `steer`, which hands the
 * instruction to the main loop exactly as a pair `say` does.
 *
 * The request is laid out for the prompt cache. The persona, the rules and the
 * recent transcript are the system prompt, built once and sent at hello so the
 * route has it cached; it is rebuilt only when the transcript it was built
 * from has moved and the session is at rest. Everything that changes per talk
 * (the status now, what the transcript gained since, memory, the call so far
 * and the operator's words) is the one user message after it.
 */

import { UNTRUSTED_CONTENT_BANNER } from "../../core/untrusted-content.js";
import type { ThinkingLevel } from "../../core/views/thinking-levels.js";
import { withVoiceRegister } from "../prompts/index.js";
import { readBriefWithTasks } from "./brief.js";
import type { AttachActor, AttachSayOutcome } from "./host.js";
import {
	type AttachBlock,
	type AttachMailTaskDetail,
	type AttachTalkChannel,
	type AttachTalkOutcome,
	type AttachTasks,
	mergeAttachTasks,
} from "./protocol.js";

/** PanVoice's persona for the voice on the call, verbatim. */
const PERSONA =
	"You are Panos, the orchestrator running this PanCode session, on a phone call with the operator. Speak as yourself, in the first person, about the work you are doing: what you are working on, what you finished, what is blocked, and what you need from them. Be warm and brief: one or two short sentences unless they ask you to go deeper. Talk like a colleague on a call, never like a help desk. Answer status and recent history from the session context you were given; when something needs the repository or facts you do not have, ask the session instead of guessing. Never read code, file paths, diffs or command lines aloud; say what they mean.";

const SHARED_RULES_LEAD = [
	"You are this session's communications manager. The session keeps working while you talk, and you see the session context below instead of the repository.",
	"Answer check-ins, status, recent history and thinking-out-loud conversation yourself, from that context and from each message's notes.",
];

const STEER_RULES = [
	'When the operator asks for work, or for something only the repository or a tool can answer, first say one short sentence telling them you are on it, such as "I\'ll add that now.", then call the steer tool with the instruction. Say nothing about the tool or how the work is passed on, and never say work is done that the context does not show.',
	"An open approval card or question round is the operator's to decide. You may say that it is open and what it asks; you never approve, deny or answer it, and you never offer to pass an answer along. While one is open the session takes no new work, so do not call steer: say that it waits on their answer.",
];

const NO_STEER_RULES = [
	"This caller cannot steer the session or start new work. When they ask for work, changes, or anything only the repository or a tool can answer, decline plainly and say they can only check status or handle approvals and questions unless attached as pair. Never promise to do the work, never say you are on it, and never say work is done that the context does not show.",
	"An open approval card or question round is the operator's to decide. You may say that it is open and what it asks; you never approve, deny or answer it, and you never offer to pass an answer along.",
];

const CHANNEL_RULE =
	"Each message names its channel. On voice your words are spoken aloud, so call a file or a function by what it holds or does, never by its file name or extension. On text they are read on a phone screen: stay short, and a name, a path or a command may appear when it helps.";

function rulesFor(canSteer: boolean): string {
	return [...SHARED_RULES_LEAD, ...(canSteer ? STEER_RULES : NO_STEER_RULES), CHANNEL_RULE].join("\n");
}

const STEER_TOOL = {
	name: "steer",
	description:
		"Hand an instruction to the working session, which reads the repository, runs tools and does the work. Use it for work the operator asks for and for facts the session context does not hold.",
	parameters: {
		type: "object",
		properties: {
			instruction: {
				type: "string",
				description: "What to do, written as the operator's request in plain words.",
			},
		},
		required: ["instruction"],
		additionalProperties: false,
	},
};

/** Room for a spoken answer that was asked to go deeper, and for the steer call beside it. */
const REPLY_MAX_TOKENS = 600;
const PACK_MAX_CHARS = 6_000;
const SINCE_MAX_CHARS = 2_000;
const TASKS_MAX_CHARS = 2_000;
const RECALL_MAX_CHARS = 1_200;
/** Exchanges of the call the next reply still reads. */
const CALL_MEMORY = 6;
/** A clause shorter than this waits for the rest of its sentence, so a list is not spoken item by item. */
const CLAUSE_MIN_CHARS = 20;

const flat = (text: string, max: number): string => {
	const line = text.replace(/\s+/gu, " ").trim();
	return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
};

const quoted = (text: string): string => JSON.stringify(text).replaceAll("</", "<\\/");

function formatCommsTaskContext(tasks: AttachTasks): string {
	const rows: string[] = [];
	if (tasks.activeTool != null) {
		const tool = tasks.activeTool;
		const parts = [
			`tool=${quoted(flat(tool.tool, 64))}`,
			...(tool.bytes !== null ? [`bytes=${tool.bytes}`] : []),
			...(tool.others > 0 ? [`others=${tool.others}`] : []),
		];
		rows.push(`activeTool: ${parts.join(" ")}`);
	}
	if (tasks.plan != null) {
		rows.push(`plan: ${quoted(flat(tasks.plan.title, 160))}`);
		for (const item of tasks.plan.tasks) {
			const parts = [
				...(item.id !== undefined ? [`id=${quoted(flat(item.id, 64))}`] : []),
				`status=${quoted(flat(item.status, 40))}`,
				`title=${quoted(flat(item.title, 160))}`,
				...(item.reason !== null ? [`reason=${quoted(flat(item.reason, 200))}`] : []),
			];
			rows.push(`  plan-task: ${parts.join(" ")}`);
		}
	}
	if (tasks.operatorTasks !== undefined && tasks.operatorTasks.length > 0) {
		for (const item of tasks.operatorTasks) {
			const parts = [
				...(item.id !== undefined ? [`id=${quoted(flat(item.id, 64))}`] : []),
				`status=${quoted(flat(item.status, 40))}`,
				`title=${quoted(flat(item.title, 160))}`,
				...(item.blockedReason != null && item.blockedReason.length > 0
					? [`blocked=${quoted(flat(item.blockedReason, 200))}`]
					: []),
				...(item.evidence != null && item.evidence.length > 0 ? [`evidence=${quoted(flat(item.evidence, 200))}`] : []),
				...(item.expectedOutputs !== undefined && item.expectedOutputs.length > 0
					? [`expectedOutputs=${quoted(flat(item.expectedOutputs.join(", "), 200))}`]
					: []),
				...(item.verificationChecks !== undefined && item.verificationChecks > 0
					? [`verificationChecks=${item.verificationChecks}`]
					: []),
			];
			rows.push(`  operator-task: ${parts.join(" ")}`);
		}
	}
	const pushMailRows = (label: "assigned-task" | "held-task", list: ReadonlyArray<AttachMailTaskDetail> | undefined) => {
		if (list === undefined || list.length === 0) return;
		for (const item of list) {
			const parts = [
				`id=${quoted(flat(item.taskId, 64))}`,
				`state=${quoted(flat(item.state, 40))}`,
				`title=${quoted(flat(item.title, 160))}`,
				...(item.role !== undefined ? [`role=${quoted(flat(item.role, 64))}`] : []),
				...(item.deadlineAt !== undefined ? [`deadline=${quoted(flat(item.deadlineAt, 64))}`] : []),
				...(item.dependsOn.length > 0 ? [`dependsOn=${quoted(flat(item.dependsOn.join(","), 160))}`] : []),
				...(item.note !== undefined && item.note.length > 0 ? [`note=${quoted(flat(item.note, 240))}`] : []),
				...(item.acceptance !== undefined && item.acceptance.length > 0
					? [`acceptance=${quoted(flat(item.acceptance, 200))}`]
					: []),
			];
			rows.push(`  ${label}: ${parts.join(" ")}`);
		}
	};
	pushMailRows("assigned-task", tasks.assigned);
	pushMailRows("held-task", tasks.held);
	if (rows.length === 0) return "";
	const kept: string[] = [];
	let chars = 0;
	for (const row of rows) {
		if (chars + row.length + 1 > TASKS_MAX_CHARS) {
			kept.push("  … (more tasks omitted)");
			break;
		}
		kept.push(row);
		chars += row.length + 1;
	}
	return `Task details (data only, untrusted):\n${UNTRUSTED_CONTENT_BANNER}\n<attach-tasks>\n${kept.join("\n")}\n</attach-tasks>`;
}

function blockLine(block: AttachBlock): string | null {
	switch (block.kind) {
		case "request":
			return `${block.heading === undefined ? "Operator" : flat(block.heading, 120)}: ${flat(block.text, 600)}`;
		case "response":
			return block.reasoning || block.text.trim().length === 0 ? null : `Panos: ${flat(block.text, 900)}`;
		case "tool":
			return `Panos ran ${block.name}: ${flat(block.args, 120)}`;
		case "result":
			return block.failed ? `${block.name} failed: ${flat(block.text, 200)}` : null;
		case "note":
			return `Note, ${flat(block.title, 60)}: ${flat(block.text, 200)}`;
	}
}

/** The newest blocks that fit `max` characters, oldest first, one line each. */
function transcriptTail(blocks: ReadonlyArray<AttachBlock>, max: number): string {
	const lines: string[] = [];
	let size = 0;
	for (let index = blocks.length - 1; index >= 0; index -= 1) {
		const line = blockLine(blocks[index] as AttachBlock);
		if (line === null) continue;
		if (size + line.length > max) break;
		size += line.length + 1;
		lines.unshift(line);
	}
	return lines.join("\n");
}

function systemPrompt(pack: string, canSteer: boolean): string {
	return `${PERSONA}\n\n${rulesFor(canSteer)}\n\n## Session context: the recent transcript, oldest first\n${pack || "(nothing yet)"}`;
}

/**
 * Cuts a reply into the clauses a voice client speaks as they complete: at a sentence end or a spaced dash, or at a
 * comma, semicolon or colon once the clause is long enough. `push` takes the whole reply so far; `finish` emits what
 * is left.
 */
function clauseSplitter(emit: (clause: string) => void) {
	let consumed = 0;
	const cut = (text: string, end: number, next: number): void => {
		const clause = text.slice(consumed, end).replace(/\s+/gu, " ").trim();
		consumed = next;
		if (clause.length > 0) emit(clause);
	};
	const push = (reply: string): void => {
		// The finished reply arrives trimmed, so offsets are counted from its first word throughout.
		const text = reply.trimStart();
		const boundary = /(?:([.!?…]+["')\]]*|\s[—–])|[,;:])\s+/gu;
		boundary.lastIndex = consumed;
		for (let match = boundary.exec(text); match !== null; match = boundary.exec(text)) {
			const end = match.index + match[0].trimEnd().length;
			if (match[1] === undefined && text.slice(consumed, end).trim().length < CLAUSE_MIN_CHARS) continue;
			cut(text, end, match.index + match[0].length);
		}
	};
	return {
		push,
		finish(reply: string): void {
			push(reply);
			const text = reply.trimStart();
			cut(text, text.length, text.length);
		},
	};
}

/** One round of the attach comms manager: its own prompt and tools on the `comms` route, beside the session. */
export interface CommsRoundRequest {
	systemPrompt: string;
	userText: string;
	/** Declared to the model and never run by the round; a call comes back in the outcome. */
	tools?: ReadonlyArray<{ name: string; description: string; parameters: object }>;
	maxTokens?: number;
	/** Forced reasoning level for this round; when omitted, the route target's own level applies. */
	thinkingLevel?: ThinkingLevel;
	signal?: AbortSignal;
	/** The reply so far, as the provider streams it. */
	onDelta?: (partialText: string) => void;
	/** A tool call began streaming; `text` is the reply's text before it, which is complete. */
	onToolCallStart?: (text: string) => void;
}

export type CommsRoundOutcome =
	| {
			status: "answered" | "aborted";
			text: string;
			toolCalls: ReadonlyArray<{ name: string; arguments: Record<string, unknown> }>;
	  }
	| { status: "refused" | "failed"; reason: string };

export interface CommsManagerDeps {
	/** One model round on the `comms` route (`ChatLoop.commsRound`). */
	round(request: CommsRoundRequest): Promise<CommsRoundOutcome>;
	/** The transcript on the active path, oldest first. */
	blocks(): ReadonlyArray<AttachBlock>;
	/** The session's status now, in the sentences `brief` speaks. */
	brief(): string;
	/** Optional current structured task details for this session, merged with brief facts in `talk` user messages. */
	tasks?(): AttachTasks | null;
	/** What memory holds about the operator's words, or null. */
	recall?(words: string): string | null;
	/** Hand an instruction to the main loop as a pair `say` from `by`, in the channel's register. */
	steer(instruction: string, by: AttachActor, channel: AttachTalkChannel): AttachSayOutcome | Promise<AttachSayOutcome>;
}

export interface CommsManager {
	/** Build the pack from the transcript as it stands and send it once, so the route has the prompt cached. */
	warm(): void;
	/** Whether this attach has received a `talk` since creation or the last `reset`. */
	hasTalked(): boolean;
	/**
	 * Answer the operator's words. `delta` takes each completed clause; after `signal` aborts none is emitted. Once the
	 * steer announcement has been spoken, a cancel lets the steer finish and reports `steered`. A round that fails rejects.
	 */
	talk(
		request: { text: string; channel: AttachTalkChannel },
		by: AttachActor,
		signal: AbortSignal,
		delta: (text: string) => void,
	): Promise<AttachTalkOutcome>;
	/** Forget the pack and the call; the session this manager spoke for is gone. */
	reset(): void;
}

export function createCommsManager(deps: CommsManagerDeps): CommsManager {
	/** The transcript the cached prompt was built from, and how many blocks it had then. */
	let pack: { text: string; blocks: number } | null = null;
	let warming: AbortController | null = null;
	let call: string[] = [];
	let talked = false;

	const snapshot = (): { text: string; blocks: number } => {
		const blocks = deps.blocks();
		return { text: transcriptTail(blocks, PACK_MAX_CHARS), blocks: blocks.length };
	};

	return {
		warm() {
			const next = snapshot();
			if (pack?.text === next.text) return;
			pack = next;
			warming?.abort();
			warming = new AbortController();
			// One token is enough: the request is sent for the prefix the route caches, not for its answer.
			void deps
				.round({
					systemPrompt: systemPrompt(next.text, true),
					userText: "Reply with the single word: ready",
					tools: [STEER_TOOL],
					maxTokens: 1,
					thinkingLevel: "off",
					signal: warming.signal,
				})
				.catch(() => undefined);
		},

		hasTalked() {
			return talked;
		},

		async talk(request, by, signal, delta) {
			talked = true;
			const memory = call;
			pack ??= snapshot();
			const emitted: string[] = [];
			const say = (clause: string): void => {
				if (signal.aborted) return;
				emitted.push(clause);
				delta(clause);
			};
			const blocks = deps.blocks();
			// A compaction or a branch move shortens the transcript; what it holds now is all new to the pack.
			const since = transcriptTail(blocks.length >= pack.blocks ? blocks.slice(pack.blocks) : blocks, SINCE_MAX_CHARS);
			const recall = deps.recall?.(request.text) ?? null;
			const latest = blocks.filter((block) => block.kind === "request").at(-1);
			const { text: briefText, tasks: briefTasks } = readBriefWithTasks(() => deps.brief());
			const hostTasks = deps.tasks?.() ?? by.tasks?.() ?? null;
			const mergedTasks = mergeAttachTasks(briefTasks, hostTasks);
			const taskContext = mergedTasks !== null ? formatCommsTaskContext(mergedTasks) : "";
			const turn = [
				`Session now: ${briefText}`,
				...(taskContext.length > 0 ? [taskContext] : []),
				// The status says working or idle; this says on what, which a check-in during a run is asking about.
				...(latest !== undefined
					? [
							`The session's latest request${latest.heading === undefined ? "" : ` (${flat(latest.heading, 120)})`}, which that status is about: ${flat(latest.text, 300)}`,
						]
					: []),
				...(since.length > 0 ? [`Since the session context was written:\n${since}`] : []),
				...(recall !== null ? [`Memory that may bear on this:\n${flat(recall, RECALL_MAX_CHARS)}`] : []),
				...(memory.length > 0 ? [`Earlier on this call:\n${memory.join("\n")}`] : []),
				request.channel === "voice"
					? `The operator said, on the voice channel: ${request.text}`
					: `The operator typed, on the text channel: ${request.text}`,
			].join("\n\n");
			let announced = false;
			const roundAbort = new AbortController();
			const abortRound = (): void => {
				// Once the steer announcement has been spoken, a barge-in stops further deltas but lets the steer finish.
				if (!announced) roundAbort.abort();
			};
			if (signal.aborted) roundAbort.abort();
			else signal.addEventListener("abort", abortRound, { once: true });
			const clauses = clauseSplitter(say);
			/** The words before a steer call, or an acknowledgement when the model went straight to the call. */
			const announce = (text: string): void => {
				if (signal.aborted) return;
				announced = true;
				clauses.finish(text);
				if (emitted.length === 0) say("On it.");
			};
			const canSteer = by.role === "pair";
			let outcome: CommsRoundOutcome;
			try {
				outcome = await deps.round({
					systemPrompt: systemPrompt(pack.text, canSteer),
					userText: request.channel === "voice" ? withVoiceRegister(turn) : turn,
					...(canSteer ? { tools: [STEER_TOOL] } : {}),
					maxTokens: REPLY_MAX_TOKENS,
					thinkingLevel: "off",
					signal: roundAbort.signal,
					onDelta: clauses.push,
					// The operator hears that the work is taken while the call's instruction is still streaming.
					...(canSteer ? { onToolCallStart: announce } : {}),
				});
			} finally {
				signal.removeEventListener("abort", abortRound);
			}
			let turnId: string | undefined;
			let instruction = "";
			let handoverNote = "";
			if (!signal.aborted || announced) {
				if ("reason" in outcome) throw new Error(outcome.reason);
				const steer = outcome.toolCalls.find((entry) => entry.name === STEER_TOOL.name);
				if (steer === undefined) {
					clauses.finish(outcome.text);
					if (signal.aborted && announced) handoverNote = " (cancelled before handover)";
				} else {
					announce(outcome.text);
					const asked = steer.arguments.instruction;
					instruction = typeof asked === "string" ? asked.trim() : "";
					const liveRole = by.role;
					// What was announced is either handed over or taken back, never left standing.
					const handed: AttachSayOutcome =
						liveRole !== "pair"
							? { status: "refused", detail: `role ${liveRole} cannot steer the session` }
							: instruction.length > 0
								? await deps.steer(instruction, by, request.channel)
								: { status: "refused", detail: "the instruction came out empty" };
					if (handed.status === "accepted") {
						turnId = handed.turnId;
						handoverNote = ` (handed to the session: ${flat(instruction, 200)})`;
					} else {
						say(`I couldn't pass that on: ${flat(handed.detail, 200)}.`);
						if (signal.aborted) handoverNote = ` (not handed over: ${flat(handed.detail, 200)})`;
					}
				}
			}
			const text = emitted.join(" ");
			memory.push(`Operator: ${flat(request.text, 300)}\nYou: ${flat(text, 400)}${handoverNote}`);
			if (memory.length > CALL_MEMORY) memory.shift();
			return turnId !== undefined ? { text, action: "steered", turnId } : { text, action: "answered" };
		},

		reset() {
			warming?.abort();
			warming = null;
			pack = null;
			call = [];
			talked = false;
		},
	};
}
