// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { GLYPH } from "../core/glyphs.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { NoticeLevel } from "../core/views/notice-words.js";
import {
	editMemberGoal,
	effectiveThreadId,
	type SessionContract,
	type SessionEntry,
	threadForMember,
} from "../domains/session/index.js";
import { suggestSessionName } from "../domains/session/names.js";
import { filterEntriesToActivePath } from "../domains/session/tree/active-path.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import type { AskUserHandler } from "../tools/ask-user.js";

interface SessionRenameDeps {
	session: Pick<SessionContract, "current" | "setName">;
	bus?: TelemetryHub;
	entries(): ReadonlyArray<SessionEntry>;
	leaf(): string | undefined;
	confirm?: AskUserHandler;
	notice(level: NoticeLevel, text: string): void;
	refresh(): void;
}

export async function renameCurrentSession(deps: SessionRenameDeps, explicitName?: string): Promise<void> {
	try {
		const current = deps.session.current();
		if (!current) {
			deps.notice("error", "[/rename] no current session; start one with /new or /resume first");
			return;
		}
		let name = explicitName?.trim();
		if (name === "") {
			deps.notice("error", "[/rename] session name must not be empty or whitespace-only");
			return;
		}
		if (name === undefined) {
			const suggestion = suggestSessionName(filterEntriesToActivePath(deps.entries(), deps.leaf()));
			if (!suggestion) {
				deps.notice("info", "[/rename] no conversation to name yet; use /rename <name>");
				return;
			}
			if (!deps.confirm) {
				deps.notice("error", "[/rename] confirmation is unavailable; use /rename <name>");
				return;
			}
			const result = await deps.confirm([
				{
					question: `Name this session ${GLYPH.quoteOpen}${suggestion}${GLYPH.quoteClose}?`,
					header: "Rename",
					fixedChoices: true,
					options: [{ label: "Confirm" }, { label: "Cancel" }],
				},
			]);
			const answer = result.answers[0];
			if (result.cancelled || result.timedOut || answer?.auto || answer?.answer !== "Confirm") return;
			// A late confirmation cannot rename a resumed or newly forked session (#443).
			if (deps.session.current()?.id !== current.id) {
				deps.notice("warn", "[/rename] session changed; run /rename again");
				return;
			}
			name = suggestion;
		}
		deps.session.setName(name);
		try {
			const thread = threadForMember(current);
			editMemberGoal(
				{ sessionId: current.id, threadId: effectiveThreadId(current), revision: thread.revision },
				{ kind: "rename", title: name },
			);
		} catch {
			// Best-effort goal promotion: a stubbed or read-only store still keeps the session rename.
		}
		deps.bus?.emit("session.renamed", { sessionId: current.id, name });
		deps.notice("success", `[/rename] session named ${sanitizeCallTargetText(name)}`);
		deps.refresh();
	} catch (error) {
		deps.notice("error", `[/rename] ${error instanceof Error ? error.message : String(error)}`);
	}
}
