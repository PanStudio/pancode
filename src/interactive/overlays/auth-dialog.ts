// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { openBrowser } from "../../core/open-browser.js";
import {
	type Component,
	getKeybindings,
	Input,
	matchesKey,
	type OverlayHandle,
	stripTerminalSequences,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../../engine/tui.js";
import { backOutOneLayer, type EscapeLayers, escapeHintEntry } from "../escape-layers.js";
import { buildResponsiveHint, FocusBox, fitRow, type HintEntry, showPancodeOverlayFrame } from "../overlay-frame.js";
import { type Fact, factRows, GLYPH, pancodeTheme, selectionRow, statusChip, titleRow } from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";

const AUTH_DIALOG_WIDTH = 88;

export interface AuthDeviceCodeAction {
	verificationUri: string;
	userCode: string;
	openBrowserOnConfirm?: boolean;
	copyCodeOnConfirm?: boolean;
	openBrowser?: (url: string) => void;
	copyText?: (text: string) => Promise<boolean | string>;
}

export interface AuthDialogHandle {
	handle: OverlayHandle;
	controller: {
		setLines(lines: ReadonlyArray<string>): void;
		appendLine(line: string): void;
		setDeviceCodeAction?(action: AuthDeviceCodeAction | null): void;
		setAuthUrl?(url: string | null, options?: { copyText?: (text: string) => Promise<boolean | string> }): void;
		prompt(label: string): Promise<string>;
		cancel(): void;
		dismiss(): void;
	};
}

const C1_CSI = /\u009B[0-?]*[ -/]*[@-~]/gu;
const CONTROL_CHARS = /\p{Cc}/gu;

/** Strip terminal escape sequences and C0/C1/DEL control characters from untrusted auth strings. */
export function sanitizeAuthText(value: string): string {
	return stripTerminalSequences(value.replace(C1_CSI, "")).replace(CONTROL_CHARS, "");
}

/** Normalize an untrusted auth URL as http(s) when valid, with terminal control characters stripped. */
export function sanitizeAuthUrl(value: string): string {
	const cleaned = sanitizeAuthText(value);
	if (URL.canParse(cleaned)) {
		const parsed = new URL(cleaned);
		if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.href;
	}
	return cleaned;
}

function normalizeAuthLine(line: string): string {
	return sanitizeAuthText(line).replace(/\.\.\./g, GLYPH.ellipsis);
}

/** `* 1. label` is a choice row; the star marks the one the flow proposes. */
const CHOICE_LINE = /^(?<marker>[* ])\s*(?<index>\d+)\.\s*(?<label>.+)$/u;
/** `Key: value`, with a short word key, is a fact; a URL's `://` is not one. */
const FACT_LINE = /^(?<key>[A-Za-z][A-Za-z ]{0,17}):(?!\/\/)\s*(?<value>.*)$/u;

type AuthRow =
	| { kind: "blank" }
	| { kind: "choice"; focused: boolean; index: string; label: string }
	| { kind: "fact"; label: string; value: string }
	| { kind: "ok"; text: string }
	| { kind: "error"; text: string }
	| { kind: "text"; text: string };

function classifyAuthLine(line: string): AuthRow {
	const normalized = normalizeAuthLine(line).trimEnd();
	if (normalized.length === 0) return { kind: "blank" };
	const choice = CHOICE_LINE.exec(normalized);
	if (choice?.groups) {
		return {
			kind: "choice",
			focused: choice.groups.marker === "*",
			index: choice.groups.index ?? "",
			label: choice.groups.label ?? "",
		};
	}
	if (/^Connection ready\b/.test(normalized)) return { kind: "ok", text: normalized };
	if (/^(Connection check failed|Unknown selection:)/.test(normalized)) return { kind: "error", text: normalized };
	const fact = FACT_LINE.exec(normalized);
	if (fact?.groups) return { kind: "fact", label: fact.groups.key ?? "", value: fact.groups.value ?? "" };
	return { kind: "text", text: normalized };
}

/**
 * The flow's lines as rows: consecutive facts share one label column, choices
 * draw through the selection rule, outcomes lead with their glyph, and prose
 * wraps. The flow writes plain text; the dialog gives it the dialog grammar.
 */
function renderAuthLines(lines: ReadonlyArray<string>, width: number): string[] {
	const theme = pancodeTheme();
	const out: string[] = [];
	let facts: Fact[] = [];
	const flushFacts = (): void => {
		if (facts.length > 0) out.push(...factRows(theme, facts, width));
		facts = [];
	};
	for (const line of lines) {
		const row = classifyAuthLine(line);
		if (row.kind === "fact") {
			facts.push({ label: row.label, value: row.value });
			continue;
		}
		flushFacts();
		switch (row.kind) {
			case "blank":
				out.push("");
				break;
			case "choice":
				out.push(...selectionRow(theme, { focused: row.focused, label: `${row.index}. ${row.label}`, width }));
				break;
			case "ok":
				out.push(...wrapTextWithAnsi(statusChip(theme, "ok", row.text), width));
				break;
			case "error":
				out.push(...wrapTextWithAnsi(statusChip(theme, "error", row.text), width));
				break;
			case "text":
				out.push(...wrapTextWithAnsi(theme.fg("body", row.text), width));
				break;
		}
	}
	flushFacts();
	return out;
}

function renderInputWithDesignCursor(input: Input, width: number): string[] {
	const theme = pancodeTheme();
	return input
		.render(width)
		.map((line) =>
			fitRow(
				theme.base(
					"inputText",
					line.startsWith("> ") ? `${theme.fg("selectedOption", `${GLYPH.cursor} `)}${line.slice(2)}` : line,
				),
				width,
			),
		);
}

/** A prompt for a secret: what is typed shows as one dot per character, the way the connection wizard's key field does. */
const MASKED_PROMPT = /\b(?:api key|token|secret|password)\b/iu;

function renderMaskedInput(input: Input, width: number): string[] {
	const theme = pancodeTheme();
	const typed = input.getValue().length;
	const row =
		typed > 0
			? `${theme.fg("selectedOption", `${GLYPH.cursor} `)}${theme.fg("inputText", GLYPH.bullet.repeat(typed))}`
			: `${theme.fg("selectedOption", `${GLYPH.cursor} `)}${theme.fg("annotation", `type or paste; each character shows as ${GLYPH.bullet}`)}`;
	return [fitRow(row, width)];
}

function createAuthDialogController(
	tui: TUI,
	title: string,
	onCancel: () => void,
): {
	box: FocusBox;
	controller: AuthDialogHandle["controller"];
	getHint: (innerWidth: number) => string;
} {
	// Each prompt gets a fresh Input: Input.setValue records undo, so clearing a shared one would let undo in the
	// next prompt restore the key or code just submitted.
	let input = new Input();
	let lines: string[] = [];
	let promptLabel: string | null = null;
	let deviceCodeAction: AuthDeviceCodeAction | null = null;
	let authUrl: string | null = null;
	let authUrlCopyFn: ((text: string) => Promise<boolean | string>) | undefined;
	let actionStatus: string | null = null;
	let actionGeneration = 0;
	let resolver: ((value: string) => void) | undefined;
	let rejecter: ((error: Error) => void) | undefined;
	// The static rows are memoized on the lines, the width and the skin; the
	// input row beneath them is the only thing that changes per keystroke.
	let revision = 0;
	let memo: { key: string; rows: string[] } | null = null;

	const copyViaClipboard = (text: string): Promise<boolean | string> =>
		import("../../engine/clipboard.js")
			.then(({ copyToSystemClipboard }) => copyToSystemClipboard(text, (sequence) => tui.terminal.write(sequence)))
			.catch(() => "Copy failed: clipboard module did not load");

	const deviceCodeHintEntry = (): HintEntry | null => {
		if (!deviceCodeAction) return null;
		const open = deviceCodeAction.openBrowserOnConfirm === true;
		const copy = deviceCodeAction.copyCodeOnConfirm === true;
		if (open && copy) return { key: "Enter", verb: "open browser & copy code", short: "open & copy" };
		if (open) return { key: "Enter", verb: "open browser", short: "open" };
		if (copy) return { key: "Enter", verb: "copy code", short: "copy" };
		return null;
	};

	const setActionStatus = (generation: number, message: string): void => {
		if (generation !== actionGeneration) return;
		actionStatus = sanitizeAuthText(message);
		rebuild();
		tui.requestRender();
	};

	const activateDeviceCode = (action: AuthDeviceCodeAction): void => {
		const generation = ++actionGeneration;
		const open = action.openBrowserOnConfirm === true;
		const copy = action.copyCodeOnConfirm === true;
		setActionStatus(generation, copy ? "Copying code..." : "Opening browser...");
		if (copy) {
			const copyFn = action.copyText ?? copyViaClipboard;
			void copyFn(sanitizeAuthText(action.userCode))
				.then((result) =>
					setActionStatus(generation, result === true ? "Code copied to clipboard" : result || "Copy code manually"),
				)
				.catch(() => setActionStatus(generation, "Copy code manually"));
		}
		if (open) {
			try {
				const openFn = action.openBrowser ?? ((url: string) => void openBrowser(url));
				openFn(sanitizeAuthUrl(action.verificationUri));
			} catch {
				// Launcher failures must not interrupt sign-in.
			}
		}
	};

	let bodyRows = 0;
	const view: Component & { setBodyRows(rows: number): void } = {
		setBodyRows(rows: number): void {
			bodyRows = Math.max(0, Math.floor(rows));
		},
		render(width: number): string[] {
			const key = `${width}|${revision}|${skinEpoch()}`;
			if (memo?.key !== key) {
				const statusRows =
					actionStatus !== null
						? wrapTextWithAnsi(pancodeTheme().fg("annotation", normalizeAuthLine(actionStatus)), Math.max(1, width))
						: [];
				memo = {
					key,
					rows: [titleRow(pancodeTheme(), sanitizeAuthText(title), width), ...renderAuthLines(lines, width), ...statusRows],
				};
			}
			if (promptLabel === null) return memo.rows;
			const field = [
				// The label may carry a default id the operator is meant to read whole.
				...wrapTextWithAnsi(pancodeTheme().fg("inputPlaceholder", normalizeAuthLine(promptLabel)), Math.max(1, width)),
				...(MASKED_PROMPT.test(promptLabel) ? renderMaskedInput(input, width) : renderInputWithDesignCursor(input, width)),
			];
			// The field being typed into is what a short dock keeps: the explanation above it yields its last rows
			// and closes on an ellipsis. At 40x15 the frame cut the field instead, behind `… 2 more rows`.
			const room = bodyRows - field.length;
			if (bodyRows <= 0 || memo.rows.length <= room) return [...memo.rows, ...field];
			if (room <= 0) return field.slice(-Math.max(1, bodyRows));
			const kept = memo.rows.slice(0, room);
			const last = (kept[room - 1] ?? "").replace(/\s+$/u, "");
			kept[room - 1] =
				visibleWidth(last) + 1 + visibleWidth(GLYPH.ellipsis) <= width
					? `${last} ${GLYPH.ellipsis}`
					: truncateToWidth(last, width, GLYPH.ellipsis);
			return [...kept, ...field];
		},
		handleInput: (data) => input.handleInput(data),
		invalidate: () => {
			memo = null;
			input.invalidate();
		},
	};

	/**
	 * Esc by the shared rule: text typed into the key or code field is a layer,
	 * so the first Esc clears it and the sign-in stays open; from an empty field
	 * or a page with no field, Esc cancels the sign-in and nothing is saved.
	 */
	const escapeLayers = (): EscapeLayers => [
		promptLabel !== null &&
			input.getValue().length > 0 && {
				verb: "clear field",
				short: "clear",
				back: () => {
					input.setValue("");
					box.invalidate();
				},
			},
		{
			verb: promptLabel !== null && MASKED_PROMPT.test(promptLabel) ? "cancel, nothing saved" : "cancel sign-in",
			short: "cancel",
			back: cancel,
		},
	];

	const copyAuthUrl = (): void => {
		if (authUrl === null) return;
		const url = authUrl;
		const generation = ++actionGeneration;
		const copyFn = authUrlCopyFn ?? copyViaClipboard;
		setActionStatus(generation, "Copying sign-in URL...");
		void copyFn(url)
			.then((result) =>
				setActionStatus(generation, result === true ? "Sign-in URL copied to clipboard" : result || "Could not copy URL"),
			)
			.catch(() => setActionStatus(generation, "Could not copy URL"));
	};

	const box = new FocusBox(view, {
		onInput: (data) => {
			if (matchesKey(data, "escape")) {
				backOutOneLayer(escapeLayers());
				return;
			}
			if (authUrl !== null && matchesKey(data, "ctrl+x")) {
				copyAuthUrl();
				return;
			}
			if (promptLabel === null && deviceCodeAction !== null && getKeybindings().matches(data, "tui.select.confirm")) {
				const action = deviceCodeAction;
				deviceCodeAction = null;
				activateDeviceCode(action);
				return;
			}
			if (promptLabel) input.handleInput(data);
		},
	});

	const resetInput = (): void => {
		input = new Input();
		input.onSubmit = () => {
			if (!resolver) return;
			const resolve = resolver;
			resolver = undefined;
			rejecter = undefined;
			const value = input.getValue();
			promptLabel = null;
			resetInput();
			rebuild();
			resolve(value);
		};
		input.onEscape = () => {
			cancel();
		};
	};
	resetInput();
	rebuild();

	return {
		box,
		controller: {
			setLines,
			appendLine,
			setDeviceCodeAction,
			setAuthUrl,
			prompt,
			cancel,
			dismiss,
		},
		getHint: (innerWidth) => {
			const entries: HintEntry[] = [];
			if (promptLabel) {
				entries.push({ key: "Enter", verb: "submit" });
			} else {
				const confirmHint = deviceCodeHintEntry();
				if (confirmHint) entries.push(confirmHint);
			}
			if (authUrl !== null) {
				entries.push({ key: "Ctrl+X", verb: "copy URL", short: "copy URL" });
			}
			return buildResponsiveHint(entries, escapeHintEntry(escapeLayers()))(innerWidth);
		},
	};

	function rebuild(): void {
		revision += 1;
		box.invalidate();
	}

	function clearDeviceCodeAction(): void {
		actionGeneration += 1;
		deviceCodeAction = null;
		actionStatus = null;
	}

	function rejectPending(message: string): void {
		clearDeviceCodeAction();
		authUrl = null;
		authUrlCopyFn = undefined;
		if (!rejecter) return;
		const reject = rejecter;
		resolver = undefined;
		rejecter = undefined;
		promptLabel = null;
		resetInput();
		rebuild();
		reject(new Error(message));
	}

	function setLines(nextLines: ReadonlyArray<string>): void {
		lines = [...nextLines];
		rebuild();
	}

	function appendLine(line: string): void {
		lines = [...lines, line];
		rebuild();
	}

	function setDeviceCodeAction(action: AuthDeviceCodeAction | null): void {
		clearDeviceCodeAction();
		if (action && (action.openBrowserOnConfirm === true || action.copyCodeOnConfirm === true)) {
			deviceCodeAction = action;
		}
		rebuild();
	}

	function setAuthUrl(url: string | null, options?: { copyText?: (text: string) => Promise<boolean | string> }): void {
		const cleaned = url ? sanitizeAuthUrl(url) : "";
		authUrl = cleaned.length > 0 ? cleaned : null;
		authUrlCopyFn = authUrl !== null ? options?.copyText : undefined;
		if (authUrl === null && deviceCodeAction === null) {
			actionGeneration += 1;
			actionStatus = null;
		}
		rebuild();
	}

	function prompt(label: string): Promise<string> {
		clearDeviceCodeAction();
		promptLabel = label;
		resetInput();
		rebuild();
		return new Promise((resolve, reject) => {
			resolver = resolve;
			rejecter = reject;
		});
	}

	function cancel(): void {
		rejectPending("cancelled");
		onCancel();
	}

	function dismiss(): void {
		rejectPending("dismissed");
	}
}

export function openAuthDialog(tui: TUI, title: string, onCancel: () => void): AuthDialogHandle {
	const { box, controller, getHint } = createAuthDialogController(tui, title, onCancel);
	const handle = showPancodeOverlayFrame(tui, box, {
		anchor: "center",
		width: AUTH_DIALOG_WIDTH,
		markerId: "auth",
		title: "Authentication",
		footerHint: getHint,
	});
	return {
		handle,
		controller,
	};
}
