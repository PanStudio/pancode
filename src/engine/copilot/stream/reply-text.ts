// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Reading a Copilot reply: the narration carried in reasoning blocks, and the Harmony tool-channel markers a
 * model can leak into its text, which a step holds back until they are known to be prose.
 */

/**
 * The first length-delimited field `field` of a protobuf message, or undefined. Only the wire types a signature
 * header uses are walked; anything else ends the search.
 */
function protoField(bytes: Uint8Array, field: number): Uint8Array | undefined {
	let at = 0;
	const varint = (): number | undefined => {
		let value = 0;
		for (let shift = 0; shift < 35 && at < bytes.length; shift += 7) {
			const byte = bytes[at++] as number;
			value += (byte & 0x7f) * 2 ** shift;
			if ((byte & 0x80) === 0) return value;
		}
		return undefined;
	};
	while (at < bytes.length) {
		const tag = varint();
		if (tag === undefined) return undefined;
		const wire = tag % 8;
		if (wire === 0) {
			if (varint() === undefined) return undefined;
		} else if (wire === 1) at += 8;
		else if (wire === 5) at += 4;
		else if (wire === 2) {
			const length = varint();
			if (length === undefined || at + length > bytes.length) return undefined;
			if (Math.floor(tag / 8) === field) return bytes.subarray(at, at + length);
			at += length;
		} else return undefined;
	}
	return undefined;
}

/**
 * The prose of a message's narration blocks, in order. An Anthropic thinking block's signature carries its kind
 * at fields 2, 1, 8 (`thinking` or `narration`), which is how Claude Code itself tells narration from thinking.
 */
export function narrationOf(reasoningBlocks: unknown): string[] {
	if (typeof reasoningBlocks !== "object" || reasoningBlocks === null) return [];
	const { provider, blocks } = reasoningBlocks as { provider?: unknown; blocks?: unknown };
	if (provider !== "anthropic-messages" || !Array.isArray(blocks)) return [];
	const said: string[] = [];
	for (const block of blocks) {
		if (typeof block !== "object" || block === null) continue;
		const { type, thinking, signature } = block as { type?: unknown; thinking?: unknown; signature?: unknown };
		if (type !== "thinking" || typeof thinking !== "string" || thinking.trim().length === 0) continue;
		if (typeof signature !== "string") continue;
		const outer = protoField(Buffer.from(signature, "base64"), 2);
		const header = outer && protoField(outer, 1);
		const kind = header && protoField(header, 8);
		if (kind && Buffer.from(kind).toString("utf8") === "narration") said.push(thinking);
	}
	return said;
}

/** The recipient clause of a Harmony tool call: `to=functions.<name>`. */
const TOOL_CHANNEL_PREFIX = "to=functions.";
/** That clause at the start of the text or after whitespace, with the whitespace before it, naming one tool. */
const TOOL_CHANNEL_MARKER = /\s*(?:^|(?<=\s))to=functions\.([A-Za-z_][\w-]*)/gu;
const TOOL_NAME_CHAR = /[\w-]/u;
/**
 * What makes the clause a call rather than prose that quotes it (M-52): after the name, `, commentary` (the wave-61
 * frame), a Harmony special token, or a JSON argument object, optionally behind channel and constraint words.
 */
const TOOL_CALL_SHAPE = /^\s*(?:,\s*commentary\b|(?:(?:commentary|json|code)\s*)*(?:<\||\{))/u;
const TOOL_CALL_WORDS = ["commentary", "json", "code"];
/** How far past the name the text is held while it could still take the call shape. */
const TOOL_CALL_SHAPE_HOLD = 32;

/** Whether the text after a marker's name is a call, prose, or still too short to say. */
function toolCallShape(tail: string, final: boolean): "call" | "prose" | "undecided" {
	if (TOOL_CALL_SHAPE.test(tail)) return "call";
	if (final || tail.length > TOOL_CALL_SHAPE_HOLD) return "prose";
	const rest = tail.trimStart();
	const comma = /^,\s*/u.exec(rest);
	if (comma !== null) return "commentary".startsWith(rest.slice(comma[0].length)) ? "undecided" : "prose";
	const word = rest.replace(/^(?:(?:commentary|json|code)\s*)*/u, "");
	if (word === "" || word === "<" || TOOL_CALL_WORDS.some((candidate) => candidate.startsWith(word))) return "undecided";
	return "prose";
}

/**
 * The first channel marker naming a declared tool in `text` from `from`: a call to drop, or one the text has not yet
 * shown to be a call or prose, which is held. A name the text has not finished is undecided until the text is final.
 */
export function toolChannelMarker(
	text: string,
	from: number,
	declared: ReadonlySet<string>,
	final: boolean,
): { at: number; tool: string; call: boolean } | null {
	TOOL_CHANNEL_MARKER.lastIndex = from;
	for (let match = TOOL_CHANNEL_MARKER.exec(text); match !== null; match = TOOL_CHANNEL_MARKER.exec(text)) {
		const tool = match[1] as string;
		const end = match.index + match[0].length;
		if (end === text.length && !final) return { at: match.index, tool, call: false };
		if (!declared.has(tool)) continue;
		const shape = toolCallShape(text.slice(end), final);
		if (shape !== "prose") return { at: match.index, tool, call: shape === "call" };
	}
	return null;
}

/**
 * How much of `text` past `from` can be shown before more arrives: a trailing word that could still grow into a
 * channel marker is held, with the whitespace before it, and so is trailing whitespace a marker may follow.
 */
export function shownUntil(text: string, from: number): number {
	let wordStart = text.length;
	while (wordStart > 0 && !/\s/u.test(text[wordStart - 1] as string)) wordStart -= 1;
	const word = text.slice(wordStart);
	const name = word.slice(TOOL_CHANNEL_PREFIX.length);
	const partial =
		TOOL_CHANNEL_PREFIX.startsWith(word) ||
		(word.startsWith(TOOL_CHANNEL_PREFIX) && [...name].every((char) => TOOL_NAME_CHAR.test(char)));
	// A word that began before `from` was already shown in part, so it is no marker's start.
	let at = partial && wordStart >= from ? wordStart : text.length;
	while (at > from && /\s/u.test(text[at - 1] as string)) at -= 1;
	return at;
}
