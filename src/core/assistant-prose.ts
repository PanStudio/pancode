// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanCode's authored prose uses words, not decorative emoji. This projection is
 * deliberately separate from terminal sanitization: user input, tool evidence,
 * scientific symbols, code, quoted sources and structured payloads retain their
 * literal contents. The prompt teaches the policy; this catches model leakage.
 */
const GRAPHEMES = new Intl.Segmenter("en", { granularity: "grapheme" });
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}|[0-9#*]\uFE0F?\u20E3/u;
// Technical text arrows, copyright/trademark symbols and the check and cross a
// test runner prints also belong to the Unicode emoji inventory. Preserve their
// ordinary text presentation: dropping one left `all ✔)` reading `all )`.
const TEXT_SYMBOL = /^[©®™\u2190-\u21FF\u2714\u2716]\uFE0E?$/u;
const UNICODE_WHITESPACE = /^\s+$/u;

function isAsciiText(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		if (value.charCodeAt(index) >= 0x80) return false;
	}
	return true;
}

function isAsciiWhitespaceCode(code: number): boolean {
	return code === 32 || (code >= 9 && code <= 13);
}

function isWhitespaceGrapheme(grapheme: string): boolean {
	if (grapheme.length === 1) {
		const code = grapheme.charCodeAt(0);
		return code < 0x80 ? isAsciiWhitespaceCode(code) : UNICODE_WHITESPACE.test(grapheme);
	}
	if (grapheme === "\r\n") return true;
	return UNICODE_WHITESPACE.test(grapheme);
}

function isJsonArrayStartCode(code: number): boolean {
	return (
		code === 34 || // "
		code === 123 || // {
		code === 91 || // [
		code === 93 || // ]
		code === 45 || // -
		code === 116 || // t
		code === 102 || // f
		code === 110 || // n
		(code >= 48 && code <= 57) // 0-9
	);
}

/** Suffix state machine for `http://` and `https://` without per-character string allocation. */
function advanceUrlState(state: number, code: number): number {
	switch (state) {
		case 1:
			if (code === 116) return 2; // ht
			break;
		case 2:
			if (code === 116) return 3; // htt
			break;
		case 3:
			if (code === 112) return 4; // http
			break;
		case 4:
			if (code === 115) return 5; // https
			if (code === 58) return 6; // http:
			break;
		case 5:
			if (code === 58) return 6; // https:
			break;
		case 6:
			if (code === 47) return 7; // http:/ or https:/
			break;
		case 7:
			if (code === 47) return 8; // matched http:// or https://
			break;
	}
	return code === 104 ? 1 : 0; // 'h'
}

interface AssistantProseFilter {
	push(chunk: string): string;
	flush(): string;
	peek(): string;
}

/** Incremental Markdown-aware policy. Only one unfinished grapheme is held. */
export function createAssistantProseFilter(): AssistantProseFilter {
	let pending = "";
	let firstContent = true;
	let structured = false;
	let arrayCandidate = false;
	let leading = true;
	let indent = 0;
	let quoted = false;
	let indentedCode = false;
	let fence: { mark: string; count: number } | undefined;
	let inlineTicks = 0;
	let run: { mark: string; count: number; atStart: boolean } | undefined;
	let linkDepth = 0;
	let angleLiteral = false;
	let escaped = false;
	let previous = "";
	let previousOutput = "";
	let omitSpace = false;
	let urlState = 0;
	let url = false;

	const finishRun = () => {
		if (!run) return;
		if (fence) {
			if (run.atStart && run.mark === fence.mark && run.count >= fence.count) fence = undefined;
		} else if (!quoted && !indentedCode) {
			if (inlineTicks === 0 && run.atStart && run.count >= 3) fence = { mark: run.mark, count: run.count };
			else if (run.mark === "`") {
				if (inlineTicks === 0) inlineTicks = run.count;
				else if (inlineTicks === run.count) inlineTicks = 0;
			}
		}
		run = undefined;
	};
	const project = (grapheme: string): string => {
		const singleAscii = grapheme.length === 1 && grapheme.charCodeAt(0) < 0x80;
		const code = singleAscii ? grapheme.charCodeAt(0) : -1;
		const whitespace = singleAscii ? isAsciiWhitespaceCode(code) : isWhitespaceGrapheme(grapheme);
		if (run?.mark !== grapheme) finishRun();
		if (firstContent && !whitespace) {
			// JSON contracts are data. Their prose fields can be projected by a
			// presentation consumer without modifying the sealed payload.
			structured = code === 123; // {
			arrayCandidate = code === 91; // [
			firstContent = false;
		} else if (arrayCandidate && !whitespace) {
			structured = singleAscii && isJsonArrayStartCode(code);
			arrayCandidate = false;
		}
		const atStart = leading && indent <= 3;
		if (code === 10 || grapheme === "\r\n") {
			leading = true;
			indent = 0;
			quoted = false;
			indentedCode = false;
			omitSpace = false;
		} else if (leading && (code === 32 || code === 9)) {
			indent += code === 9 ? 4 : 1;
			indentedCode = indent >= 4;
		} else {
			if (atStart && code === 62) quoted = true; // >
			leading = false;
		}
		if (!escaped && (code === 96 || code === 126)) {
			// ` or ~
			if (run) run.count += 1;
			else run = { mark: grapheme, count: 1, atStart };
		}
		if (!escaped && previous === "]" && code === 40) linkDepth = 1;
		else if (linkDepth > 0 && !escaped) {
			if (code === 40) linkDepth += 1;
			else if (code === 41) linkDepth -= 1;
		}
		if (whitespace) {
			urlState = 0;
			url = false;
			angleLiteral = false;
		} else if (!url) {
			if (singleAscii) {
				urlState = advanceUrlState(urlState, code);
			} else {
				// A UAX #29 Prepend character (e.g. U+0600) merges with a following ASCII letter into one grapheme,
				// so step through every code unit to match the original `(word + grapheme).slice(-8)` suffix check.
				for (let index = 0; index < grapheme.length; index += 1) {
					urlState = advanceUrlState(urlState, grapheme.charCodeAt(index));
				}
			}
			if (urlState === 8) {
				url = true;
				urlState = 0;
			}
		}
		if (!escaped && code === 60) angleLiteral = true; // <
		const literal =
			structured ||
			fence !== undefined ||
			inlineTicks > 0 ||
			quoted ||
			indentedCode ||
			linkDepth > 0 ||
			angleLiteral ||
			url;
		// A lone ASCII code unit or CRLF cannot match EMOJI (keycaps require combining U+20E3).
		const isEmoji =
			!literal && !singleAscii && grapheme !== "\r\n" && EMOJI.test(grapheme) && !TEXT_SYMBOL.test(grapheme);
		let output = grapheme;
		if (isEmoji) {
			output = "";
			omitSpace = previousOutput === "" || previousOutput === " " || previousOutput === "\t";
		} else if (omitSpace && code === 32) {
			output = "";
			omitSpace = false;
		} else if (!whitespace) omitSpace = false;
		if (code === 62) angleLiteral = false; // >
		escaped = code === 92 && !escaped; // \
		previous = grapheme;
		if (output) previousOutput = output;
		return output;
	};
	return {
		push(chunk) {
			if (!chunk) return "";
			const source = pending + chunk;
			pending = "";
			// ASCII has only the CRLF grapheme pair; avoid ICU and its per-character objects (#428).
			if (isAsciiText(source)) {
				let output = "";
				let runStart = 0;
				let dropped = false;
				for (let index = 0; index < source.length; index += 1) {
					const end = source.charCodeAt(index) === 13 && source.charCodeAt(index + 1) === 10 ? index + 2 : index + 1;
					const segment = source.slice(index, end);
					if (end === source.length) {
						if (dropped) {
							if (index > runStart) output += source.slice(runStart, index);
						} else {
							output = source.slice(0, index);
						}
						pending = segment;
						break;
					}
					const projected = project(segment);
					if (projected !== segment) {
						if (!dropped) {
							output = source.slice(0, index);
							dropped = true;
						} else if (index > runStart) {
							output += source.slice(runStart, index);
						}
						output += projected;
						runStart = end;
					}
					index = end - 1;
				}
				return output;
			}
			let output = "";
			for (const { segment } of GRAPHEMES.segment(source)) {
				if (pending) output += project(pending);
				pending = segment;
			}
			return output;
		},
		flush() {
			const result = pending ? project(pending) : "";
			pending = "";
			finishRun();
			return result;
		},
		peek() {
			if (!pending) return "";
			// A complete worker preview includes the held grapheme without closing its parser (#428).
			const saved = {
				firstContent,
				structured,
				arrayCandidate,
				leading,
				indent,
				quoted,
				indentedCode,
				fence,
				inlineTicks,
				run: run ? { ...run } : undefined,
				linkDepth,
				angleLiteral,
				escaped,
				previous,
				previousOutput,
				omitSpace,
				urlState,
				url,
			};
			const result = project(pending);
			({
				firstContent,
				structured,
				arrayCandidate,
				leading,
				indent,
				quoted,
				indentedCode,
				fence,
				inlineTicks,
				run,
				linkDepth,
				angleLiteral,
				escaped,
				previous,
				previousOutput,
				omitSpace,
				urlState,
				url,
			} = saved);
			return result;
		},
	};
}

export function sanitizeAssistantProse(text: string): string {
	const filter = createAssistantProseFilter();
	return filter.push(text) + filter.flush();
}

/** A render cache that processes only appended text; rewrites restart the parser. */
export class AssistantProseProjection {
	private source = "";
	private text = "";
	private filter = createAssistantProseFilter();
	private finalized = false;

	project(source: string, finalized = true, includePending = false): string {
		if (source === this.source && finalized === this.finalized)
			return this.text + (!finalized && includePending ? this.filter.peek() : "");
		if (this.finalized || !source.startsWith(this.source)) {
			this.source = "";
			this.text = "";
			this.filter = createAssistantProseFilter();
		}
		this.text += this.filter.push(source.slice(this.source.length));
		if (finalized) this.text += this.filter.flush();
		this.source = source;
		this.finalized = finalized;
		return this.text + (!finalized && includePending ? this.filter.peek() : "");
	}

	/** The projected text so far, without the held grapheme. */
	get projected(): string {
		return this.text;
	}

	/**
	 * `project(source, finalized)` for a source the caller knows is the last one
	 * with `delta` appended, without reading either: comparing a long streamed
	 * reply with its previous self cost a pass over the whole reply per frame
	 * (#428). Returns the projected text this added, or null when the last
	 * projection was finalized, which only a full `project` can restart.
	 */
	append(source: string, delta: string, finalized = true): string | null {
		if (this.finalized) return null;
		let added = this.filter.push(delta);
		if (finalized) added += this.filter.flush();
		this.text += added;
		this.source = source;
		this.finalized = finalized;
		return added;
	}
}
