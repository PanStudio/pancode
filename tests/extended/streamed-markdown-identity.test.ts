// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createChatPanel } from "../../src/interactive/chat-panel.js";
import { settledMarkdownHead } from "../../src/interactive/renderers/markdown-blocks.js";
import { setPaletteSkin } from "../../src/interactive/theme/tokens.js";

// A streamed answer renders as a settled head plus an open tail (#428); finished, it must read exactly as the
// same text rendered whole. Each text puts a cut next to a construct that could join blocks across it.
const texts = {
	list: "Steps:\n\n- a\n\n  b\n\n- c\n\n  d\n\nEnd.\n\nDone.\n",
	// An indented opener with words after its language still streams as an open fence.
	fence: 'Intro.\n\n  ```py title="a.py"\ndef f():\n\n    return 1\n  ```\n\nAfter.\n\nDone.\n',
	math: "Before.\n\n$$\na + b\n\nc + d\n$$\n\nAfter $x$ here.\n\nDone.\n",
	definition: "A [late] link.\n\nSecond.\n\nThird.\n\n[late]: u",
	mermaid: "Here:\n\n```mermaid\nflowchart TD\nA[Start] --> B[Model]\nB --> C[End]\n```\n\nAfter.\n\nDone.\n",
	table:
		"Intro.\n\n| Name | Description | Default | Notes |\n| --- | --- | --- | --- |\n| `alpha` | a long description that wraps | 1 | more words |\n\nEnd.\n\nDone.\n",
	// Blocks with no blank line between them: each cut must add the spacing row Pi draws, or none where it draws none.
	headed: "# Plan\nIntro line.\n## Step one\nFirst line.\nSecond line.\n## Step two\n- a\n- b\n## End\nDone.\n",
	joined:
		"Text.\n```ts\nconst a = 1;\n```\nAfter code.\n> quoted\n## H\n---\nRule above.\n1. one\n### Last\n    indented\n## Tail\n",
	// A `$$` line whose body does not read as math yet is a paragraph until its closing `$$` makes one math block.
	"pending math before a fence": "Intro.\n\n$$\n```x\n$$\n\nAfter.\n",
	"pending math before a heading": "Intro.\n\n$$\n# head\n$$\n\nAfter.\n",
	"pending math across a blank line": "Intro.\n\n$$\n\nfoo\n\n$$\n\nAfter.\n",
	"pending math inside a paragraph": "Para\n$$\nfoo\n# H\n$$\n\nAfter.\n",
};
const finished = (text: string): readonly string[] => {
	const panel = createChatPanel({ now: () => 1_000 });
	panel.appendUser("Q");
	panel.applyEvent({ type: "agent_start" } as never);
	const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
	panel.applyEvent({ type: "message_end", message } as never);
	return panel.render(40);
};
const yieldToLoop = (): Promise<void> => new Promise((done) => setImmediate(done));

for (const [name, text] of Object.entries(texts)) {
	test(`a streamed ${name} answer renders as the whole text once finished`, async () => {
		const streamed = createChatPanel({ now: () => 1_000 });
		const whole = createChatPanel({ now: () => 1_000 });
		for (const panel of [streamed, whole]) {
			panel.appendUser("Q");
			panel.applyEvent({ type: "agent_start" } as never);
		}
		for (let at = 0; at < text.length; at += 2) {
			streamed.applyEvent({ type: "text_delta", delta: text.slice(at, at + 2) } as never);
			// The stream holds its last character back until the next one shows how it joins.
			const shown = text.slice(0, Math.min(at + 2, text.length) - 1);
			deepStrictEqual(streamed.render(40), finished(shown), `at ${shown.length}`);
			await yieldToLoop();
		}
		const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
		for (const panel of [streamed, whole]) {
			panel.applyEvent({ type: "message_end", message } as never);
			panel.applyEvent({ type: "agent_end", messages: [message] } as never);
		}
		deepStrictEqual(streamed.render(40), whole.render(40));
	});
}

test("a streamed answer with no blank lines settles at its block boundaries", () => {
	const text = "## One\nFirst line.\nSecond line.\n## Two\nThird line.\n";
	// The heading that starts section two closes section one's paragraph, and the head draws Pi's spacing row.
	deepStrictEqual(settledMarkdownHead(text, "\u2800", text.length), { length: text.indexOf("Third"), spacing: true });
	deepStrictEqual(settledMarkdownHead(text, "\u2800", text.indexOf("Third") - 1), {
		length: text.indexOf("## Two"),
		spacing: true,
	});
	// A list never draws one; a tight list alone has no cut yet.
	deepStrictEqual(settledMarkdownHead("- a\n- b\n## H\nx\n", "\u2800", 99), { length: 13, spacing: true });
	deepStrictEqual(settledMarkdownHead("- a\n- b\n## H\n", "\u2800", 99), { length: 8, spacing: false });
	deepStrictEqual(settledMarkdownHead("- a\n- b\n- c\n", "\u2800", 99), { length: 0, spacing: false });
	// A `$$` line not yet read as math keeps the cut above it, and none after it until it closes. Closed, the math
	// block takes in the blank line after it, so the next cut sits after the block that follows.
	const pending = "One.\n\n$$\n\nfoo\n\nbar\n";
	deepStrictEqual(settledMarkdownHead(pending, "\u2800", 99), { length: pending.indexOf("$$"), spacing: false });
	const closed = `${pending}$$\n\nAfter.\n\nTail.\n`;
	deepStrictEqual(settledMarkdownHead(closed, "\u2800", 99), { length: closed.indexOf("Tail"), spacing: false });
});

afterEach(() => setPaletteSkin(undefined));

test("a long streamed reply reuses settled chunk identities across token deltas", () => {
	const head = Array.from(
		{ length: 80 },
		(_, index) => `## Section ${index}\n\nParagraph ${index} with **bold** and \`code_${index}\`.\n\n`,
	).join("");
	for (const copyMarks of [false, true]) {
		const panel = createChatPanel({ now: () => 1_000, copyMarks });
		panel.appendUser("Q");
		panel.applyEvent({ type: "agent_start" } as never);
		panel.applyEvent({ type: "text_delta", delta: `${head}Tail start` } as never);
		const first = panel.renderRegions(80);
		// Prompt + gap + at least one sealed settled chunk + open tail.
		ok(first.pieces.length >= 4, `expected settled chunks, got ${first.pieces.length} pieces`);
		const settledPieces = first.pieces.slice(2, -1);
		ok(settledPieces.length >= 1);

		panel.applyEvent({ type: "text_delta", delta: " more words" } as never);
		const second = panel.renderRegions(80);
		strictEqual(second.pieces.length, first.pieces.length);
		for (let index = 0; index < settledPieces.length; index += 1) {
			strictEqual(second.pieces[2 + index], settledPieces[index], `chunk ${index} kept identity`);
		}
		const shown = `${head}Tail start more word`;
		const fresh = createChatPanel({ now: () => 1_000, copyMarks });
		fresh.appendUser("Q");
		fresh.applyEvent({ type: "agent_start" } as never);
		fresh.applyEvent({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: shown }], stopReason: "stop" },
		} as never);
		deepStrictEqual(second.pieces.flat(), fresh.render(80));

		// Width change and skin change rebuild the hung chunks to match a fresh panel.
		const narrow = panel.renderRegions(48);
		deepStrictEqual(narrow.pieces.flat(), fresh.render(48));
		setPaletteSkin({ orangeFocal: { dark: "#ff0000", light: "#ff0000" } });
		const reskinned = panel.renderRegions(80);
		deepStrictEqual(reskinned.pieces.flat(), fresh.render(80));
		setPaletteSkin(undefined);

		const fullText = `${head}Tail start more words`;
		const finalMessage = { role: "assistant", content: [{ type: "text", text: fullText }], stopReason: "stop" };
		panel.applyEvent({ type: "message_end", message: finalMessage } as never);
		panel.applyEvent({ type: "agent_end", messages: [finalMessage] } as never);
		const freshFinal = createChatPanel({ now: () => 1_000, copyMarks });
		freshFinal.appendUser("Q");
		freshFinal.applyEvent({ type: "agent_start" } as never);
		freshFinal.applyEvent({ type: "message_end", message: finalMessage } as never);
		freshFinal.applyEvent({ type: "agent_end", messages: [finalMessage] } as never);
		deepStrictEqual(panel.render(80), freshFinal.render(80));
	}
});

test("a long streamed open code fence reuses settled chunk identities and matches whole rendering", () => {
	const lines = Array.from({ length: 180 }, (_, index) => `const value${index} = compute(${index});`).join("\n");
	const opening = `Intro.\n\n\`\`\`ts\n${lines}\nconst tail = 1`;
	const panel = createChatPanel({ now: () => 1_000 });
	panel.appendUser("Q");
	panel.applyEvent({ type: "agent_start" } as never);
	panel.applyEvent({ type: "text_delta", delta: opening } as never);
	panel.renderRegions(80);
	panel.applyEvent({ type: "text_delta", delta: " + 2" } as never);
	const first = panel.renderRegions(80);
	ok(first.pieces.length >= 5, `expected settled intro + fence chunks, got ${first.pieces.length} pieces`);
	const settledPieces = first.pieces.slice(2, -1);
	ok(settledPieces.length >= 2, `expected both intro and fence chunks, got ${settledPieces.length}`);

	panel.applyEvent({ type: "text_delta", delta: " + 3" } as never);
	const second = panel.renderRegions(80);
	strictEqual(second.pieces.length, first.pieces.length);
	for (let index = 0; index < settledPieces.length; index += 1) {
		strictEqual(second.pieces[2 + index], settledPieces[index], `fence chunk ${index} kept identity`);
	}
	const whole = createChatPanel({ now: () => 1_000 });
	whole.appendUser("Q");
	whole.applyEvent({ type: "agent_start" } as never);
	whole.applyEvent({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: `${opening} + 2 + 3`.slice(0, -1) }],
			stopReason: "stop",
		},
	} as never);
	deepStrictEqual(second.pieces.flat(), whole.render(80));
});

test("streamed leading and trailing blank lines around settled chunks match whole rendering", () => {
	const body = Array.from({ length: 45 }, (_, index) => `Paragraph ${index}.\n\n`).join("");
	const deltas = ["\n\n\n", body, "\n\n", "Trailing line.\n", "\n\n"];
	const panel = createChatPanel({ now: () => 1_000 });
	panel.appendUser("Q");
	panel.applyEvent({ type: "agent_start" } as never);
	let acc = "";
	for (const delta of deltas) {
		acc += delta;
		panel.applyEvent({ type: "text_delta", delta } as never);
		deepStrictEqual(panel.render(40), finished(acc.slice(0, -1)));
	}
});

test("a streamed open code fence carries the fullscreen copy marks its finished rendering does (#453)", () => {
	const finishedMarked = (text: string): readonly string[] => {
		const panel = createChatPanel({ now: () => 1_000, copyMarks: true });
		panel.appendUser("Q");
		panel.applyEvent({ type: "agent_start" } as never);
		const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
		panel.applyEvent({ type: "message_end", message } as never);
		return panel.render(40);
	};
	const code = Array.from({ length: 6 }, (_, index) => `const value${index} = ${index};`).join("\n");
	const deltas = ["Intro.\n\n```ts\n", `${code}\n`, "const open", " = 1;\nconst next"];
	const panel = createChatPanel({ now: () => 1_000, copyMarks: true });
	panel.appendUser("Q");
	panel.applyEvent({ type: "agent_start" } as never);
	let acc = "";
	for (const delta of deltas) {
		acc += delta;
		panel.applyEvent({ type: "text_delta", delta } as never);
		deepStrictEqual(panel.render(40), finishedMarked(acc.slice(0, -1)), `after ${JSON.stringify(delta)}`);
	}
});
