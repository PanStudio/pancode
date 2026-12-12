// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import type { DomainContext } from "../../src/core/domain-loader.js";
import type { MiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import type { SessionContract, SessionEntryInput } from "../../src/domains/session/contract.js";
import type { MessageEntry, SessionEntry } from "../../src/domains/session/entries.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { openSession } from "../../src/engine/session.js";
import type { AgentMessage } from "../../src/engine/types.js";
import { createHostInserts } from "../../src/session-control/host-inserts.js";
import { buildModelReplayAgentMessagesFromTurns } from "../../src/session-control/model-session-replay.js";
import { thinkingLengthRecoveryMessages } from "../../src/session-control/thinking-length-recovery.js";
import { type CaptureScript, chatHarness, startCaptureServer, wireElements } from "../harness/context-capture.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

/** Gives each test of the enclosing suite a fresh PanCode home and an empty project directory under it as its cwd. */
function useScratchProject(prefix: string): void {
	let env: IsolatedPancodeEnv;
	let previousCwd: string;
	beforeEach(async () => {
		env = await isolatePancodeEnv(prefix);
		previousCwd = process.cwd();
		const project = path.join(env.dir, "project");
		mkdirSync(project);
		process.chdir(project);
	});
	afterEach(() => {
		process.chdir(previousCwd);
		env.restore();
	});
}

const AT = "2026-09-21T09:00:00.000Z";

describe("context fold witnesses", () => {
	useScratchProject("context-fold-witnesses-");

	const newSession = (): SessionContract =>
		createSessionBundle({ bus: { emit() {} } } as unknown as DomainContext).contract;

	function appendEntries(session: SessionContract, entries: SessionEntry[]) {
		for (const entry of entries) session.appendEntry(entry as SessionEntryInput);
	}

	const READ = "read";

	function message(
		turnId: string,
		parentTurnId: string | null,
		role: MessageEntry["role"],
		payload: unknown,
	): MessageEntry {
		return { kind: "message", turnId, parentTurnId, timestamp: AT, role, payload };
	}

	const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
		type: "toolCall",
		id,
		name,
		arguments: args,
	});

	function callRow(turnId: string, parent: string, ...content: ReturnType<typeof toolCall>[]) {
		return message(turnId, parent, "assistant", { content, stopReason: "toolUse" });
	}

	function readCall(turnId: string, parent: string, id: string, file: string) {
		return callRow(turnId, parent, toolCall(id, READ, { path: file }));
	}

	function resultRow(
		turnId: string,
		parentTurnId: string,
		id: string,
		toolName: string,
		text: string,
		details?: unknown,
	) {
		return message(turnId, parentTurnId, "tool_result", {
			toolCallId: id,
			toolName,
			result: { content: [{ type: "text", text }], ...(details === undefined ? {} : { details }) },
		});
	}

	function readResult(turnId: string, parent: string, id: string, text: string, details?: unknown) {
		return resultRow(turnId, parent, id, READ, text, details);
	}

	async function captureServer(t: TestContext, script: CaptureScript = () => ({ text: "answered" })) {
		const server = await startCaptureServer(script);
		t.after(() => server.close());
		return server;
	}

	describe("W2 (F6 -> CF-4): the full element sequence with inserts", () => {
		const REMINDER: AgentMessage = { role: "user", content: "<system-reminder>pending</system-reminder>", timestamp: 1 };
		const RESTORATION: AgentMessage = {
			role: "user",
			content: "<system-reminder>restored</system-reminder>",
			timestamp: 2,
		};
		const flat = (messages: ReadonlyArray<AgentMessage>): string[] =>
			messages.map((item) => {
				const content = (item as { content?: unknown }).content;
				const blocks = Array.isArray(content) ? (content as Array<{ type?: string; text?: string }>) : [];
				const text =
					typeof content === "string"
						? content
						: blocks.every((block) => block.type === "text")
							? blocks.map((block) => block.text).join("")
							: JSON.stringify(content);
				return `${item.role}:${text}`;
			});
		const once = (elements: string[], insert: AgentMessage): number => {
			const [text] = flat([insert]);
			strictEqual(elements.filter((element) => element === text).length, 1, `${text} renders once`);
			return elements.indexOf(text ?? "");
		};
		/** One session the way the loop keeps it: each row converted onto the live history as it is written. */
		function ledger() {
			const session = newSession();
			const id = session.create({ cwd: process.cwd() }).id;
			let leaf: string | null = null;
			const runtime = { agent: { state: { messages: [] as AgentMessage[] } } };
			const inserts = createHostInserts({ session, readSessionEntries: () => session.readEntries(), leaf: () => leaf });
			const render = (entries: ReadonlyArray<SessionEntry>) =>
				flat(buildModelReplayAgentMessagesFromTurns(entries, leaf ? { activeLeafTurnId: leaf } : {}));
			const write = (...rows: MessageEntry[]) => {
				appendEntries(session, rows);
				leaf = rows.at(-1)?.turnId ?? leaf;
			};
			const row = (...rows: MessageEntry[]) => {
				write(...rows);
				runtime.agent.state.messages.push(...buildModelReplayAgentMessagesFromTurns(rows));
			};
			/** A checkpoint commits: the shared publication re-issues, then the live history is rebuilt from the ledger. */
			const checkpoint = (kept: string | null) => {
				session.appendEntry({
					kind: "compactionSummary",
					turnId: "cp",
					parentTurnId: kept ?? leaf,
					summary: "the checkpoint",
					tokensBefore: 10_000,
					firstKeptTurnId: kept ?? "",
					messagesSummarized: 4,
					isSplitTurn: false,
					trigger: kept === null ? "step" : "force",
				} as SessionEntryInput);
				inserts.reissueUnsent();
				runtime.agent.state.messages = buildModelReplayAgentMessagesFromTurns(
					session.readEntries(),
					leaf ? { activeLeafTurnId: leaf } : {},
				);
			};
			const live = () => flat(runtime.agent.state.messages);
			const rebuilt = () => render(session.readEntries());
			const selected = (turnId: string) =>
				flat(buildModelReplayAgentMessagesFromTurns(session.readEntries(), { uptoTurnId: turnId }));
			const reopened = async () => {
				await session.close();
				return render(openSession(id).turns() as SessionEntry[]);
			};
			const resume = (turnId: string) => {
				session.resume(id);
				leaf = turnId;
			};
			row(user("u1", null, "first"), assistant("a1", "u1", "one"));
			return { session, inserts, runtime, row, write, checkpoint, live, rebuilt, selected, reopened, resume };
		}
		const assistant = (turnId: string, parent: string, text: string) =>
			message(turnId, parent, "assistant", { content: [{ type: "text", text }], stopReason: "stop" });
		const user = (turnId: string, parent: string | null, text: string) => message(turnId, parent, "user", { text });

		function withPendingReminder() {
			const l = ledger();
			l.row(user("u2", "a1", "second"));
			l.inserts.insert(l.runtime, "reminder", [REMINDER]);
			return l;
		}

		function withRestoredPrompt() {
			const l = ledger();
			// Write the user row, install restoration before it, then let the engine take the prompt.
			const prompt = user("u2", "a1", "second");
			l.write(prompt);
			l.inserts.insert(l.runtime, "memory-restoration", [RESTORATION], { before: "u2" });
			l.runtime.agent.state.messages.push(...buildModelReplayAgentMessagesFromTurns([prompt]));
			return l;
		}

		for (const cut of ["a full cut", "a kept suffix"] as const)
			for (const sent of [false, true])
				it(`after ${cut}, ${sent ? "after a send with no reply" : "before send"}: live, rebuilt and reopened agree`, async () => {
					const l = withPendingReminder();
					deepStrictEqual(l.rebuilt(), l.live(), "the record renders where the live history holds it");
					if (sent) l.inserts.dispatched();
					l.checkpoint(cut === "a full cut" ? null : "u2");
					const rebuilt = l.rebuilt();
					deepStrictEqual(l.live(), rebuilt, "the rebuilt live history is the render");
					if (cut === "a full cut" && sent) {
						// The request that carried it is summarized history now; a portable summary does not carry inserts.
						ok(!rebuilt.some((element) => element === flat([REMINDER])[0]), "a sent insert is not re-issued");
					} else {
						const at = once(rebuilt, REMINDER);
						strictEqual(at, rebuilt.length - 1, "it stays at the tail, after the checkpoint or its kept anchor");
						if (cut === "a kept suffix") strictEqual(rebuilt[at - 1], "user:second");
					}
					l.row(user("u3", "u2", "after"));
					const next = l.live();
					deepStrictEqual(l.rebuilt(), next, "the next request renders as live");
					deepStrictEqual(await l.reopened(), next, "and a reopen renders the same");
				});

		it("a dispatch in another session leaves this session's unsent insert pending", () => {
			const l = withPendingReminder();
			l.session.create({ cwd: process.cwd() });
			l.write(user("b1", null, "other session"));
			l.inserts.dispatched();
			l.resume("u2");
			l.checkpoint(null);
			const rebuilt = l.rebuilt();
			strictEqual(once(rebuilt, REMINDER), rebuilt.length - 1, "the cut re-issues it after the checkpoint");
		});

		it("one submit with restoration and queued steering: live, rebuilt and reopened agree", async () => {
			const l = withRestoredPrompt();
			l.inserts.dispatched();
			l.row(readCall("a2", "u2", "c2", "src/a.ts"), readResult("r2", "a2", "c2", "body"));
			l.inserts.insert(l.runtime, "reminder", [REMINDER]);
			// The steering the operator queued lands after the tail reminder, then the reply.
			l.row(user("s", "r2", "also check b"), assistant("a3", "s", "done"));
			const live = l.live();
			deepStrictEqual(l.rebuilt(), live, "the render places both inserts where the live history holds them");
			strictEqual(live[once(live, RESTORATION) + 1], "user:second", "the restoration leads its user row");
			strictEqual(live[once(live, REMINDER) + 1], "user:also check b", "the reminder precedes the steering");
			l.checkpoint("u2");
			const rebuilt = l.rebuilt();
			const keptFrom = live.indexOf(flat([RESTORATION])[0] ?? "");
			deepStrictEqual(rebuilt.slice(-(live.length - keptFrom)), live.slice(keptFrom), "the kept submit is the live one");
			strictEqual(rebuilt[once(rebuilt, RESTORATION) + 1], "user:second", "a kept submit keeps its restoration");
			strictEqual(rebuilt[once(rebuilt, REMINDER) + 1], "user:also check b");
			deepStrictEqual(await l.reopened(), rebuilt, "a reopen renders the same");
		});

		it("a /tree selection of a user row keeps the restoration its request carried", () => {
			const l = withRestoredPrompt();
			const sent = l.live();
			l.inserts.dispatched();
			l.row(assistant("a2", "u2", "two"));
			deepStrictEqual(l.selected("u2"), sent, "the selection renders what the request at u2 carried, ending at u2");
		});

		it("a cut that keeps a recovered reply but not its user row drops the reply and the exchange together", () => {
			const l = ledger();
			l.row(user("u2", "a1", "second"));
			l.write(
				message("t", "u2", "assistant", {
					content: [{ type: "thinking", thinking: "deliberating" }],
					stopReason: "length",
				}),
			);
			const exchange = thinkingLengthRecoveryMessages({ provider: "p", api: "openai-completions", model: "m" });
			const call = exchange[0] as AgentMessage;
			const callRow = l.inserts.reserveRowId(call);
			l.inserts.record("thinking-length-recovery", exchange, { replaces: ["t", callRow], exclude: ["t"] });
			l.inserts.dispatched();
			l.write(message(callRow, "t", "assistant", { ...call }), assistant("f", callRow, "final"));
			const answered = (elements: string[]) =>
				elements.filter(
					(element) => element.startsWith("assistant:") && element.includes("pancode_thinking_length_reprompt"),
				).length === elements.filter((element) => element.startsWith("toolResult:")).length;
			ok(answered(l.rebuilt()), "before the cut the call is answered");
			l.checkpoint("t");
			const rebuilt = l.rebuilt();
			ok(answered(rebuilt), "after the cut the call and its result are kept or dropped together");
			ok(!rebuilt.some((element) => element.includes("deliberating")), "the discarded reply stays discarded");
			strictEqual(rebuilt.at(-1), "assistant:final");
		});
	});

	describe("W13 (F15 -> CF-2): admission prices the attempt it sends", () => {
		const lockNone = (): MiddlewareToolChoiceControl => ({
			apply() {},
			current: () => ({ kind: "none" }),
			toolStarted() {},
			completeRound: () => null,
			reset() {},
		});
		const auto = (): MiddlewareToolChoiceControl => ({ ...lockNone(), current: () => ({ kind: "auto" }) });

		it("a middleware none lock sent as auto is priced with its directive at the fit boundary", {
			timeout: 120_000,
		}, async (t) => {
			// The route rejects tool_choice "none", so a middleware text lock goes out as "auto" with the directive.
			const server = await captureServer(t, (request) =>
				request.body.tool_choice === "none"
					? { status: 400, error: "400 tool_choice 'none' is not supported by this model" }
					: { text: "answered" },
			);
			const prompt = "summarize what you know";
			/** Whether one fresh submit at `window` reaches the server. */
			const sends = async (window: number, choice: () => MiddlewareToolChoiceControl): Promise<boolean> => {
				const harness = chatHarness({ server, route: { window }, middlewareToolChoice: choice() });
				const before = server.requests.length;
				try {
					harness.session.create({ cwd: process.cwd() });
					await harness.submit(prompt);
				} finally {
					await harness.close();
				}
				return server.requests.length > before;
			};
			ok(await sends(131_072, lockNone), "the rejection is learned");
			/** The smallest window that admits the request. */
			const boundary = async (choice: () => MiddlewareToolChoiceControl): Promise<number> => {
				let low = 1_000;
				let high = 131_072;
				while (low < high) {
					const mid = Math.floor((low + high) / 2);
					if (await sends(mid, choice)) high = mid;
					else low = mid + 1;
				}
				return low;
			};
			const plain = await boundary(auto);
			const locked = await boundary(lockNone);
			const sent = server.requests.filter((request) => request.body.tool_choice === "auto").at(-1);
			ok(sent && wireElements(sent).some((element) => element.includes("final synthesis")), "the directive was sent");
			ok(locked > plain, `the directive is priced: plain fits at ${plain}, locked at ${locked}`);
		});
	});
});
