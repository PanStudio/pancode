// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { outputStyleLabel } from "../../core/defaults.js";
import { peekHarnessProfile, recordLessonShown } from "../../core/harness-profile.js";
import { setPresentationTier, tierPolicy } from "../../core/presentation-tier.js";
import { mainRoute } from "../../core/route-layers.js";
import { resolveSteerTarget } from "../editor-steer.js";
import { harnessEditorChrome, projectThinkingRail } from "../footer/chrome-projection.js";
import { COMPACT_KEYS_DOOR_LIFETIME } from "../footer/teaching.js";
import { formatKeyLabel } from "../keybinding-manager.js";
import type { PancodeEditor } from "../pancode-editor.js";
import type { EditorChrome, EditorSuggestionChrome } from "../pancode-editor-model.js";
import type { SuggestionController } from "../suggestion-controller.js";
import { GLYPH } from "../theme/index.js";
import { draftOperator } from "./draft.js";
import type { PresentationScope } from "./scope.js";

export function createPresentationEditor(scope: PresentationScope) {
	const { deps, factories } = scope;
	const { keybindings } = scope.panelsStage;
	const { harnessFacts, notifications } = scope.factsStage;
	let compactKeysDoorCounted = false;
	const editorChrome: EditorChrome = {
		...harnessEditorChrome(harnessFacts),
		isStreaming: () => deps.chat.isStreaming(),
		...(deps.isAwaitingApproval ? { isAwaitingApproval: deps.isAwaitingApproval } : {}),
		...(deps.isApprovalSteerFocused ? { isApprovalSteerFocused: deps.isApprovalSteerFocused } : {}),
		...(deps.getApprovalSteerTarget ? { getApprovalSteerTarget: deps.getApprovalSteerTarget } : {}),
		...(deps.getPermissionInspection ? { getPermissionInspection: deps.getPermissionInspection } : {}),
		...(deps.getPermissionTerms ? { getPermissionTerms: deps.getPermissionTerms } : {}),
		getTurnPreparation: () => deps.chat.turnPreparation().phase,
		getDraftOperator: draftOperator,
		getSteerRecipient: (token) => {
			try {
				const running = deps.dispatch.snapshot().running.map((run) => ({
					runId: run.runId,
					agentId: run.agentId,
					...(run.outcomePhase === "queued" ? { queued: true } : {}),
				}));
				const resolved = resolveSteerTarget(token, running);
				return resolved.kind === "match" ? { agentId: resolved.run.agentId, queued: resolved.run.queued === true } : null;
			} catch {
				// The rail repaints every frame; an unreadable fleet just leaves it unlabelled.
				return null;
			}
		},
		...(deps.getQueuedMessageCount ? { getQueuedFollowUpCount: deps.getQueuedMessageCount } : {}),
		getQueueReviewKeyLabel: () => keybindings.actionLabel("pancode.queue.open") ?? null,
		isShellDraftLearned: () => (peekHarnessProfile().profile.features["!"] ?? 0) > 0,
		showCompactKeysDoor: () => {
			if (tierPolicy().hintRow) return false;
			const { profile, hydrated } = peekHarnessProfile();
			if (!hydrated) return false;
			if ((profile.features["?"] ?? 0) > 0) return false;
			return compactKeysDoorCounted || (profile.lessons["compact:keys"]?.shown ?? 0) < COMPACT_KEYS_DOOR_LIFETIME;
		},
		onCompactKeysDoorShown: () => {
			if (compactKeysDoorCounted) return;
			compactKeysDoorCounted = true;
			setImmediate(() => recordLessonShown("compact:keys"));
		},
		getSubmitKeyLabel: () => formatKeyLabel(keybindings.getKeys("tui.input.submit")[0], "Enter"),
		getNewlineKeyLabel: () => formatKeyLabel(keybindings.getKeys("tui.input.newLine")[0], "Ctrl+J"),
		getLoops: () => scope.loopSnapshot,
		...(deps.now ? { now: deps.now } : {}),
	};
	const editor = deps.editor ?? factories.createEditor(deps.tui, editorChrome);
	scope.composerEditor = editor;
	// The setting the operator chose, not the rail's reading of it: a capability probe landing after launch moved the
	// label and announced `Think Off` as if someone had changed it (F5).
	const readSettingState = () => {
		const settings = deps.getSettings?.();
		return {
			thinking: (settings ? mainRoute(settings)?.thinkingLevel : null) ?? "off",
			output: harnessFacts.tier(),
			autonomy: harnessFacts.autonomyMode(),
		};
	};
	let lastSettingState = readSettingState();
	// Boot sync of the process-wide tier; every later change reaches it through announceSettingChanges or Alt+O.
	setPresentationTier(lastSettingState.output);
	const announceSettingChanges = (): void => {
		const next = readSettingState();
		const previous = lastSettingState;
		lastSettingState = next;
		// The settings overlay, hot reload and the yolo card commit without changeOutputStyle; this observer sees them all.
		setPresentationTier(next.output);
		const changes: string[] = [];
		if (next.thinking !== previous.thinking) {
			// The shared thinking projection, so the toast, the footer and the picker name one state alike (bt-11).
			const projected = projectThinkingRail(harnessFacts.thinking());
			const words = !projected.quiet ? `${projected.label}${projected.note ? ` (${projected.note})` : ""}` : next.thinking;
			changes.push(`Thinking set to ${words}`);
		}
		if (next.output !== previous.output) changes.push(`Output detail: ${outputStyleLabel(next.output)}`);
		if (next.autonomy !== previous.autonomy)
			changes.push(`Autonomy set to ${next.autonomy === "yolo" ? "YOLO" : next.autonomy}`);
		if (changes.length)
			notifications.add({
				level: "info",
				text: changes.join(` ${GLYPH.sep} `),
				key: "settings:feedback",
				presentation: "setting",
				ttlMs: 3_000,
			});
	};
	editor.focused = true;
	return {
		announceSettingChanges,
		editor,
		editorChrome,
		readSettingState,
	};
}

/** Wire `#55` inline ghost-suggestion hooks onto the mounted editor. */
export function bindSuggestionEditorChrome(
	editor: PancodeEditor,
	_editorChrome: EditorChrome,
	controller: SuggestionController,
): void {
	const hooks: EditorSuggestionChrome = {
		canShowGhostSuggestion: () => controller.getVisibleGhost() !== null,
		getGhostSuggestion: () => controller.getVisibleGhost(),
		acceptGhostSuggestion: () => controller.acceptGhost(),
		rotateGhostSuggestion: () => controller.rotateNext(),
		onDraftMutation: () => controller.onDraftMutation(),
	};
	editor.setSuggestionChrome(hooks);
}
