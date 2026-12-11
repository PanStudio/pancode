// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert, {
	deepStrictEqual,
	doesNotMatch,
	match,
	notDeepStrictEqual,
	ok,
	rejects,
	strictEqual,
} from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it, test } from "node:test";
import { Lexer } from "marked";
import { inferKeyProvider } from "../../src/cli/key-prefix.js";
import {
	buildProjectTrustCard,
	launchTrustNotices,
	projectConnectionNeeds,
	projectTrustCardChoice,
	projectTrustCardReviewFiles,
	renderProjectTrustCard,
	trustProjectCard,
} from "../../src/cli/project-trust-card.js";
import {
	HEADLESS_PERMISSION_DENIED_MARKER,
	HEADLESS_PERMISSION_DENIED_REASON,
} from "../../src/core/headless-permission.js";
import { readStrictLayeredSettings } from "../../src/core/settings-layers.js";
import { STORE_REPLACES_ARG } from "../../src/core/store-paths.js";
import type { TelemetryContext } from "../../src/core/telemetry/context.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import {
	probeTerminalBackground,
	probeTerminalHost,
	terminalSupportsSixel,
} from "../../src/core/terminal-background.js";
import {
	hostInterfaceValues,
	reportRefreshRate,
	reportTerminalVersion,
	terminalHost,
	terminalRefreshMilliHertz,
} from "../../src/core/terminal-host.js";
import {
	detectTerminalKeyHost,
	mapGreekKeyLetter,
	rewriteTerminalKeyInput,
	type TerminalKeyLayerId,
	type TerminalLeaderKey,
} from "../../src/core/terminal-keys.js";
import { ToolNames } from "../../src/core/tool-names.js";
import {
	captureProjectSurface,
	recordProjectSurfaceTrust,
	revokeProjectSurfaceTrust,
	workspaceTrustDirectory,
} from "../../src/core/workspace-trust.js";
import { getRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../src/domains/providers/runtimes/builtins.js";
import { createSafetyJudge, type SafetyJudgeConfig } from "../../src/domains/safety/safety-judge.js";
import { isArcadeTrigger } from "../../src/domains/session/easter-eggs.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createArcadeState, steerArcade, tickArcade } from "../../src/interactive/arcade-game.js";
import {
	ARCADE_PAUSED_NOTICE,
	arcadeSize,
	createArcadePhraseScreen,
	openArcadeOverlay,
	renderArcade,
} from "../../src/interactive/arcade-overlay.js";
import { createChatPanel } from "../../src/interactive/chat-panel.js";
import { rehydrateChatPanelFromTurns } from "../../src/interactive/chat-renderer.js";
import type { DispatchBoardRow } from "../../src/interactive/dispatch-row-model.js";
import { createInteractiveTickers } from "../../src/interactive/interactive-tickers.js";
import { createOverlayPermissionLifecycle } from "../../src/interactive/overlay-permission-lifecycle.js";
import { createAskUserViewForTesting } from "../../src/interactive/overlays/ask-user.js";
import { setPaletteSkin } from "../../src/interactive/theme/tokens.js";
import {
	describeCallAction,
	describeCallTarget,
	sanitizeCallTargetText,
	sanitizeMultilineDisplayText,
} from "../../src/lib/call-target/call-target.js";
import { createRedactionTally, redactCommandOutputSecrets, redactSecretsText } from "../../src/lib/secrets/redact.js";
import { redactSecretString } from "../../src/lib/secrets/redaction.js";
import type { ApprovalRequestView } from "../../src/session-control/approval-request-view.js";
import type { ChatLoopEvent } from "../../src/session-control/chat-loop.js";
import { runGatewayChain } from "../../src/tools/gateway/chain.js";
import type { PermissionRequiredMeta } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
import { footerState } from "../harness/footer-fixture.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("key-prefix", () => {
	test("a key prefix names its provider only when no other provider shares it", () => {
		registerBuiltinRuntimes(getRuntimeRegistry());
		for (const [key, provider] of [
			["sk-ant-api03-abc", "anthropic"],
			["sk-proj-abc", "openai"],
			["sk-svcacct-abc", "openai"],
			["sk-or-v1-abc", "openrouter"],
			["gsk_abc", "groq"],
			["AIzaSyabc", "google"],
			["  sk-ant-padded  ", "anthropic"],
		] as const) {
			strictEqual(inferKeyProvider(key), provider, key);
		}
		// `sk-` alone is an older OpenAI key and a DeepSeek key.
		strictEqual(inferKeyProvider("sk-0123456789abcdef"), undefined);
		strictEqual(inferKeyProvider("not-a-known-key"), undefined);
	});
});

describe("interactive-ticker-idle", () => {
	function scheduler() {
		const live = new Map<object, () => void>();
		return {
			live,
			scheduleInterval: (callback: () => void) => {
				const handle = {};
				live.set(handle, callback);
				return handle;
			},
			clearScheduledInterval: (handle: object) => {
				live.delete(handle);
			},
			/** One second passes: every armed interval fires once. */
			tick() {
				for (const callback of [...live.values()]) callback();
			},
		};
	}

	test("the fleet ticker sleeps while nothing is live and a run event wakes it", () => {
		const clock = scheduler();
		const row = footerState().dispatchRows[0];
		ok(row);
		let rows: DispatchBoardRow[] = [];
		// A retry restored or scheduled by dispatch reaches the board only through reconcile.
		let retryPending = false;
		let reconciles = 0;
		let renders = 0;
		const tickers = createInteractiveTickers({
			tui: { terminal: { columns: 100, rows: 30 }, requestRender: () => (renders += 1), showOverlay: () => ({}) as never },
			dispatchBoardStore: {
				activeRows: () => rows,
				reconcile() {
					reconciles += 1;
					if (retryPending) rows = [{ ...row, status: "retrying" }];
				},
			},
			contextActivityStore: { active: () => false, current: () => null },
			getOverlayState: () => "closed",
			isFooterExpanded: () => false,
			scheduleInterval: clock.scheduleInterval,
			clearScheduledInterval: clock.clearScheduledInterval,
		});
		try {
			// The first tick reconciles once, so a retry restored at boot still shows; idle, the ticker then stops.
			clock.tick();
			strictEqual(reconciles, 1);
			strictEqual(clock.live.size, 0, "an idle session keeps no 1 s ticker");
			for (let second = 0; second < 5; second++) clock.tick();
			deepStrictEqual([reconciles, renders], [1, 0], "nothing reconciles or repaints while idle");

			// A run event repaints the task island, which wakes the ticker; it runs while the run is live.
			rows = [{ ...row, status: "running" }];
			tickers.renderTaskIsland();
			strictEqual(clock.live.size, 1);
			clock.tick();
			clock.tick();
			deepStrictEqual([reconciles, renders], [3, 2]);

			// The run fails and dispatch schedules its retry: the failure's repaint wakes the ticker, and the
			// reconcile that follows finds the retry, so the row keeps the ticker running.
			rows = [];
			retryPending = true;
			tickers.renderTaskIsland();
			clock.tick();
			strictEqual(reconciles, 4);
			strictEqual(rows[0]?.status, "retrying");
			strictEqual(clock.live.size, 1, "a retrying row is live");

			retryPending = false;
			rows = [];
			clock.tick();
			strictEqual(clock.live.size, 0, "the ticker stops once nothing is live");
			tickers.renderContextIsland();
			strictEqual(clock.live.size, 1, "context activity wakes it too");
		} finally {
			tickers.dispose();
		}
		strictEqual(clock.live.size, 0);
	});

	test("the Fleet Runs repaint ticker ends when the board closes", () => {
		const clock = scheduler();
		let overlay = "dispatch-board";
		let renders = 0;
		const tickers = createInteractiveTickers({
			tui: { terminal: { columns: 100, rows: 30 }, requestRender: () => (renders += 1), showOverlay: () => ({}) as never },
			dispatchBoardStore: { activeRows: () => [], reconcile() {} },
			contextActivityStore: { active: () => false, current: () => null },
			getOverlayState: () => overlay,
			isFooterExpanded: () => false,
			scheduleInterval: clock.scheduleInterval,
			clearScheduledInterval: clock.clearScheduledInterval,
		});
		try {
			clock.tick();
			tickers.startDispatchBoardTicker();
			strictEqual(clock.live.size, 1);
			clock.tick();
			strictEqual(renders, 1, "the open board repaints its elapsed times");
			overlay = "closed";
			clock.tick();
			strictEqual(clock.live.size, 0, "a closed board leaves no ticker behind");
			strictEqual(renders, 1);
		} finally {
			tickers.dispose();
		}
	});
});

describe("arcade-egg", () => {
	describe("arcade egg", () => {
		it("opens only on its trigger phrase", () => {
			assert.equal(isArcadeTrigger("Insert coin!"), true);
			assert.equal(isArcadeTrigger("  pancode,  insert coin. "), true);
			assert.equal(isArcadeTrigger("please insert coin into the parser"), false);
		});

		it("moves the player, stops at walls and turns when the way opens", () => {
			const state = createArcadeState(["#####", "#. P#", "#####"]);
			assert.equal(state.player.facing, "left");
			tickArcade(state);
			assert.deepEqual([state.player.x, state.player.y], [2, 1]);
			steerArcade(state, "up");
			tickArcade(state);
			// Up is a wall: the turn waits and the player keeps going left.
			assert.deepEqual([state.player.x, state.player.y], [1, 1]);
			assert.equal(state.player.next, "up");
			tickArcade(state);
			assert.deepEqual([state.player.x, state.player.y], [1, 1]);
		});

		it("eats bugs and issues, and wins when none are left", () => {
			const state = createArcadeState(["######", "#*.P #", "######"]);
			assert.equal(state.remaining, 2);
			tickArcade(state);
			assert.equal(state.score, 10);
			assert.equal(state.status, "playing");
			tickArcade(state);
			assert.equal(state.score, 60);
			assert.equal(state.status, "won");
		});

		it("loses when a gate ghost catches the player", () => {
			const walk = createArcadeState(["######", "#1 P.#", "######"]);
			tickArcade(walk);
			assert.equal(walk.status, "playing");
			tickArcade(walk); // the player walks into the ghost's cell
			assert.equal(walk.status, "lost");
			const chase = createArcadeState(["#######", "#1  P.#", "#######"]);
			tickArcade(chase);
			tickArcade(chase); // the ghost steps onto the player on its move
			assert.equal(chase.status, "lost");
			assert.equal(chase.ghosts[0]?.label, "CI");
			assert.equal(tickArcade(chase), "lost");
		});

		it("shows a one-line notice in a terminal smaller than the maze", () => {
			const size = arcadeSize();
			const lines = renderArcade(createArcadeState(), size.columns - 1, size.rows);
			assert.equal(lines.length, 1);
			assert.match(lines[0] ?? "", /needs a \d+x\d+ terminal/);
			assert.equal(renderArcade(createArcadeState(), size.columns, size.rows).length, size.rows);
		});

		it("opens over the TUI and closes on q with its clock stopped", () => {
			const shown: {
				component: { handleInput?(data: string): void; render(width: number): string[] };
				hidden: boolean;
			}[] = [];
			const timers = new Set<number>();
			let closed = 0;
			const tui = {
				terminal: { columns: 80, rows: 30 },
				requestRender: () => {},
				showOverlay: (component: never) => {
					const entry = { component, hidden: false };
					shown.push(entry);
					return {
						hide: () => {
							entry.hidden = true;
						},
						setHidden: () => {},
						isHidden: () => entry.hidden,
						focus: () => {},
						unfocus: () => {},
						isFocused: () => !entry.hidden,
						getBounds: () => undefined,
					};
				},
			};
			const session = openArcadeOverlay(tui as never, {
				onClose: () => closed++,
				setInterval: (() => {
					timers.add(1);
					return 1;
				}) as never,
				clearInterval: ((id: number) => timers.delete(id)) as never,
			});
			assert.equal(session.isOpen(), true);
			assert.equal(shown.length, 1);
			assert.equal(timers.size, 1);
			assert.equal(shown[0]?.component.render(80).length, 30);
			shown[0]?.component.handleInput?.("w");
			shown[0]?.component.handleInput?.("q");
			assert.equal(session.isOpen(), false);
			assert.equal(shown[0]?.hidden, true);
			assert.equal(timers.size, 0);
			assert.equal(closed, 1);
			session.close();
			assert.equal(closed, 1);
		});

		it("steps aside while PanCode waits on the operator and resumes where it stopped (TUI-17)", () => {
			const shown: { hidden: boolean }[] = [];
			const clock: { tick?: () => void } = {};
			const running = new Set<number>();
			let nextId = 0;
			let waiting = false;
			let pauses = 0;
			const tui = {
				terminal: { columns: 80, rows: 30 },
				requestRender: () => {},
				showOverlay: () => {
					const entry = { hidden: false };
					shown.push(entry);
					return {
						hide: () => {
							entry.hidden = true;
						},
					};
				},
			};
			const session = openArcadeOverlay(tui as never, {
				needsOperator: () => waiting,
				onPause: () => pauses++,
				setInterval: ((fn: () => void) => {
					clock.tick = fn;
					running.add(++nextId);
					return nextId;
				}) as never,
				clearInterval: ((id: number) => running.delete(id)) as never,
			});
			waiting = true;
			assert.equal(session.resume(), true, "an open game has nothing to resume");
			clock.tick?.();
			assert.equal(session.isOpen(), false, "the approval or ask_user card gets the screen and the keys");
			assert.equal(session.isPaused(), true);
			assert.equal(shown[0]?.hidden, true);
			assert.equal(running.size, 0, "the game clock stops while paused");
			assert.equal(pauses, 1);
			assert.equal(session.resume(), false, "it stays put while the operator is still needed");
			waiting = false;
			assert.equal(session.resume(), true);
			assert.equal(session.isOpen(), true);
			assert.equal(session.isPaused(), false);
			assert.equal(shown.length, 2);
			assert.equal(running.size, 1);
			session.close();
			assert.equal(running.size, 0);
		});

		it("keeps the phrase out of the ask_user card a paused game stepped aside for (M-14)", async () => {
			assert.match(ARCADE_PAUSED_NOTICE, /answer Panos, then type the phrase to play on$/u);
			let paused = true;
			let phrases = 0;
			const screenKeys = createArcadePhraseScreen({ active: () => paused, onPhrase: () => phrases++ });
			const view = createAskUserViewForTesting({ rows: 40, screenKeys });
			const pending = view.ask([
				{ header: "Color", question: "Pick a color for the probe", options: [{ label: "Red" }, { label: "Blue" }] },
			]);
			// Its "n" was the card's note key, and Enter recorded "Red; sert coin".
			for (const key of "insert coin") view.handleInput(key);
			view.handleInput("\r");
			assert.equal(phrases, 1);
			// A key that leaves the phrase lets the held ones through ahead of it, in order.
			view.handleInput("c");
			view.handleInput("\x1b[B");
			paused = false;
			view.handleInput("\r");
			const result = await pending;
			assert.equal(result.answers[0]?.answer, "Blue");
			assert.equal(phrases, 1);
		});
	});
});

describe("streamed-code-fence", () => {
	// A streamed answer that is one long open code fence draws each complete line once and only the line still open on
	// each delta; every frame must read as the same text rendered whole. Lines here carry lexer state across line ends.
	const FENCE = [
		"```ts",
		"/* a block comment",
		"   that spans lines */ const greeting = `hello",
		// A template literal's placeholder, which the lint reads as a mistake inside a plain string.
		`${"$"}{name} and more\`;`,
		"",
		"function add(a: number, b: number): number {",
		"\treturn a + b; // a trailing comment",
		"}",
		`const long = "${"word ".repeat(30)}";`,
		"",
		"",
		"export { add };",
	].join("\n");

	const panel = (bareCodeFences = false) => {
		const view = createChatPanel({ now: () => 1_000, bareCodeFences });
		view.appendUser("Q");
		view.applyEvent({ type: "agent_start" } as never);
		return view;
	};
	// The reference is the same text finished, so no streamed path draws both sides of a comparison.
	const whole = (text: string, width: number, bareCodeFences = false): readonly string[] => {
		const view = panel(bareCodeFences);
		const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
		view.applyEvent({ type: "message_end", message } as never);
		return view.render(width);
	};
	// The stream holds its last character back until the next one shows how it joins, so a frame of `text` reads as all
	// of it but that character finished.
	const frame = (text: string, width: number, bareCodeFences = false): readonly string[] =>
		whole(text.slice(0, -1), width, bareCodeFences);

	afterEach(() => setPaletteSkin(undefined));

	for (const bareCodeFences of [false, true]) {
		test(`every frame of a streamed open fence matches the fence drawn whole${bareCodeFences ? " (export)" : ""}`, () => {
			const text = `Intro.\n\n${FENCE}\n`;
			for (const width of [24, 80]) {
				const streamed = panel(bareCodeFences);
				for (let at = 0; at < text.length; at += 3) {
					streamed.applyEvent({ type: "text_delta", delta: text.slice(at, at + 3) } as never);
					const end = Math.min(at + 3, text.length);
					deepStrictEqual(streamed.render(width), frame(text.slice(0, end), width, bareCodeFences), `at ${end}`);
				}
			}
		});
	}

	// Lines a fence holds that look like fence markers: each piece the open fence draws on its own must read them as the
	// whole fence does.
	const MARKER_LINES = {
		// A template literal ending in a lone backtick line, which Pi trims only as the last line of a code block.
		template: "```js\nconst t = `\n  line one\n`\nconsole.log(t);\nconst u = `\nx\n`\n",
		tildes: "~~~~\na\n~~\n~~~\nb\n",
		// Closing lines that close the fence for Pi: extra marker characters, or a tab indent of three spaces.
		"long closer": "```ts\nconst a = 1;\n```~~\nAfter the fence.\n",
		"mixed closer": "~~~ts\na = 1\n~~~`\nAfter the fence.\n",
		"tab closer": "```ts\na = 1\n\t```\nAfter the fence.\n",
		"crlf closer": "```ts\nconst a = 1;\r\nconst b = 2;\r\n```\r\nAfter the fence.\r\n",
		// A shorter fence line inside the fence ends inline math's own fence state, so `$a+b$` is set as math.
		"nested fence math": "````markdown\n```python\nprint(1)\n$a+b$ here\nmore\n```\n````\nAfter $c$.\n",
	};

	for (const [name, fence] of Object.entries(MARKER_LINES)) {
		test(`every frame of a streamed fence with ${name} lines matches the text drawn whole`, () => {
			const text = `Intro.\n\n${fence}`;
			for (const bareCodeFences of [false, true]) {
				for (const width of [23, 80]) {
					const streamed = panel(bareCodeFences);
					for (let at = 0; at < text.length; at += 2) {
						streamed.applyEvent({ type: "text_delta", delta: text.slice(at, at + 2) } as never);
						const end = Math.min(at + 2, text.length);
						deepStrictEqual(streamed.render(width), frame(text.slice(0, end), width, bareCodeFences), `at ${end}`);
					}
					const done = panel(bareCodeFences);
					const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
					for (const view of [streamed, done]) view.applyEvent({ type: "message_end", message } as never);
					deepStrictEqual(streamed.render(width), done.render(width), "finished");
				}
			}
		});
	}

	// A `$$` line whose body does not read as math yet is a paragraph, and the block after it is a block of its own,
	// until the closing line makes one math block of them all.
	const PENDING_MATH = {
		"a fence": "Intro.\n\n$$\n```x\n$$\n",
		"a heading": "Intro.\n\n$$\n# head\n$$\n",
		"blank lines": "Intro.\n\n$$\n\nfoo\n\n$$\n\nAfter.\n",
		"a heading inside a paragraph": "Para\n$$\nfoo\n# H\n$$\n\nAfter.\n",
	};

	for (const [name, text] of Object.entries(PENDING_MATH)) {
		test(`every frame of streamed display math opened before ${name} matches the text drawn whole`, () => {
			for (const width of [23, 80]) {
				const streamed = panel();
				for (let at = 0; at < text.length; at += 1) {
					streamed.applyEvent({ type: "text_delta", delta: text.slice(at, at + 1) } as never);
					deepStrictEqual(streamed.render(width), frame(text.slice(0, at + 1), width), `at ${at + 1}`);
				}
				const done = panel();
				const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
				for (const view of [streamed, done]) view.applyEvent({ type: "message_end", message } as never);
				deepStrictEqual(streamed.render(width), done.render(width), "finished");
			}
		});
	}

	test("every frame of seeded fences of marker, math and wrapped lines matches the text drawn whole", () => {
		// A fixed seed keeps the cases the same on every run; each draws an opening line and up to ten lines from the pool.
		// The generator's low bits cycle with a short period, so a pick scales its high bits to the list.
		let seed = 991;
		const pick = <T>(items: readonly T[]): T => {
			seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
			return items[Math.floor((seed / 0x80000000) * items.length)] as T;
		};
		const widths = [23, 31, 47, 64, 80];
		const steps = [1, 2, 3, 4];
		const openers = ["```ts", "````md", "~~~", "~~~~js", "```", "```js title", "```python", "$$", "\\["];
		const pool = ["`", "``", "~", "~~", "~~~", "```", "````", "```~", "~~~`"];
		pool.push("\t```", "  ```", "    ```", "```py", "```x");
		pool.push("~~~~", "$x$ here", "a $b$ c", "$$", "const t = `", "`;", "x\r", "", "", "word ".repeat(9), "/* c", "*/ d");
		pool.push("\tindented", "- item", "# head");
		for (let n = 0; n < 160; n += 1) {
			const lines = [pick(openers)];
			for (let count = pick([2, 4, 6, 8, 10]); count > 0; count -= 1) lines.push(pick(pool));
			const text = `Intro.\n\n${lines.join("\n")}${pick(["", "\n"])}${pick(["", "", "After $q$ text.\n"])}`;
			// Every export, width and step combination runs four times, each on a different text.
			const bareCodeFences = n % 2 === 1;
			const width = widths[Math.floor(n / 2) % widths.length] as number;
			const step = steps[Math.floor(n / 10) % steps.length] as number;
			const streamed = panel(bareCodeFences);
			for (let at = 0; at < text.length; at += step) {
				streamed.applyEvent({ type: "text_delta", delta: text.slice(at, at + step) } as never);
				const end = Math.min(at + step, text.length);
				const label = `${JSON.stringify(text)} at ${end}, width ${width}`;
				deepStrictEqual(streamed.render(width), frame(text.slice(0, end), width, bareCodeFences), label);
			}
			const done = panel(bareCodeFences);
			const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
			for (const view of [streamed, done]) view.applyEvent({ type: "message_end", message } as never);
			deepStrictEqual(streamed.render(width), done.render(width), `${JSON.stringify(text)} finished`);
		}
	});

	test("a delta to a long open fence lexes only the line still open", () => {
		const streamed = panel();
		streamed.applyEvent({ type: "text_delta", delta: "Intro.\n\n```ts\n" } as never);
		streamed.render(80);
		for (let line = 0; line < 400; line += 1) {
			streamed.applyEvent({ type: "text_delta", delta: `const value${line} = compute(${line});\n` } as never);
			streamed.render(80);
		}
		const lex = Lexer.prototype.lex;
		let lexed = 0;
		Lexer.prototype.lex = function (this: Lexer, source: string) {
			lexed += source.length;
			return lex.call(this, source);
		};
		try {
			streamed.applyEvent({ type: "text_delta", delta: "const last = 1;" } as never);
			streamed.render(80);
			streamed.applyEvent({ type: "text_delta", delta: "\n" } as never);
			streamed.render(80);
		} finally {
			Lexer.prototype.lex = lex;
		}
		// The fence holds about 12,000 characters; two deltas relex a line or two each, not the fence.
		ok(lexed < 200, `lexed ${lexed} characters`);
	});

	test("a style change redraws the settled lines of an open fence", () => {
		const text = `Intro.\n\n${FENCE}\n`;
		const streamed = panel();
		for (let at = 0; at < text.length; at += 5) {
			streamed.applyEvent({ type: "text_delta", delta: text.slice(at, at + 5) } as never);
			streamed.render(80);
		}
		const before = streamed.render(80);
		setPaletteSkin({ orangeFocal: { dark: "#ff0000", light: "#ff0000" } });
		const after = streamed.render(80);
		notDeepStrictEqual(after, before);
		deepStrictEqual(after, frame(text, 80));
	});
});

describe("terminal-keys", () => {
	const ALL = "abcdefghijklmnopqrstuvwxyz".split("");
	const ALT: ReadonlyArray<TerminalLeaderKey> = ["ctrl+\\", "ctrl+g"];
	const MAC = { option: true, menu: ALL } as const;
	const H = {
		vsc: "VS Code: Ctrl+\\ opens the menu",
		vscMac: 'VS Code: "terminal.integrated.macOptionIsMeta": true',
		jb: "JetBrains: Settings › Tools › Terminal › Override IDE shortcuts",
		jbMac: "JetBrains: Settings › Tools › Terminal › Use Option as Meta key",
		zedMac: 'Zed: "terminal": { "option_as_meta": true }',
		term: "Terminal.app: Settings › Profiles › Keyboard › Use Option as Meta key",
		iterm: "iTerm2: Settings › Profiles › Keys › General › Left Option key: Esc+",
		ghostty: "Ghostty: macos-option-as-alt = true",
		kitty: "kitty: macos_option_as_alt yes in kitty.conf",
		alacritty: 'Alacritty: [window] option_as_alt = "Both"',
		gnome: "GNOME Terminal: Preferences › General: turn off Enable mnemonics and the menu accelerator key",
		konsole: "Konsole: hide the menu bar (Ctrl+Shift+M)",
		warp: "Warp: Settings › Features › Keys › Left Option key is Meta",
		zellij: "zellij: Ctrl+\\ opens the menu, or choose zellij's Unlock-First preset",
	} as const;

	interface HostExpect {
		readonly layers: ReadonlyArray<TerminalKeyLayerId>;
		readonly name: string;
		readonly option?: boolean;
		readonly leader?: ReadonlyArray<TerminalLeaderKey>;
		readonly menu?: ReadonlyArray<string>;
		readonly csiU?: boolean;
		readonly hint?: string | null;
	}

	const HOST_CASES: ReadonlyArray<
		readonly [label: string, env: Readonly<Record<string, string>>, platform: NodeJS.Platform, expect: HostExpect]
	> = [
		[
			"VS Code Linux",
			{ TERM_PROGRAM: "vscode" },
			"linux",
			{ layers: ["vscode"], name: "VS Code", leader: ALT, hint: H.vsc },
		],
		[
			"VS Code macOS",
			{ TERM_PROGRAM: "vscode" },
			"darwin",
			{ layers: ["vscode"], name: "VS Code", ...MAC, leader: ALT, hint: H.vscMac },
		],
		[
			"JetBrains Linux",
			{ TERMINAL_EMULATOR: "JetBrains-JediTerm" },
			"linux",
			{ layers: ["jetbrains"], name: "JetBrains", menu: ["e", "g", "u", "w"], hint: H.jb },
		],
		[
			"JetBrains macOS",
			{ TERMINAL_EMULATOR: "JetBrains-JediTerm" },
			"darwin",
			{ layers: ["jetbrains"], name: "JetBrains", ...MAC, hint: H.jbMac },
		],
		["Zed Linux", { ZED_TERM: "true" }, "linux", { layers: ["zed"], name: "Zed", csiU: true }],
		["Zed macOS", { ZED_TERM: "true" }, "darwin", { layers: ["zed"], name: "Zed", ...MAC, csiU: true, hint: H.zedMac }],
		["Windows Terminal", { WT_SESSION: "abc" }, "win32", { layers: ["windows-terminal"], name: "Windows Terminal" }],
		["conhost", {}, "win32", { layers: ["conhost"], name: "conhost / PowerShell" }],
		[
			"Terminal.app",
			{ TERM_PROGRAM: "Apple_Terminal" },
			"linux",
			{ layers: ["apple-terminal"], name: "Terminal.app", ...MAC, hint: H.term },
		],
		[
			"iTerm2",
			{ TERM_PROGRAM: "iTerm.app" },
			"linux",
			{ layers: ["iterm2"], name: "iTerm2", ...MAC, csiU: true, hint: H.iterm },
		],
		[
			"iTerm2 SSH",
			{ LC_TERMINAL: "iTerm2" },
			"linux",
			{ layers: ["iterm2"], name: "iTerm2", ...MAC, csiU: true, hint: H.iterm },
		],
		["Ghostty Linux", { TERM_PROGRAM: "ghostty" }, "linux", { layers: ["ghostty"], name: "Ghostty", csiU: true }],
		["Ghostty SSH", { TERM: "xterm-ghostty" }, "linux", { layers: ["ghostty"], name: "Ghostty", csiU: true }],
		[
			"Ghostty macOS",
			{ TERM_PROGRAM: "ghostty" },
			"darwin",
			{ layers: ["ghostty"], name: "Ghostty", ...MAC, csiU: true, hint: H.ghostty },
		],
		["kitty Linux", { KITTY_WINDOW_ID: "1" }, "linux", { layers: ["kitty"], name: "kitty", csiU: true }],
		[
			"kitty macOS",
			{ TERM: "xterm-kitty" },
			"darwin",
			{ layers: ["kitty"], name: "kitty", ...MAC, csiU: true, hint: H.kitty },
		],
		["WezTerm macOS", { TERM_PROGRAM: "WezTerm" }, "darwin", { layers: ["wezterm"], name: "WezTerm", csiU: true }],
		[
			"Explicit wins",
			{ TERM_PROGRAM: "WezTerm", VSCODE_IPC_HOOK_CLI: "/s" },
			"linux",
			{ layers: ["wezterm"], name: "WezTerm", csiU: true },
		],
		[
			"Alacritty macOS",
			{ ALACRITTY_WINDOW_ID: "42" },
			"darwin",
			{ layers: ["alacritty"], name: "Alacritty", ...MAC, csiU: true, hint: H.alacritty },
		],
		[
			"GNOME Terminal",
			{ GNOME_TERMINAL_SCREEN: "/s/1", VTE_VERSION: "7600" },
			"linux",
			{ layers: ["gnome-terminal"], name: "GNOME Terminal", hint: H.gnome },
		],
		["Generic VTE", { VTE_VERSION: "7600" }, "linux", { layers: ["vte"], name: "VTE" }],
		[
			"Konsole",
			{ KONSOLE_VERSION: "240800" },
			"linux",
			{ layers: ["konsole"], name: "Konsole", menu: ["e", "s"], hint: H.konsole },
		],
		[
			"Warp macOS",
			{ TERM_PROGRAM: "WarpTerminal" },
			"darwin",
			{ layers: ["warp"], name: "Warp", ...MAC, csiU: true, hint: H.warp },
		],
		["tmux", { TMUX: "/tmp/t,1,0" }, "linux", { layers: ["tmux"], name: "tmux" }],
		["screen", { STY: "1234.pts" }, "linux", { layers: ["screen"], name: "screen" }],
		["zellij", { ZELLIJ: "0" }, "linux", { layers: ["zellij"], name: "zellij", leader: ALT, hint: H.zellij }],
		[
			"WT › terminal panes",
			{ WT_SESSION: "abc", HERDR_ENV: "1" },
			"win32",
			{ layers: ["windows-terminal", "panes"], name: "Windows Terminal › terminal panes" },
		],
		[
			"VS Code › tmux",
			{ TERM_PROGRAM: "tmux", VSCODE_INJECTION: "1", TMUX: "/tmp/t,1,0" },
			"linux",
			{ layers: ["vscode", "tmux"], name: "VS Code › tmux", leader: ALT, hint: H.vsc },
		],
		[
			"VS Code › terminal panes",
			{ TERM_PROGRAM: "herdr", VSCODE_IPC_HOOK_CLI: "/tmp/ipc", HERDR_ENV: "1" },
			"darwin",
			{ layers: ["vscode", "panes"], name: "VS Code › terminal panes", ...MAC, leader: ALT, hint: H.vscMac },
		],
		[
			"Terminal.app › tmux",
			{ TERM_PROGRAM: "tmux", __CFBundleIdentifier: "com.apple.Terminal", TMUX: "/tmp/t,1,0" },
			"linux",
			{ layers: ["apple-terminal", "tmux"], name: "Terminal.app › tmux", ...MAC, hint: H.term },
		],
		[
			"iTerm2 › tmux",
			{ TERM_PROGRAM: "tmux", __CFBundleIdentifier: "com.googlecode.iterm2", TMUX: "/tmp/t,1,0" },
			"linux",
			{ layers: ["iterm2", "tmux"], name: "iTerm2 › tmux", ...MAC, hint: H.iterm },
		],
		[
			"kitty › tmux macOS",
			{ KITTY_WINDOW_ID: "7", TMUX: "/tmp/t,1,0" },
			"darwin",
			{ layers: ["kitty", "tmux"], name: "kitty › tmux", ...MAC, hint: H.kitty },
		],
		[
			"Konsole › zellij",
			{ KONSOLE_VERSION: "240800", ZELLIJ: "0" },
			"linux",
			{
				layers: ["konsole", "zellij"],
				name: "Konsole › zellij",
				leader: ALT,
				menu: ["e", "s"],
				hint: `${H.konsole}; ${H.zellij}`,
			},
		],
		["unknown", {}, "linux", { layers: [], name: "terminal" }],
	];

	test("detectTerminalKeyHost classifies terminals, multiplexers and macOS signals", () => {
		for (const [label, env, platform, want] of HOST_CASES) {
			const host = detectTerminalKeyHost(env, platform);
			deepStrictEqual(
				host.layers.map((layer) => layer.id),
				want.layers,
				`${label}: layers`,
			);
			strictEqual(host.name, want.name, `${label}: name`);
			strictEqual(host.optionTypesText, want.option ?? false, `${label}: optionTypesText`);
			deepStrictEqual(host.leaderKeys, want.leader ?? ["ctrl+g"], `${label}: leaderKeys`);
			deepStrictEqual([...host.menuLetters].sort(), want.menu ?? [], `${label}: menuLetters`);
			strictEqual(host.supportsCsiU, want.csiU ?? false, `${label}: supportsCsiU`);
			strictEqual(host.hint, want.hint ?? null, `${label}: hint`);
		}
	});

	const GREEK_ALIAS_CASES: ReadonlyArray<readonly [input: string, expected: string | null]> = [
		// Legacy ESC + Greek
		["\x1bμ", "\x1bm"],
		["\x1bΜ", "\x1bm"],
		["\x1bς", "\x1bw"],
		["\x1b;", "\x1bq"],
		["\x1bχ", "\x1bx"],
		// modifyOtherKeys CSI 27;<mod>;<cp>~
		["\x1b[27;3;956~", "\x1b[27;3;109~"],
		["\x1b[27;5;967~", "\x1b[27;5;120~"],
		["\x1b[27;3;59~", "\x1b[27;3;113~"],
		["\x1b[27;2;956~", null],
		["\x1b[27;2;59~", null],
		["\x1b[27;1;59~", null],
		["\x1b[27;3;109~", null],
		// Kitty CSI <cp>;<mod>u without base-layout key
		["\x1b[956;3u", "\x1b[109;3u"],
		["\x1b[956;4u", "\x1b[109;4u"],
		["\x1b[967;5u", "\x1b[120;5u"],
		["\x1b[967;6u", "\x1b[120;6u"],
		["\x1b[967;5:1u", "\x1b[120;5:1u"],
		["\x1b[956:924;3u", "\x1b[109;3u"],
		["\x1b[59;3u", "\x1b[113;3u"],
		["\x1b[956;2u", null],
		["\x1b[59:58;2u", null],
		["\x1b[956::109;3u", null],
		["\x1b[956:924:109;3u", null],
		["\x1b[956;1u", null],
		["\x1b[59;1u", null],
		// ASCII, bare Greek and Option chars pass through untouched
		["\u00b5", null],
		["\u221a", null],
		["m", null],
		[";", null],
		["\x07", null],
		["\x1bm", null],
		["μ", null],
	];

	test("rewriteTerminalKeyInput rewrites Greek sequences and passes ASCII/bare input through", () => {
		for (const [input, expected] of GREEK_ALIAS_CASES) {
			strictEqual(rewriteTerminalKeyInput(input), expected, JSON.stringify(input));
		}
	});

	test("mapGreekKeyLetter maps Greek layout letters and semicolon for leader lookup", () => {
		for (const [input, expected] of [
			[";", "q"],
			["ς", "w"],
			["ε", "e"],
			["μ", "m"],
			["Μ", "m"],
			["χ", "x"],
			["ω", "v"],
			["m", null],
			["ab", null],
		] as const) {
			strictEqual(mapGreekKeyLetter(input), expected, JSON.stringify(input));
		}
	});
});

describe("terminal-host-refresh", () => {
	function makeTty(onWrite: (text: string, stdin: PassThrough) => void, options: { initialRaw?: boolean } = {}) {
		const stdin = new PassThrough() as PassThrough & {
			isTTY: boolean;
			isRaw: boolean;
			setRawMode: (flag: boolean) => void;
		};
		stdin.isTTY = true;
		stdin.isRaw = options.initialRaw ?? false;
		const writes: string[] = [];
		const rawModeCalls: boolean[] = [];
		stdin.setRawMode = (flag: boolean) => {
			rawModeCalls.push(flag);
			stdin.isRaw = flag;
		};
		const stdout = {
			isTTY: true,
			write(chunk: string | Buffer) {
				const text = typeof chunk === "string" ? chunk : chunk.toString("latin1");
				writes.push(text);
				queueMicrotask(() => onWrite(text, stdin));
				return true;
			},
		} as unknown as NodeJS.WriteStream;
		return { stdin: stdin as unknown as NodeJS.ReadStream, rawStdin: stdin, stdout, writes, rawModeCalls };
	}

	test("forced-theme probe leaves reportedSixel untouched outside VS Code while preserving PanTerm refresh discovery", async (t) => {
		t.after(() => {
			reportTerminalVersion("");
			reportRefreshRate(0);
		});
		reportTerminalVersion("");
		reportRefreshRate(0);
		strictEqual(terminalSupportsSixel(), null);

		// 1. Non-VS Code, non-PanTerm terminal with forced PANCODE_THEME: DA1 Sixel parameter 4 must NOT set reportedSixel.
		const otherTty = makeTty((text, stdin) => {
			if (text === "\u001b[>0q\u001b[c") {
				stdin.write("\u001bP>|xterm 390\u001b\\\u001b[?62;4c");
			}
		});
		await probeTerminalBackground({
			stdin: otherTty.stdin,
			stdout: otherTty.stdout,
			env: { PANCODE_THEME: "dark" },
			timeoutMs: 60_000,
		});
		deepStrictEqual(otherTty.writes, ["\u001b[>0q\u001b[c"]);
		strictEqual(terminalSupportsSixel(), null);
		strictEqual(terminalHost({}).panterm, null);

		// 2. PanTerm with forced PANCODE_THEME: discovers PanTerm + refresh rate, still does not mutate reportedSixel.
		const pantermTty = makeTty((text, stdin) => {
			if (text === "\u001b[>0q\u001b[c") {
				stdin.write("\u001bP>|PanTerm 0.5.32-1\u001b\\\u001b[?62;4c");
			} else if (text === "\u001b[?7701h\u001b[c") {
				stdin.write("\u001b[?7701;120000n\u001b[?62;4c");
			}
		});
		await probeTerminalBackground({
			stdin: pantermTty.stdin,
			stdout: pantermTty.stdout,
			env: { PANCODE_THEME: "dark" },
			timeoutMs: 60_000,
		});
		strictEqual(terminalSupportsSixel(), null);
		strictEqual(terminalHost({}).panterm, "XTVERSION PanTerm 0.5.32-1");
		strictEqual(terminalRefreshMilliHertz({}), 120_000);

		// 3. VS Code with forced PANCODE_THEME: keeps recording reportedSixel from DA1.
		reportTerminalVersion("");
		reportRefreshRate(0);
		const vscodeTty = makeTty((text, stdin) => {
			if (text === "\u001b[>0q\u001b[c") {
				stdin.write("\u001b[?62;4c");
			}
		});
		await probeTerminalBackground({
			stdin: vscodeTty.stdin,
			stdout: vscodeTty.stdout,
			env: { PANCODE_THEME: "dark", TERM_PROGRAM: "vscode" },
			timeoutMs: 60_000,
		});
		strictEqual(terminalSupportsSixel(), true);

		// 4. Subsequent non-VS Code forced-theme probe does not overwrite reportedSixel either.
		const otherNoSixel = makeTty((text, stdin) => {
			if (text === "\u001b[>0q\u001b[c") {
				stdin.write("\u001b[?62c");
			}
		});
		await probeTerminalBackground({
			stdin: otherNoSixel.stdin,
			stdout: otherNoSixel.stdout,
			env: { PANCODE_THEME: "dark" },
			timeoutMs: 60_000,
		});
		strictEqual(terminalSupportsSixel(), true);

		// 5. Unforced theme still records reportedSixel normally.
		const unforcedTty = makeTty((text, stdin) => {
			if (text === "\u001b]11;?\u0007\u001b[>0q\u001b[c") {
				stdin.write("\u001b[?62c");
			}
		});
		await probeTerminalBackground({
			stdin: unforcedTty.stdin,
			stdout: unforcedTty.stdout,
			env: {},
			timeoutMs: 60_000,
		});
		strictEqual(terminalSupportsSixel(), false);
	});

	test("refresh probe finishes on DA1 without waiting for timeout when terminal never answers CSI ? 7701", async (t) => {
		t.after(() => {
			reportTerminalVersion("");
			reportRefreshRate(0);
		});
		reportTerminalVersion("");
		reportRefreshRate(0);

		// Terminal answers DA1 only (e.g. older PanTerm build or SSH hop ignoring private mode 7701).
		// A 60 s timeout proves the probe resolves on DA1 rather than waiting for the timeout,
		// strips the DA1 bytes from stdin, preserves typed keystrokes, and restores raw mode + ?7701l.
		const tty = makeTty((text, stdin) => {
			if (text === "\u001b[?7701h\u001b[c") {
				stdin.write("a\u001b[?62;4cb");
			}
		});
		await probeTerminalHost({
			stdin: tty.stdin,
			stdout: tty.stdout,
			env: { TERM_PROGRAM: "PanTerm" },
			timeoutMs: 60_000,
		});
		deepStrictEqual(tty.writes, ["\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
		strictEqual(tty.rawStdin.isRaw, false);
		strictEqual(terminalRefreshMilliHertz({ TERM_PROGRAM: "PanTerm" }), null);
		strictEqual((tty.rawStdin.read() as Buffer | null)?.toString("latin1"), "ab");
		deepStrictEqual(
			hostInterfaceValues(() => false, { TERM_PROGRAM: "PanTerm" }),
			{ "interface.mode": "fullscreen" },
		);
	});

	test("refresh probe collects split CSI ? 7701 + DA1 replies, and strips both", async (t) => {
		t.after(() => {
			reportTerminalVersion("");
			reportRefreshRate(0);
		});
		reportTerminalVersion("");
		reportRefreshRate(0);

		// Split 7701 and DA1 across chunks with interleaved user input, under forced PANCODE_THEME.
		const tty = makeTty((text, stdin) => {
			if (text === "\u001b[>0q\u001b[c") {
				stdin.write("\u001bP>|PanTerm 0.5.32-1\u001b\\\u001b[?62;4c");
			} else if (text === "\u001b[?7701h\u001b[c") {
				stdin.write("x\u001b[?7701;144000n");
				queueMicrotask(() => stdin.write("y\u001b[?62;4cz"));
			}
		});
		await probeTerminalBackground({
			stdin: tty.stdin,
			stdout: tty.stdout,
			env: { PANCODE_THEME: "dark" },
			timeoutMs: 60_000,
		});
		deepStrictEqual(tty.writes, ["\u001b[>0q\u001b[c", "\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
		strictEqual(tty.rawStdin.isRaw, false);
		strictEqual(terminalRefreshMilliHertz({}), 144_000);
		strictEqual((tty.rawStdin.read() as Buffer | null)?.toString("latin1"), "xyz");
		deepStrictEqual(
			hostInterfaceValues(() => false, {}),
			{ "interface.mode": "fullscreen", "interface.frameRate": 144 },
		);

		// 0 mHz report (platform does not say) clears refresh rate and strips both 7701 and DA1.
		const ttyZero = makeTty((text, stdin) => {
			if (text === "\u001b[?7701h\u001b[c") {
				stdin.write("\u001b[?7701;0n\u001b[?62;4c");
			}
		});
		await probeTerminalHost({
			stdin: ttyZero.stdin,
			stdout: ttyZero.stdout,
			env: { TERM_PROGRAM: "PanTerm" },
			timeoutMs: 60_000,
		});
		strictEqual(terminalRefreshMilliHertz({ TERM_PROGRAM: "PanTerm" }), null);
		strictEqual(ttyZero.rawStdin.read(), null);
	});

	test("probes reassemble escape sequences split across chunks inside XTVERSION, CSI ? 7701 and DA1", async (t) => {
		t.after(() => {
			reportTerminalVersion("");
			reportRefreshRate(0);
		});
		reportTerminalVersion("");
		reportRefreshRate(0);

		// Split inside XTVERSION, inside CSI ? 7701, and inside DA1 across separate data events.
		const tty = makeTty((text, stdin) => {
			if (text === "\u001b[>0q\u001b[c") {
				stdin.write("\u001bP>|PanTerm 0.5.");
				queueMicrotask(() => {
					stdin.write("32-1\u001b\\\u001b[?6");
					queueMicrotask(() => stdin.write("2;4c"));
				});
			} else if (text === "\u001b[?7701h\u001b[c") {
				stdin.write("k\u001b[?7701;12");
				queueMicrotask(() => {
					stdin.write("0000n\u001b[?62;");
					queueMicrotask(() => stdin.write("4cm"));
				});
			}
		});
		await probeTerminalBackground({
			stdin: tty.stdin,
			stdout: tty.stdout,
			env: { PANCODE_THEME: "dark" },
			timeoutMs: 60_000,
		});
		deepStrictEqual(tty.writes, ["\u001b[>0q\u001b[c", "\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
		strictEqual(terminalHost({}).panterm, "XTVERSION PanTerm 0.5.32-1");
		strictEqual(terminalRefreshMilliHertz({}), 120_000);
		strictEqual((tty.rawStdin.read() as Buffer | null)?.toString("latin1"), "km");

		// Split DA1-only reply (no 7701) across three chunks in probeTerminalHost.
		reportTerminalVersion("");
		reportRefreshRate(0);
		const ttyDa1Split = makeTty((text, stdin) => {
			if (text === "\u001b[?7701h\u001b[c") {
				stdin.write("p\u001b[?6");
				queueMicrotask(() => {
					stdin.write("2;1;");
					queueMicrotask(() => stdin.write("4cq"));
				});
			}
		});
		await probeTerminalHost({
			stdin: ttyDa1Split.stdin,
			stdout: ttyDa1Split.stdout,
			env: { TERM_PROGRAM: "PanTerm" },
			timeoutMs: 60_000,
		});
		deepStrictEqual(ttyDa1Split.writes, ["\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
		strictEqual(terminalRefreshMilliHertz({ TERM_PROGRAM: "PanTerm" }), null);
		strictEqual((ttyDa1Split.rawStdin.read() as Buffer | null)?.toString("latin1"), "pq");
	});

	test("probe timeout and raw-mode restore preserve wasRaw=true and typed input", async (t) => {
		t.after(() => {
			reportTerminalVersion("");
			reportRefreshRate(0);
		});
		reportTerminalVersion("");
		reportRefreshRate(0);

		// 1. Refresh probe timeout when terminal never answers DA1: sends ?7701l, restores wasRaw=true, keeps typed bytes.
		const refreshTimeoutTty = makeTty(
			(text, stdin) => {
				if (text === "\u001b[?7701h\u001b[c") stdin.write("z");
			},
			{ initialRaw: true },
		);
		await probeTerminalHost({
			stdin: refreshTimeoutTty.stdin,
			stdout: refreshTimeoutTty.stdout,
			env: { TERM_PROGRAM: "PanTerm" },
			timeoutMs: 20,
		});
		deepStrictEqual(refreshTimeoutTty.writes, ["\u001b[?7701h\u001b[c", "\u001b[?7701l"]);
		deepStrictEqual(refreshTimeoutTty.rawModeCalls, [true, true]);
		strictEqual(refreshTimeoutTty.rawStdin.isRaw, true);
		strictEqual(terminalRefreshMilliHertz({ TERM_PROGRAM: "PanTerm" }), null);
		strictEqual((refreshTimeoutTty.rawStdin.read() as Buffer | null)?.toString("latin1"), "z");

		// 2. XTVERSION+DA1 probe timeout in probeTerminalHost: skips refresh probe, restores wasRaw=true, keeps typed bytes.
		const hostTimeoutTty = makeTty(
			(text, stdin) => {
				if (text === "\u001b[>0q\u001b[c") stdin.write("q");
			},
			{ initialRaw: true },
		);
		await probeTerminalHost({
			stdin: hostTimeoutTty.stdin,
			stdout: hostTimeoutTty.stdout,
			env: {},
			timeoutMs: 20,
		});
		deepStrictEqual(hostTimeoutTty.writes, ["\u001b[>0q\u001b[c"]);
		deepStrictEqual(hostTimeoutTty.rawModeCalls, [true, true]);
		strictEqual(hostTimeoutTty.rawStdin.isRaw, true);
		strictEqual((hostTimeoutTty.rawStdin.read() as Buffer | null)?.toString("latin1"), "q");

		// 3. probeTerminalBackground timeout with forced theme and wasRaw=true restores wasRaw=true and returns forced theme.
		const bgTimeoutTty = makeTty(() => {}, { initialRaw: true });
		const bgResult = await probeTerminalBackground({
			stdin: bgTimeoutTty.stdin,
			stdout: bgTimeoutTty.stdout,
			env: { PANCODE_THEME: "dark" },
			timeoutMs: 20,
		});
		strictEqual(bgResult, "dark");
		deepStrictEqual(bgTimeoutTty.writes, ["\u001b[>0q\u001b[c"]);
		deepStrictEqual(bgTimeoutTty.rawModeCalls, [true, true]);
		strictEqual(bgTimeoutTty.rawStdin.isRaw, true);

		// 4. Normal completion across both XTVERSION+DA1 and refresh probes preserves wasRaw=true.
		const bgRawTty = makeTty(
			(text, stdin) => {
				if (text === "\u001b[>0q\u001b[c") {
					stdin.write("\u001bP>|PanTerm 0.5.32-1\u001b\\\u001b[?62;4c");
				} else if (text === "\u001b[?7701h\u001b[c") {
					stdin.write("\u001b[?7701;90000n\u001b[?62;4c");
				}
			},
			{ initialRaw: true },
		);
		await probeTerminalBackground({
			stdin: bgRawTty.stdin,
			stdout: bgRawTty.stdout,
			env: { PANCODE_THEME: "dark" },
			timeoutMs: 60_000,
		});
		deepStrictEqual(bgRawTty.rawModeCalls, [true, true, true, true]);
		strictEqual(bgRawTty.rawStdin.isRaw, true);
		strictEqual(terminalRefreshMilliHertz({}), 90_000);

		// 5. Throwing stdout.write on ?7701l cleanup or initial ?7701h write must still pause stdin, restore raw mode, and detach listeners.
		const throwOnCleanup = makeTty((text, stdin) => {
			if (text === "\u001b[?7701h\u001b[c") stdin.write("\u001b[?7701;120000n\u001b[?62;4c");
		});
		const origCleanupWrite = throwOnCleanup.stdout.write.bind(throwOnCleanup.stdout);
		throwOnCleanup.stdout.write = ((chunk: string | Buffer) => {
			const text = typeof chunk === "string" ? chunk : chunk.toString("latin1");
			if (text === "\u001b[?7701l") throw new Error("EPIPE on cleanup");
			return origCleanupWrite(chunk);
		}) as NodeJS.WriteStream["write"];
		await rejects(
			probeTerminalHost({
				stdin: throwOnCleanup.stdin,
				stdout: throwOnCleanup.stdout,
				env: { TERM_PROGRAM: "PanTerm" },
				timeoutMs: 60_000,
			}),
			/EPIPE on cleanup/u,
		);
		strictEqual(throwOnCleanup.rawStdin.isPaused(), true);
		strictEqual(throwOnCleanup.rawStdin.isRaw, false);
		strictEqual(throwOnCleanup.rawStdin.listenerCount("data"), 0);

		const throwOnQuery = makeTty(() => {});
		throwOnQuery.stdout.write = (() => {
			throw new Error("EPIPE on query");
		}) as NodeJS.WriteStream["write"];
		await rejects(
			probeTerminalHost({
				stdin: throwOnQuery.stdin,
				stdout: throwOnQuery.stdout,
				env: { TERM_PROGRAM: "PanTerm" },
				timeoutMs: 60_000,
			}),
			/EPIPE on query/u,
		);
		strictEqual(throwOnQuery.rawStdin.isPaused(), true);
		strictEqual(throwOnQuery.rawStdin.isRaw, false);
		strictEqual(throwOnQuery.rawStdin.listenerCount("data"), 0);
	});
});

describe("approval-card-arguments", () => {
	/**
	 * A tool with no curated field list (MCP and other dynamic tools) shows a
	 * string argument on the approval card only when its name is an allowlisted
	 * plain identifier and its value is short, one line, of a conservative
	 * charset and untouched by every secret rule. The TUI card, the ACP
	 * permission request and the GUI all read this text, so everything else is
	 * summarized by size, never masked in place.
	 */
	describe("approval card arguments of an uncurated tool", () => {
		const target = (args: Record<string, unknown>) =>
			describeCallTarget("mcp_slurm__slurm_submit", args, undefined, 1000);

		it("shows the slurm_submit script path and plain choices in full", () => {
			strictEqual(
				target({
					script: "/home/researcher/hea/sigma/jobs/arc-melt-aging-0423.sbatch",
					partition: "gpu",
					job_name: "sigma-age",
					module: "hdf5@1.14.3+mpi",
					url: "https://h.example/x",
					cores: 8,
				}),
				"script=/home/researcher/hea/sigma/jobs/arc-melt-aging-0423.sbatch · partition=gpu · job_name=sigma-age · " +
					"module=hdf5@1.14.3+mpi · url=https://h.example/x · cores=8",
			);
			strictEqual(target({ script: `/${"a".repeat(95)}` }), `script=/${"a".repeat(95)}`);
			strictEqual(target({ script: `/${"a".repeat(96)}` }), "script=<string 97 bytes>");
			strictEqual(describeCallTarget("write", { path: "a.txt", content: "hi" }), "a.txt · content=<string 2 bytes>");
		});

		it("summarizes every reviewed disclosure", () => {
			const cases: Array<[Record<string, unknown>, string]> = [
				[{ option: "gh\u001b[0mp_ABCDEFGHIJKLMNOPQRST1234" }, "option=<string 32 bytes>"],
				[{ env: "SESSION_COOKIE=opaque-session-12345" }, "env=<string 35 bytes>"],
				[{ env: 'PASSWORD="top secret12345"' }, "env=<string 26 bytes>"],
				[{ cmd: 'PASSWORD="top secret12345" run' }, "cmd=<string 30 bytes>"],
				[{ cmd: "API_KEY=\"\"'opaque-session-12345' run" }, "cmd=<string 36 bytes>"],
				[{ cmd: 'PASSWORD="top \\"quoted secret12345" run' }, "cmd=<string 39 bytes>"],
				[{ option: "authorization=Basic dXNlcjpwYXNzd29yZA==" }, "option=<string 40 bytes>"],
				[{ option: "Authorization=Bearer abcdefgh12345" }, "option=<string 34 bytes>"],
				[{ "pass\u001b[0mword": "opaque-session-12345" }, "password=<string 20 bytes>"],
				[{ "en\u001b[0mv": "opaque-session-12345" }, "env=<string 20 bytes>"],
				[{ "head\u001b[0mers": "opaque-session-12345" }, "headers=<string 20 bytes>"],
			];
			deepStrictEqual(
				cases.map(([args]) => target(args)),
				cases.map(([, expected]) => expected),
			);
		});

		it("summarizes an allowlisted name whose value is not plainly safe", () => {
			const values = [
				"Bearer abcdefgh12345",
				"Basic dXNlcjpwYXNzd29yZA",
				"ghp_ABCDEFGHIJKLMNOPQRST1234",
				"sk-live-9f8e7d6c5b4a39281706f5e4d3c2b1a0",
				"https://u:p@h.example/x",
				"https://ghp_ABCDEFGH12345678@github.com/x",
				"https://h.example/x?token=1",
				"admin:hunter2@db.example.com",
				"token abcdefgh12345",
				"KEY=opaque",
				"/jobs/$HOME/x",
				"/jobs/a\u001b[0mb",
				"one\ntwo",
			];
			for (const value of values) {
				strictEqual(target({ target: value }), `target=<string ${value.length} bytes>`, JSON.stringify(value));
			}
			strictEqual(target({ "pa\u001b[0mth": "/home/x" }), "path=<string 7 bytes>");
			strictEqual(
				target({ notes: "short", api_token: "plain-value" }),
				"notes=<string 5 bytes> · api_token=<string 11 bytes>",
			);
		});

		it("summarizes webhooks, GitLab tokens, AWS secret keys and opaque path segments, and the journal hides the shapes", () => {
			// Each shape is joined at runtime so secret scanners do not read these documentation examples as leaks.
			const secrets: Array<[string, string]> = [
				[
					`https://hooks.slack.com/services/${["T0AAAAAAA", "B0BBBBBBB", "abcdefghijklmnopqrstuvwx"].join("/")}`,
					"abcdefghijklmnopqrstuvwx",
				],
				[
					`https://api.telegram.org/bot${["123456789", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"].join(":")}/sendMessage`,
					"AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
				],
				[
					`https://discord.com/api/webhooks/${["123456789012345678", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ"].join("/")}`,
					"abcdefghijklmnopqrstuvwxyzABCDEFGHIJ",
				],
				[["glpat", "abcdefghijklmnopqrst"].join("-"), "abcdefghijklmnopqrst"],
				[["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/"), "bPxRfiCYEXAMPLEKEY"],
			];
			for (const [value, secret] of secrets) {
				strictEqual(target({ target: value }), `target=<string ${value.length} bytes>`, value);
				// The run journal keeps the card text through evidence redaction, which knows these shapes.
				ok(!redactSecretsText(`sent ${value} ok`, createRedactionTally()).includes(secret), value);
				// Command output masks every shape but the AWS secret key, which needs the randomness check.
				if (!value.startsWith("wJalr")) ok(!redactCommandOutputSecrets(`sent ${value} ok`).includes(secret), value);
			}
			// A webhook of a service no rule knows still hides its opaque path segment.
			const opaque = "https://example.com/hook/Wm8kQ2xR9vT4pL7nZ3yH6cJd";
			strictEqual(target({ url: opaque }), `url=<string ${opaque.length} bytes>`);
			for (const value of [
				"/data/Project2/RawImages/Batch7/Sample12",
				"/models/Qwen2.5-Coder-32B-Instruct-GGUF",
				"/scratch/x86_64-pc-linux-gnu-gcc-13/experiment-results-2024-05-01",
				"CamelCaseFileNameWithNumbers123",
			]) {
				strictEqual(target({ path: value }), `path=${value}`);
				strictEqual(redactSecretsText(value, createRedactionTally()), value);
			}
		});

		it("shows an assignment's value only when no credential takes it, and counts one quoted assignment once (SF-6)", () => {
			const value = "Zx81kQ9vLm2PqR7sT4uV";
			for (const [text, shown] of [
				[`openai_key=${value}`, false],
				[`openai_key=sk-proj-${value}aa`, false],
				[`stripe_key=${value}`, false],
				[`signing_key=${value}`, false],
				["CREDENTIALS=hunter2hunter2xyz", false],
				[`GH_AUTH=${value}`, false],
				[`SECRETS=${value}`, false],
				["password=123456", false],
				["DB_PASS=12345678", false],
				["PGPASSWORD=20240101", false],
				["secret=987654", false],
				["token=12345", false],
				["API_KEY=1234567890123456", false],
				["password=letmein", false],
				["password=hunter", false],
				["key=value", true],
				["key=None", true],
				["key=True", true],
				["key=False", true],
				['key=""', true],
				["key=''", true],
				["API_KEY=None", false],
				["key=\"\"'opaque-session-12345'", false],
				["key=\"\"'True.'", false],
				["key=True=FALSE", false],
				["key=True:,,::,:,,,::,,::", false],
				["sort_key=name", true],
				["max_tokens=128", true],
				// `auth` stops short of author and authority, which name no credential.
				["author=Austen", true],
				["/books?author=Austen&year=1847", true],
				["GIT_AUTHOR_NAME=Jane", true],
				[`auth=${value}`, false],
				[`AUTHORIZATION=${value}`, false],
				// FX-34: a pass/pwd name shares the evidence key words and shows only a short number; bare PWD and OLDPWD are not such names.
				["MYSQL_PWD=hunter2hunter2", false],
				["DBPASS=hunter2hunter2", false],
				["DB_PASS=hunter2", false],
				["db-pass=example-fixture-42", false],
				["DB_PASS=/tmp/token=hunter2", false],
				["MYSQL_PWD=/randomPW42", false],
				["OLDPWD=/home/b", true],
				["PWD=/home/a", true],
				["pass=0", true],
				["n_pass=3", true],
				["compass=northwest", true],
				["tests_passed=12", true],
			] as const) {
				const name = text.slice(0, text.indexOf("=") + 1);
				strictEqual(redactSecretString(text), shown ? text : `${name}[redacted]`, text);
			}
			const tally = createRedactionTally();
			redactSecretsText('TOKEN="abcdefghijkl"', tally);
			strictEqual(tally.count, 1);
		});

		it("masks an adjacent quoted assignment whole in the display redactor", () => {
			ok(!redactSecretString("API_KEY=\"\"'opaque-session-12345' run").includes("opaque-session"));
		});

		it("masks JSON-keyed values, Authorization and bearer values and bare git host tokens in the display redactor", () => {
			// Joined at runtime so secret scanners do not read these fixtures as leaks.
			const gitToken = ["ghp", "FAKEfakeFAKEfakeFAKE1234"].join("_");
			const shown = [
				`curl -d '{"token":"opaque-session-12345"}' https://h.example`,
				`{"apiKey": "opaque-session-12345"}`,
				"{'password': 'opaque-session-12345'}",
				"Authorization: Basic opaque-session-12345",
				"Authorization: Bearer opaque-session-12345",
				"bearer opaque-session-12345",
				"Authorization: ApiKey opaque-session-12345",
				`export GH=${gitToken}`,
			].map(redactSecretString);
			for (const line of shown) ok(!line.includes("opaque-session") && !line.includes(gitToken), line);
			strictEqual(redactSecretString('{"author":"Jane Doe","max_tokens":42}'), '{"author":"Jane Doe","max_tokens":42}');
			strictEqual(redactSecretString("the bearer of bad news"), "the bearer of bad news");
		});
	});

	describe("approval line of a store put that replaces a blob", () => {
		it("says what the put replaces in plain words, never admission's marker", () => {
			const named = {
				op: "put",
				tag: "fleet",
				blob: "v1",
				path: "out/v1.txt",
				note: "hello",
				[STORE_REPLACES_ARG]: 26894,
			};
			// The worker's escalation event, which the operator feed prints, and the approval card.
			const event = describeCallTarget(ToolNames.Store, named, undefined, Number.POSITIVE_INFINITY);
			const card = describeCallTarget(ToolNames.Store, named);
			for (const line of [event, card]) {
				ok(line.startsWith("replaces fleet:v1 (26894 bytes)"), line);
				doesNotMatch(line, /__storeReplaces|=26894/u);
			}
			strictEqual(
				describeCallTarget(ToolNames.Store, { op: "put", tag: "fleet", path: "out/v3.csv", [STORE_REPLACES_ARG]: 1234 }),
				"replaces fleet:v3.csv (1234 bytes) · op=<string 3 bytes> · tag=<string 5 bytes> · path=out/v3.csv",
			);
			strictEqual(
				describeCallTarget(ToolNames.Store, { op: "put", tag: "fleet", path: "out/v3.csv" }),
				"op=<string 3 bytes> · tag=<string 5 bytes> · path=out/v3.csv",
			);
		});
	});

	describe("approval line of a verify call with arguments", () => {
		it("prints the argv a worker's check passes, masked as a refused command is, never an array summary (R2-F20)", () => {
			const call = { check: "test", args: ["--grep", "rate bucket", `--token=ghp_abcdefghij${"k".repeat(26)}`] };
			const card = describeCallTarget(ToolNames.Verify, call, undefined, Number.POSITIVE_INFINITY);
			ok(card.startsWith("test · args=--grep 'rate bucket' --token="), card);
			doesNotMatch(card, /<array|ghp_abcdefghij/u);
			// A resolved command that already carries the arguments says them once.
			const resolved = { command: "npm run test -- --grep 'rate bucket'" };
			strictEqual(
				describeCallTarget(ToolNames.Verify, { check: "test", args: ["--grep", "rate bucket"] }, resolved),
				"test · runs npm run test -- --grep 'rate bucket'",
			);
		});
	});

	describe("approval line of a single dispatch and a gateway call", () => {
		it("names the task a lone dispatch sends after its facts, masked and clipped", () => {
			const task = "Add a test to test/stats.test.js asserting range([7]) is 0, then run npm test.";
			strictEqual(
				describeCallTarget(ToolNames.Dispatch, { agent: "coder", task, intent: { read_roots: ["."] } }),
				`coder · task=${task} · intent=<object 1 field>`,
			);
			const leaky = describeCallTarget(ToolNames.Dispatch, {
				agent: "coder",
				autonomy: "build",
				task: `push with token ghp_abcdefghij${"k".repeat(26)} then ${"report ".repeat(40)}`,
			});
			ok(leaky.startsWith("coder · autonomy=build · task=push with token "), leaky);
			ok(leaky.length <= 120 && leaky.includes("more characters"), leaky);
			doesNotMatch(leaky, /ghp_abcdefghij/u);
		});

		it("reads a gateway call's arguments through the capability they reach", () => {
			strictEqual(
				describeCallTarget(ToolNames.Gateway, {
					op: "find",
					capability: "find",
					args: { pattern: "src/**/*", path: ".", limit: 100 },
				}),
				"find · capability=find · args=(src/**/* · path=. · limit=100)",
			);
			strictEqual(
				describeCallTarget(ToolNames.Gateway, { op: "call", capability: "bash", args: '{"command":"ls -la"}' }),
				"call · capability=bash · args=(ls -la)",
			);
			strictEqual(
				describeCallTarget(ToolNames.Gateway, { op: "call", capability: "gateway", args: { op: "find" } }),
				"call · capability=gateway · args=<object 1 field>",
			);
		});
	});

	describe("run record of a limitation call", () => {
		it("records the limitation's reason and what it left unverified", () => {
			deepStrictEqual(
				describeCallAction(ToolNames.Limitation, { scope: "npm test could not run in the sandbox", reason: "environment" }),
				{ verb: "recording", object: "environment: npm test could not run in the sandbox" },
			);
		});
	});

	describe("call target and action of a finish call", () => {
		it("renders finish state and bounded summary fields while summarizing unlisted args", () => {
			strictEqual(describeCallTarget(ToolNames.Finish, { state: "done" }), "done");
			strictEqual(
				describeCallTarget(ToolNames.Finish, { state: "done", limitations: [], unverified: [], remaining: [] }),
				"done",
			);
			strictEqual(
				describeCallTarget(ToolNames.Finish, {
					state: "partly_done",
					remaining: ["docs"],
					unverified: ["macOS"],
					limitations: [{ what: "no macOS host", why: "missing_access" }],
				}),
				"partly_done · remaining=docs · unverified=macOS · limitations=no macOS host",
			);
			const longSummary = describeCallTarget(ToolNames.Finish, {
				state: "done",
				summary: `shipped with token ghp_abcdefghij${"k".repeat(26)} ${"detail ".repeat(30)}`,
			});
			ok(longSummary.startsWith("done · summary=shipped with token "), longSummary);
			ok(longSummary.length <= 120 && longSummary.includes("more characters"), longSummary);
			doesNotMatch(longSummary, /ghp_abcdefghij/u);
			strictEqual(
				describeCallTarget(ToolNames.Finish, { state: "done", token: "secret-value" }),
				"done · token=<string 12 bytes>",
			);
			deepStrictEqual(describeCallAction(ToolNames.Finish, { state: "partly_done" }), {
				verb: "declaring",
				object: "partly_done",
			});
		});
	});

	describe("CSI sanitization covers private parameters and intermediate bytes (C379)", () => {
		it("strips SGR mouse, kitty keyboard, modifyOtherKeys, colon SGR, and intermediate-byte CSI sequences", () => {
			const cases: ReadonlyArray<[string, string]> = [
				["before\u001b[<35;59;1Mafter", "beforeafter"],
				["a\u001b[>4;2mb", "ab"],
				["a\u001b[=1ub", "ab"],
				["a\u001b[38:2:255:0:0mred\u001b[0m", "ared"],
				["a\u001b[2 qb", "ab"],
				["a\u001b[15~b", "ab"],
			];
			for (const [input, expected] of cases) {
				strictEqual(sanitizeCallTargetText(input), expected, JSON.stringify(input));
				const multi = sanitizeMultilineDisplayText(input);
				strictEqual(multi.text, expected, JSON.stringify(input));
				strictEqual(multi.neutralized, true, JSON.stringify(input));
			}
		});
	});
});

describe("transcript-operator-grant", () => {
	// BT-003: after Enter on an `Approve system change` card the only surviving row
	// was `$ ran \`git restore .\` · exit 0 …`, identical to a call that never asked.
	const VIEW: ApprovalRequestView = {
		requestId: "apr-1",
		tool: "bash",
		actionClass: "git_destructive",
		axis: { kind: "net", ruleId: "git-restore-discard-all" },
		origin: { kind: "main" },
		reason: "bash blocked: git_destructive",
		target: "git restore .",
	};

	const ARGS = { command: "git restore ." };
	const RESULT = { content: [{ type: "text", text: "" }], details: { exitCode: 0 } };

	function settle(
		panel: ReturnType<typeof createChatPanel>,
		id: string,
		grant: "granted" | "none",
		toolName = "bash",
		args: Record<string, unknown> = ARGS,
	): void {
		panel.applyEvent({ type: "tool_execution_start", toolCallId: id, toolName, args } as ChatLoopEvent);
		if (grant === "granted") {
			panel.applyEvent({ type: "tool_approval_state", toolCallId: id, state: "awaiting-approval", view: VIEW });
			panel.applyEvent({ type: "tool_approval_state", toolCallId: id, state: "resumed" });
		}
		panel.applyEvent({
			type: "tool_execution_end",
			toolCallId: id,
			toolName,
			result: RESULT,
			isError: false,
			durationMs: 94,
		} as ChatLoopEvent);
	}

	for (const style of ["compact", "standard", "detailed"] as const) {
		test(`${style}: a call the operator allowed keeps a ? row naming the grant after it settles`, () => {
			const panel = createChatPanel({ getOutputStyle: () => style, now: () => 1_000 });
			settle(panel, "bash-1", "granted");
			const lines = panel.render(100).map(stripTerminalSequences);
			const row = lines.findIndex((line) => line.includes("git restore ."));
			ok(row >= 0, lines.join("\n"));
			const grant = lines.findIndex((line) => /› allowed by you · safety net: git restore discard all/u.test(line));
			ok(grant > row, `no grant row under the call:\n${lines.join("\n")}`);
			strictEqual(grant, row + 1, "the grant sits directly under the call it answered");
			doesNotMatch(lines.join("\n"), /awaiting approval/u);
		});
	}

	test("a call that never asked has no grant row", () => {
		const panel = createChatPanel({ getOutputStyle: () => "standard", now: () => 1_000 });
		settle(panel, "bash-2", "none");
		const rendered = panel.render(100).map(stripTerminalSequences).join("\n");
		match(rendered, /git restore \./u);
		doesNotMatch(rendered, /allowed by you/u);
	});

	for (const style of ["compact", "standard", "detailed"] as const) {
		test(`${style}: successful YOLO calls keep their targets and show the receipt only in Detailed`, () => {
			const panel = createChatPanel({ getOutputStyle: () => style });
			for (const id of ["write-a", "write-b"]) {
				panel.applyEvent({ type: "tool_execution_start", toolCallId: id, toolName: "write", args: { path: `${id}.txt` } });
				panel.applyEvent({
					type: "tool_execution_end",
					toolCallId: id,
					toolName: "write",
					result: RESULT,
					isError: false,
					autoApproved: "yolo",
				} as ChatLoopEvent);
			}
			const output = panel.render(80).map(stripTerminalSequences).join("\n");
			match(output, /write-a\.txt/);
			match(output, /write-b\.txt/);
			strictEqual((output.match(/YOLO auto-approved · no prompt/g) ?? []).length, style === "detailed" ? 2 : 0);
			doesNotMatch(output, /allowed by you/);
		});
	}

	test("a YOLO receipt survives session replay in inspection without reinterpreting the current mode", async () => {
		const panel = createChatPanel({ getOutputStyle: () => "compact" });
		rehydrateChatPanelFromTurns(panel, [
			{
				kind: "message",
				role: "tool_call",
				turnId: "call",
				parentTurnId: null,
				timestamp: "2026-11-06T00:00:00Z",
				payload: { toolCallId: "bash-1", toolName: "bash", args: ARGS },
			},
			{
				kind: "message",
				role: "tool_result",
				turnId: "result",
				parentTurnId: "call",
				timestamp: "2026-11-06T00:00:01Z",
				payload: { toolCallId: "bash-1", toolName: "bash", result: RESULT, isError: false, autoApproved: "yolo" },
			},
		]);
		const artifact = panel.inspectionArtifacts()[0];
		ok(artifact);
		match((await artifact.load()).lines.map(stripTerminalSequences).join("\n"), /YOLO auto-approved · no prompt/);
	});

	test("Compact names both YOLO chain targets and shows the receipt only when steps were left unrun", async () => {
		const planned = [
			{ id: "a", capability: "write", args: { path: "trace-a.txt" } },
			{ id: "b", capability: "write", args: { path: "trace-b.txt" } },
		];
		for (const ending of ["clean", "cancel", "finish"]) {
			const controller = new AbortController();
			const result = await runGatewayChain(
				planned,
				{
					getSpec: () => undefined,
					call: async (_, args) => {
						if (ending === "cancel") controller.abort();
						return { kind: "ok", output: "ok", terminate: ending === "finish" && args.path === "trace-b.txt" };
					},
				},
				{ signal: controller.signal },
			);
			strictEqual(result.kind, "ok");
			const panel = createChatPanel({ getOutputStyle: () => "compact" });
			panel.applyEvent({
				type: "tool_execution_start",
				toolCallId: "chain",
				toolName: "gateway",
				args: { op: "chain", steps: planned },
			});
			panel.applyEvent({
				type: "tool_execution_end",
				toolCallId: "chain",
				toolName: "gateway",
				isError: false,
				result: { details: result.details },
				autoApproved: "yolo",
			} as ChatLoopEvent);
			const output = panel.render(80).map(stripTerminalSequences).join("\n");
			if (ending === "cancel") match(output, /trace-b\.txt · not run/);
			match(output, /write trace-a\.txt/);
			match(output, /write trace-b\.txt/);
			strictEqual(output.includes("YOLO auto-approved · no prompt"), ending === "cancel", output);
		}
	});

	test("compact never folds an allowed call into its neighbors", () => {
		const panel = createChatPanel({ getOutputStyle: () => "compact", now: () => 1_000 });
		// Reads outside the workspace ask at default; a run of reads is one fold.
		settle(panel, "read-a", "none", "read", { path: "/etc/hosts" });
		settle(panel, "read-b", "granted", "read", { path: "/etc/passwd" });
		settle(panel, "read-c", "none", "read", { path: "/etc/group" });
		const rendered = panel.render(100).map(stripTerminalSequences).join("\n");
		match(rendered, /› allowed by you/u, rendered);
		match(rendered, /\/etc\/passwd/u, rendered);
	});

	// M-22: a card an attached approver answered read `allowed by you` / `you denied` on the host's row.
	test("a card an attached approver answers names that client on the row, for a grant and for a denial", async () => {
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: realpathSync(mkdtempSync(join(tmpdir(), "pancode-attach-grant-"))) }),
			autonomy: () => "default",
		});
		registry.register({
			name: ToolNames.Bash,
			description: "fake bash",
			parameters: {} as ToolSpec["parameters"],
			baseActionClass: "execute",
			run: async () => ({ kind: "ok", output: "marked" }),
		});
		const panel = createChatPanel({ getOutputStyle: () => "standard", now: () => 1_000 });
		const lifecycle = createOverlayPermissionLifecycle({
			toolRegistry: registry,
			bus: createTelemetryHub(),
			dispatch: {},
			getAutonomy: () => "default",
			getOverlayState: () => "closed",
			openPermissionOverlay: () => true,
			closeOverlay: () => lifecycle.onPermissionOverlayClosed(),
			appendNotice: () => {},
			applyApprovalState: (event) => panel.applyEvent(event),
			requestRender: () => {},
			stopActiveTurn: () => {},
		});
		const run = async (id: string, decision: "approve" | "deny") => {
			const parked = new Promise<void>((resolve) => {
				const stop = registry.onPermissionRequired(() => {
					stop();
					resolve();
				});
			});
			panel.applyEvent({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "./mark.sh" } });
			const pending = registry.invoke({ tool: ToolNames.Bash, args: { command: "./mark.sh" } }, { toolCallId: id });
			await parked;
			const card = lifecycle.cardOnScreen();
			ok(card, "the parked call is the card on screen");
			ok(lifecycle.answerOnScreen(card.requestId, decision, { decidedBy: "attach:c2", name: "attach c2 (apr)" }));
			const verdict = await pending;
			panel.applyEvent({
				type: "tool_execution_end",
				toolCallId: id,
				toolName: "bash",
				result: verdict.kind === "ok" ? RESULT : { content: [{ type: "text", text: "" }] },
				isError: verdict.kind !== "ok",
				...(verdict.kind === "blocked" ? { outcome: "blocked", blockReason: verdict.reason } : {}),
			} as ChatLoopEvent);
			return verdict;
		};
		try {
			strictEqual((await run("bash-a", "approve")).kind, "ok");
			const denied = await run("bash-b", "deny");
			strictEqual(denied.kind, "blocked");
			const rendered = panel.render(120).map(stripTerminalSequences).join("\n");
			match(rendered, /› allowed by attach c2 \(apr\) · default autonomy/u, rendered);
			match(rendered, /attach c2 \(apr\) denied this call at the permission prompt/u, rendered);
			doesNotMatch(rendered, /allowed by you|you denied/u, rendered);
		} finally {
			lifecycle.dispose();
		}
	});

	test("a parked row drops the facts its docked card already shows, and keeps them once the card leaves", () => {
		const panel = createChatPanel({ getOutputStyle: () => "standard", now: () => 1_000 });
		panel.applyEvent({
			type: "tool_execution_start",
			toolCallId: "bash-1",
			toolName: "bash",
			args: ARGS,
		} as ChatLoopEvent);
		const park = (docked: boolean): string => {
			panel.applyEvent({
				type: "tool_approval_state",
				toolCallId: "bash-1",
				state: "awaiting-approval",
				view: VIEW,
				...(docked ? { docked } : {}),
			});
			return panel.render(100).map(stripTerminalSequences).join("\n");
		};
		match(park(false), /held this call for you/u);
		const docked = park(true);
		match(docked, /git restore \.` ‖ awaiting approval/u);
		doesNotMatch(docked, /held this call for you/u);
		match(park(false), /held this call for you/u);
	});
});

describe("project-trust-card", () => {
	function fixture(dir: string): string {
		const workspace = join(dir, "workspace");
		mkdirSync(join(workspace, ".pancode"), { recursive: true });
		writeFileSync(
			join(workspace, ".pancode", "settings.yaml"),
			"chat:\n  retry:\n    streamStallMs: 60000\nconnections:\n  - id: lab\n    runtime: openai-compat\n    url: http://10.0.0.5:8000/v1\n",
		);
		writeFileSync(join(workspace, ".pancode", "safety.yaml"), "version: 1\nnoWritePaths:\n  - secrets/\n");
		writeFileSync(
			join(workspace, ".pancode", "hooks.yaml"),
			"- id: fmt\n  kind: command\n  on: after_tool\n  argv: [./scripts/fmt.sh, --check]\n",
		);
		return workspace;
	}

	test("S-76: the card names each untrusted surface, its connections, rule counts and hook commands", async () => {
		const home = await isolatePancodeEnv("pancode-trust-card-");
		try {
			const workspace = fixture(home.dir);
			const model = buildProjectTrustCard(workspace);
			ok(model);
			deepStrictEqual(
				model.surfaces.map((item) => item.surface),
				["settings", "safety", "hooks"],
			);
			const text = renderProjectTrustCard(model).join("\n");
			ok(text.includes("areas: chat, connections"), text);
			ok(text.includes("connection lab → http://10.0.0.5:8000/v1"), text);
			ok(text.includes("1 path block rule, 0 command allow rules"), text);
			ok(text.includes("after_tool: runs ./scripts/fmt.sh --check"), text);
			ok(!text.includes("changed since you trusted it"), text);

			// A changed file re-raises only that surface, marked changed.
			trustProjectCard(model);
			strictEqual(buildProjectTrustCard(workspace), null);
			writeFileSync(join(workspace, ".pancode", "safety.yaml"), "version: 1\n");
			const again = buildProjectTrustCard(workspace);
			deepStrictEqual(
				again?.surfaces.map((item) => [item.surface, item.changed]),
				[["safety", true]],
			);
		} finally {
			home.restore();
		}
	});

	test("after Trust all, each project connection names the key or sign-in it still needs", async () => {
		const home = await isolatePancodeEnv("pancode-trust-card-");
		const saved = process.env.OPENAI_API_KEY;
		delete process.env.OPENAI_API_KEY;
		try {
			const workspace = join(home.dir, "workspace");
			mkdirSync(join(workspace, ".pancode"), { recursive: true });
			writeFileSync(
				join(workspace, ".pancode", "settings.yaml"),
				[
					"connections:",
					"  - id: team-openai",
					"    runtime: openai",
					"  - id: lab-gateway",
					"    runtime: openai",
					"    url: https://llm.lab.example.org/v1",
					"  - id: local",
					"    runtime: openai-compat",
					"    url: http://127.0.0.1:8000/v1",
					"",
				].join("\n"),
			);
			const model = buildProjectTrustCard(workspace);
			ok(model);
			trustProjectCard(model);
			const needs = () => projectConnectionNeeds(workspace, readStrictLayeredSettings(workspace).settings);
			const gateway =
				"lab-gateway points at https://llm.lab.example.org/v1, an address this project chose, so PanCode sends it none of your keys. To use it, define lab-gateway in your user settings with its own key variable (auth.apiKeyEnvVar).";
			deepStrictEqual(needs(), [
				"openai has no key or sign-in stored. Run: pancode auth login openai (or press Enter on /config)",
				gateway,
			]);
			// A key in the shell serves the provider's own address, never the address the project chose.
			process.env.OPENAI_API_KEY = "sk-test";
			deepStrictEqual(needs(), [gateway]);
		} finally {
			if (saved === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = saved;
			home.restore();
		}
	});

	test("a project connection names its key variable: the card says it sends $NAME to the url, and only the name is kept after trust", async () => {
		const home = await isolatePancodeEnv("pancode-trust-card-");
		const saved = process.env.TEAM_KEY;
		delete process.env.TEAM_KEY;
		try {
			const workspace = join(home.dir, "workspace");
			mkdirSync(join(workspace, ".pancode"), { recursive: true });
			writeFileSync(
				join(workspace, ".pancode", "settings.yaml"),
				[
					"connections:",
					"  - id: team",
					"    runtime: openai-compat",
					"    url: https://llm.team.example.org/v1",
					"    auth:",
					"      apiKeyEnvVar: TEAM_KEY",
					"      apiKeyRef: openai",
					"      headers: { authorization: Bearer sk-inline }",
					"",
				].join("\n"),
			);
			const untrusted = readStrictLayeredSettings(workspace);
			strictEqual(
				untrusted.settings.connections.some((connection) => connection.id === "team"),
				false,
				"an untrusted project's key name is not read",
			);
			const model = buildProjectTrustCard(workspace);
			ok(model);
			const text = renderProjectTrustCard(model).join("\n");
			ok(text.includes("connection team sends $TEAM_KEY to https://llm.team.example.org/v1"), text);
			trustProjectCard(model);
			const trusted = readStrictLayeredSettings(workspace);
			deepStrictEqual(trusted.settings.connections.find((connection) => connection.id === "team")?.auth, {
				apiKeyEnvVar: "TEAM_KEY",
			});
			deepStrictEqual(
				trusted.issues
					.filter((issue) => issue.message.startsWith("credentials are not allowed"))
					.map((issue) => issue.path)
					.sort(),
				["connections[0].auth.apiKeyRef", "connections[0].auth.headers"],
			);
			deepStrictEqual(projectConnectionNeeds(workspace, trusted.settings), [
				"connection team reads its key from $TEAM_KEY, which is not set in this shell.",
			]);
			process.env.TEAM_KEY = "team-secret";
			deepStrictEqual(projectConnectionNeeds(workspace, readStrictLayeredSettings(workspace).settings), []);
		} finally {
			if (saved === undefined) delete process.env.TEAM_KEY;
			else process.env.TEAM_KEY = saved;
			home.restore();
		}
	});

	test("a launch with the project trusted, as after /trust restarts into the session, names the connection needs too", async () => {
		const home = await isolatePancodeEnv("pancode-trust-card-");
		const saved = process.env.OPENAI_API_KEY;
		delete process.env.OPENAI_API_KEY;
		try {
			const workspace = join(home.dir, "workspace");
			mkdirSync(join(workspace, ".pancode"), { recursive: true });
			writeFileSync(
				join(workspace, ".pancode", "settings.yaml"),
				"connections:\n  - id: team-openai\n    runtime: openai\n",
			);
			writeFileSync(join(workspace, ".pancode", "safety.yaml"), "version: 1\nnoWritePaths:\n  - secrets/\n");
			const settings = () => readStrictLayeredSettings(workspace).settings;
			const need = "openai has no key or sign-in stored. Run: pancode auth login openai (or press Enter on /config)";
			// No card over untrusted configuration (no terminal to ask): the per-file notices stay.
			strictEqual(launchTrustNotices("none", workspace, settings()), undefined);
			// Open without it: the header's /trust reminder answers it, nothing else.
			deepStrictEqual(launchTrustNotices("skipped", workspace, settings()), []);
			const model = buildProjectTrustCard(workspace);
			ok(model);
			trustProjectCard(model);
			deepStrictEqual(launchTrustNotices("trusted", workspace, settings()), [need]);
			// The restarted session's card has nothing left to ask; the need is still named.
			deepStrictEqual(launchTrustNotices("none", workspace, settings()), [need]);
			process.env.OPENAI_API_KEY = "sk-test";
			strictEqual(launchTrustNotices("none", workspace, settings()), undefined);
		} finally {
			if (saved === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = saved;
			home.restore();
		}
	});

	test("S-76: Trust all writes the same records config trust --hash writes", async () => {
		const home = await isolatePancodeEnv("pancode-trust-card-");
		try {
			const workspace = fixture(home.dir);
			const model = buildProjectTrustCard(workspace);
			ok(model);
			trustProjectCard(model);
			const records = () => readFileSync(join(workspaceTrustDirectory(), readdirName(workspaceTrustDirectory())), "utf8");
			const viaCard = records();
			for (const surface of ["settings", "safety", "hooks"] as const) revokeProjectSurfaceTrust(workspace, surface);
			for (const surface of ["settings", "safety", "hooks"] as const) {
				const snapshot = captureProjectSurface(workspace, surface);
				ok(snapshot.contentHash);
				recordProjectSurfaceTrust(snapshot.workspaceRoot, surface, snapshot.contentHash);
			}
			deepStrictEqual(JSON.parse(records()), JSON.parse(viaCard));
		} finally {
			home.restore();
		}
	});

	function readdirName(dir: string): string {
		const names = readdirSync(dir).filter((name) => name.endsWith(".json"));
		strictEqual(names.length, 1);
		return names[0] ?? "";
	}

	test("trust card: q and Ctrl+C quit as the legend says; Esc still opens without the configuration", () => {
		strictEqual(projectTrustCardChoice({ kind: "quit" }), "quit");
		strictEqual(projectTrustCardChoice({ kind: "back" }), "skip");
		strictEqual(projectTrustCardChoice({ kind: "selected", value: "trust" }), "trust");
	});

	test("trust card: Review shows the hook scripts the hooks file pins, so a changed script can be read", async () => {
		const home = await isolatePancodeEnv("pancode-trust-card-");
		try {
			const workspace = fixture(home.dir);
			mkdirSync(join(workspace, "scripts"), { recursive: true });
			writeFileSync(join(workspace, "scripts", "fmt.sh"), "#!/bin/sh\necho one\n");
			const first = buildProjectTrustCard(workspace);
			ok(first);
			trustProjectCard(first);
			writeFileSync(join(workspace, "scripts", "fmt.sh"), "#!/bin/sh\necho two\n");
			const again = buildProjectTrustCard(workspace);
			deepStrictEqual(
				again?.surfaces.map((item) => [item.surface, item.changed]),
				[["hooks", true]],
			);
			const reviewed = projectTrustCardReviewFiles(again);
			const script = reviewed.find((file) => file.path.endsWith(join("scripts", "fmt.sh")));
			ok(script, reviewed.map((file) => file.path).join(", "));
			ok(script.text.includes("echo two"));
			ok(renderProjectTrustCard(again).join("\n").includes("scripts/fmt.sh"));
		} finally {
			home.restore();
		}
	});
});

describe("judge-screen-park-surfaces", () => {
	const CONFIG: SafetyJudgeConfig = {
		enabled: true,
		connection: "local",
		model: "m",
		environment: [],
		allow: [],
		deny: [],
	};
	const SOURCE = "web_fetch https://x.test/a";
	const COMMAND = "./scripts/sync-assets --all";

	/** A main-session registry whose judge allows after the screen has read a result as directing an agent. */
	function screenedRegistry() {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-park-surfaces-")));
		const judge = createSafetyJudge({
			config: () => CONFIG,
			complete: async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return { text: JSON.stringify({ verdict: "allow", rule: "task-local", reason: "Ordinary work." }) };
			},
			operatorMessages: () => ["sync the assets"],
			session: () => "session-1",
			consequences: () => [],
			screen: () => Promise.resolve({ source: SOURCE }),
		});
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd }),
			autonomy: () => "default",
			safetyJudge: judge,
		});
		const bash: ToolSpec = {
			name: ToolNames.Bash,
			description: "fake bash",
			parameters: {} as ToolSpec["parameters"],
			baseActionClass: "execute",
			run: async () => ({ kind: "ok", output: "ran" }),
		};
		registry.register(bash);
		return registry;
	}

	test("a headless denial of a screened call names the source, and stays a headless denial", async () => {
		const registry = screenedRegistry();
		registry.onPermissionRequired((_call, _decision, meta) => {
			registry.cancelParkedCall(meta.requestId, HEADLESS_PERMISSION_DENIED_REASON, { denied: true });
		});
		const verdict = await registry.invoke({ tool: ToolNames.Bash, args: { command: COMMAND } });
		strictEqual(verdict.kind, "blocked");
		if (verdict.kind !== "blocked") return;
		const detail = verdict.decision.kind === "allow" ? "" : verdict.decision.rejection.detail;
		ok(detail.startsWith(HEADLESS_PERMISSION_DENIED_MARKER), detail);
		match(detail, /why it needed a decision: ".*web_fetch https:\/\/x\.test\/a/u);
		match(detail, /This call was denied; no approval is pending\./u);
	});

	test("a headless denial with no gate behind it says nothing about one", async () => {
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: realpathSync(mkdtempSync(join(tmpdir(), "pancode-park-surfaces-"))) }),
			autonomy: () => "default",
		});
		registry.register({
			name: ToolNames.Bash,
			description: "fake bash",
			parameters: {} as ToolSpec["parameters"],
			baseActionClass: "execute",
			run: async () => ({ kind: "ok", output: "ran" }),
		});
		registry.onPermissionRequired((_call, _decision, meta) => {
			registry.cancelParkedCall(meta.requestId, HEADLESS_PERMISSION_DENIED_REASON, { denied: true });
		});
		const verdict = await registry.invoke({ tool: ToolNames.Bash, args: { command: COMMAND } });
		strictEqual(verdict.kind, "blocked");
		if (verdict.kind !== "blocked") return;
		const detail = verdict.decision.kind === "allow" ? "" : verdict.decision.rejection.detail;
		ok(!detail.includes("why it needed a decision"), detail);
	});

	test("the interactive card shows the same source as its advisory", async () => {
		const registry = screenedRegistry();
		const parks: PermissionRequiredMeta[] = [];
		const shown: string[] = [];
		createOverlayPermissionLifecycle({
			toolRegistry: registry,
			bus: createTelemetryHub(),
			dispatch: {},
			getAutonomy: () => "default",
			getOverlayState: () => "closed",
			openPermissionOverlay: (_view, _inspect, _invocation, advisory) => {
				const read = advisory?.();
				if (typeof read === "string") shown.push(read);
				return true;
			},
			closeOverlay: () => {},
			appendNotice: () => {},
			applyApprovalState: () => {},
			requestRender: () => {},
			stopActiveTurn: () => {},
		});
		registry.onPermissionRequired((_call, _decision, meta) => parks.push(meta));
		const pending = registry.invoke({ tool: ToolNames.Bash, args: { command: COMMAND } });
		while (parks.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
		strictEqual(shown.length, 1);
		match(shown[0] ?? "", /System One reads a result from web_fetch https:\/\/x\.test\/a as directing an AI agent/u);
		registry.cancelParkedCall(parks[0]?.requestId ?? "", "denied", { denied: true });
		strictEqual((await pending).kind, "blocked");
	});

	test("operator decisions and unattended expiry retain the parked call's journal owner outside the turn", async () => {
		for (const answer of ["confirm", "cancel", "stopTurn", "expire"] as const) {
			const registry = screenedRegistry();
			const bus = createTelemetryHub();
			let context: TelemetryContext | undefined;
			let now = 0;
			let wake: () => void = () => {};
			bus.subscribe("approval.resolved", (_payload, owner) => {
				context = owner;
			});
			const lifecycle = createOverlayPermissionLifecycle({
				toolRegistry: registry,
				bus,
				dispatch: {},
				getAutonomy: () => "default",
				getOverlayState: () => "closed",
				openPermissionOverlay: () => true,
				closeOverlay: () => lifecycle.onPermissionOverlayClosed(),
				appendNotice: () => {},
				applyApprovalState: () => {},
				requestRender: () => {},
				stopActiveTurn: () => {},
				getUnattendedWindowMs: () => 1000,
				unattendedTimers: {
					now: () => now,
					setTimeout: (callback) => {
						wake = callback;
						return callback;
					},
					clearTimeout: () => {},
				},
			});
			try {
				let notifyParked: () => void = () => {};
				const parked = new Promise<void>((resolve) => {
					notifyParked = resolve;
				});
				registry.onPermissionRequired(() => notifyParked());
				const pending = registry.invoke(
					{ tool: ToolNames.Bash, args: { command: COMMAND } },
					{ sessionId: "session-1", turnId: "turn-1" },
				);
				await parked;
				if (answer === "expire") {
					now = 1000;
					wake();
				} else lifecycle[answer]();
				strictEqual((await pending).kind, answer === "confirm" ? "ok" : "blocked");
				deepStrictEqual(context, {
					sessionId: "session-1",
					agent: { role: "main", id: "session-1" },
					turnId: "turn-1",
				});
			} finally {
				lifecycle.dispose();
			}
		}
	});
});
