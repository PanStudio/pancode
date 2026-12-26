// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeDirectorySync } from "../core/make-directory.js";
import { safeResourceWrite, safeResourceWriteAsync } from "../core/safe-resource-write.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { isRecord } from "../core/type-guards.js";
import { pancodeStateDir, stateRootRemoved } from "../core/xdg.js";
import type { SessionContract } from "../domains/session/contract.js";
import { parseEditorBashCommand } from "./editor-bash.js";
import type { PancodeEditor } from "./pancode-editor.js";

/** How long the keys rest before the text is written, so no key ever waits for the disk. */
const SETTLE_MS = 400;

/** The kept text and whether Enter ran it as a shell line: a pasted `!` comes back as the words it was. */
function readKept(file: string): { text: string; shell: boolean } | null {
	try {
		const kept: unknown = JSON.parse(readFileSync(file, "utf8"));
		return isRecord(kept) && typeof kept.text === "string" ? { text: kept.text, shell: kept.shell === true } : null;
	} catch {
		// Nothing was kept, or it cannot be read; either way the box stays as it is.
		return null;
	}
}

/**
 * Unsent text outlives its terminal. One file per session holds what stands in the composer, pastes written out, and
 * goes in the same step the text is sent or cleared. Opening the session puts it back; nothing here sends it. Text
 * typed before the first turn has no session to come back to and is not kept.
 */
export function keepUnsentText(editor: PancodeEditor, session: SessionContract, bus: TelemetryHub): () => void {
	let file: string | null = null;
	/** What this session's file put in the box. While it stands there untouched it belongs to that session. */
	let returned = "";
	let timer: NodeJS.Timeout | undefined;
	let saves = 0;

	const save = (now: boolean): void => {
		clearTimeout(timer);
		if (file === null || stateRootRemoved()) return;
		const text = editor.unsentDraft();
		// A write still under way finds itself overtaken and leaves the file alone.
		const mine = ++saves;
		try {
			if (text === "") {
				rmSync(file, { force: true });
				return;
			}
			makeDirectorySync(dirname(file), 0o700);
			const kept = JSON.stringify({ text, shell: parseEditorBashCommand(editor.getTextForSubmit()) !== null });
			if (now) safeResourceWrite(file, kept, { mode: 0o600 });
			else
				void safeResourceWriteAsync(file, kept, {
					mode: 0o600,
					withRename: (commit) => {
						if (mine === saves) commit();
					},
				}).catch(() => {
					// Overtaken by a later save, or the disk refused it; the text still stands in the box.
				});
		} catch {
			// The disk refused; the text still stands in the box and the next pause tries again.
		}
	};

	/** Another session opened: its own text comes back, and what the box holds goes on standing there. */
	const open = (): void => {
		const id = session.current()?.id;
		const next = id === undefined ? null : join(pancodeStateDir(), "drafts", `${id}.json`);
		if (next === null || next === file) return;
		save(true);
		const left = file;
		const stays = returned !== "" && editor.unsentDraft() === returned;
		file = null;
		if (stays) editor.setText("");
		file = next;
		const kept = readKept(next);
		returned = kept?.text ?? "";
		if (kept) editor.returnDraft(kept.text, kept.shell);
		save(true);
		if (left !== null && !stays) rmSync(left, { force: true });
	};

	editor.onDraftChange = () => {
		clearTimeout(timer);
		if (file === null) return;
		if (editor.getText() === "" && editor.unsentDraft() === "") save(true);
		else timer = setTimeout(save, SETTLE_MS, false).unref();
	};
	const stops = [
		bus.subscribe("session.created", open),
		bus.subscribe("session.reattached", open),
		// Emitted before any teardown, so a closed terminal's text is on disk whatever the shutdown still waits for.
		bus.subscribe("shutdown.requested", () => {
			save(true);
			file = null;
		}),
	];
	open();
	return () => {
		clearTimeout(timer);
		for (const stop of stops) stop();
	};
}
