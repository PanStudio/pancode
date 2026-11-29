// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, ok } from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "../../src/engine/tui.js";
import { ModelOverlayView } from "../../src/interactive/overlays/model-selector.js";
import { filterModelRows } from "../../src/interactive/overlays/model-selector-model.js";
import { GLYPH, pancodeTheme } from "../../src/interactive/theme/index.js";
import { selectableModelRow } from "../harness/packaged-model-catalog.js";

test("model picker uses state marks and target health without origin or health glyphs", () => {
	const models = [
		{ ...selectableModelRow(), model: "active-model", value: "active", active: true },
		{ ...selectableModelRow(), model: "favorite-model", value: "favorite", favorite: true },
		{ ...selectableModelRow(), model: "recent-model", value: "recent", recent: true },
		{ ...selectableModelRow(), model: "scoped-model", value: "scoped", scoped: true },
		{ ...selectableModelRow(), model: "default-model", value: "default", defaultModel: true },
	];
	for (const width of [60, 80, 120, 200]) {
		const view = new ModelOverlayView(
			models,
			{
				totalModels: 5_000_000,
				connections: 120_000,
				localModels: 2_000_000,
				cloudModels: 3_000_000,
				activeRef: "active-model",
			},
			() => {},
			undefined,
			() => {},
		);
		const rows = view.render(width);
		const plain = rows.map(stripTerminalSequences);
		match(plain.find((line) => line.includes("active-model") && !line.includes("current")) ?? "", /✓ active-model/);
		match(plain.find((line) => line.includes("favorite-model")) ?? "", /★ favorite-model/);
		match(plain.find((line) => line.includes("recent-model")) ?? "", /↺ recent-model/);
		for (const [id, words] of [
			["scoped", "in the model cycle"],
			["default", "its connection's default"],
		] as const) {
			view.setSelectedValue(id);
			match(view.render(width).map(stripTerminalSequences).join("\n"), new RegExp(words));
		}
		doesNotMatch(plain.join("\n"), /[◆◇●◐○]/u);
		// The summary drops whole units to fit rather than closing on a cut chip.
		if (width === 60) doesNotMatch(plain[0] ?? "", /…\s*$/u);
		ok(
			rows.some((line) => line.includes(pancodeTheme().fgSequence("success"))),
			"target carries health color",
		);
		for (const line of rows) {
			ok(visibleWidth(line) <= width);
			const clean = line.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
			ok([...clean].every((char) => char.charCodeAt(0) >= 32 && (char.charCodeAt(0) < 127 || char.charCodeAt(0) > 159)));
		}
		view.dispose();
	}
});

test("model cell fits wide graphemes without cutting the distinguishing suffix", () => {
	const row = { ...selectableModelRow(), model: `${"研究".repeat(30)}-FINAL`, active: true };
	const view = new ModelOverlayView(
		[row],
		{ totalModels: 1, connections: 1, localModels: 1, cloudModels: 0, activeRef: "" },
		() => {},
		undefined,
		() => {},
	);
	try {
		for (const width of [60, 80, 120, 200]) {
			// The selected row prints its id whole, carrying what does not fit onto indented continuation rows.
			const plain = view.render(width).map(stripTerminalSequences);
			const at = plain.findIndex((text) => text.startsWith(GLYPH.cursor));
			ok(at >= 0);
			const block = [plain[at] ?? ""];
			for (const next of plain.slice(at + 1)) {
				if (!next.startsWith("    ") || next.trim().length === 0) break;
				block.push(next);
			}
			for (const line of block) ok(visibleWidth(line) <= width);
			match(block.map((line) => line.trim()).join(""), /-FINAL/);
		}
	} finally {
		view.dispose();
	}
});

test("model picker shows display name beside id only when it adds words the id lacks (C353)", () => {
	const models = [
		{
			...selectableModelRow(),
			value: "openrouter/minimax/minimax-m3",
			connection: "openrouter",
			model: "minimax/minimax-m3",
			displayName: "MiniMax M3 [parasail]",
			active: true,
		},
		{
			...selectableModelRow(),
			value: "mistral/mistral-small-2603",
			connection: "mistral",
			model: "mistral-small-2603",
			displayName: "Mistral Small 4",
		},
		{
			...selectableModelRow(),
			value: "bedrock/eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
			connection: "bedrock",
			model: "eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
			displayName: "Claude Sonnet 4.5 (EU)",
		},
	];
	const view = new ModelOverlayView(
		models,
		{ totalModels: 3, connections: 3, localModels: 0, cloudModels: 3, activeRef: "openrouter/minimax/minimax-m3" },
		() => {},
		undefined,
		() => {},
	);
	try {
		for (const width of [60, 80, 120, 200]) {
			const rendered = view.render(width);
			for (const line of rendered) ok(visibleWidth(line) <= width, `${width}: ${stripTerminalSequences(line)}`);
		}
		const plain = view.render(140).map(stripTerminalSequences).join("\n");
		match(plain, /minimax\/minimax-m3 \(MiniMax M3 \[parasail\]\)/u);
		match(plain, /mistral-small-2603 \(Mistral Small 4\)/u);
		doesNotMatch(plain, /\(Claude Sonnet 4\.5 \(EU\)\)/u);
		const byName = filterModelRows(models, "parasail");
		ok(byName.length === 1 && byName[0]?.model === "minimax/minimax-m3");
	} finally {
		view.dispose();
	}
});
