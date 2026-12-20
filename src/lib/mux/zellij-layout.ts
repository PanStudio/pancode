// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded KDL reader and single-pane layout writer for Zellij 0.40+
 * (`action dump-layout` and `action new-tab --layout`), plus opaque 128-bit
 * nonce + base64url ownership marker encoding/decoding.
 */

import path from "node:path";

const MAX_KDL_BYTES = 512 * 1024;
const MAX_KDL_DEPTH = 32;
const MAX_KDL_NODES = 4_096;

const NONCE_RE = /^[0-9a-f]{32}$/u;
const DECIMAL_RE = /^\d+$/u;
const TAB_MARKER_RE = /^(.*?)(?:\s+)?\[pc:([0-9a-f]{32})\]$/u;
const PANE_MARKER_RE = /^pc-mux-p:([rs]):([0-9a-f]{32}):([A-Za-z0-9_-]*)$/u;

const IGNORED_LAYOUT_CHILDREN: ReadonlySet<string> = new Set([
	"default_tab_template",
	"tab_template",
	"pane_template",
	"new_tab_template",
	"swap_tiled_layout",
	"swap_floating_layout",
	"keybinds",
	"themes",
	"ui",
]);

type KdlValue = string | number | boolean | null;

interface KdlNode {
	readonly name: string;
	readonly args: KdlValue[];
	readonly props: Record<string, KdlValue>;
	readonly children: KdlNode[];
}

export interface ParsedZellijPane {
	readonly name: string;
	readonly focus: boolean;
	readonly cwd: string;
	readonly command?: string;
	readonly args?: ReadonlyArray<string>;
	readonly nativeId?: string;
	readonly floating: boolean;
}

export interface ParsedZellijTab {
	readonly name: string;
	readonly focus: boolean;
	readonly cwd: string;
	readonly nativeId?: string;
	readonly panes: ReadonlyArray<ParsedZellijPane>;
}

export interface ParsedZellijLayout {
	readonly tabs: ReadonlyArray<ParsedZellijTab>;
}

export interface DecodedZellijPaneMarker {
	readonly role: "r" | "s";
	readonly nonce: string;
	readonly tag: string | undefined;
}

export interface DecodedZellijTabMarker {
	readonly displayTitle: string;
	readonly nonce: string;
}

export function encodeZellijTabName(displayTitle: string, nonce: string): string {
	const trimmed = displayTitle.trim();
	return trimmed.length > 0 ? `${trimmed} [pc:${nonce}]` : `[pc:${nonce}]`;
}

export function decodeZellijTabMarker(rawName: string): DecodedZellijTabMarker | null {
	const match = TAB_MARKER_RE.exec(rawName);
	if (match === null) return null;
	const displayTitle = (match[1] ?? "").trim();
	const nonce = match[2];
	if (nonce === undefined || !NONCE_RE.test(nonce)) return null;
	return { displayTitle, nonce };
}

export function encodeZellijPaneMarker(role: "r" | "s", nonce: string, tag: string | undefined): string {
	const encodedTag = tag !== undefined && tag.length > 0 ? Buffer.from(tag, "utf8").toString("base64url") : "";
	return `pc-mux-p:${role}:${nonce}:${encodedTag}`;
}

export function decodeZellijPaneMarker(rawName: string): DecodedZellijPaneMarker | null {
	const match = PANE_MARKER_RE.exec(rawName);
	if (match === null) return null;
	const role = match[1];
	const nonce = match[2];
	const encodedTag = match[3] ?? "";
	if ((role !== "r" && role !== "s") || nonce === undefined || !NONCE_RE.test(nonce)) return null;
	let tag: string | undefined;
	if (encodedTag.length > 0) {
		try {
			const decoded = Buffer.from(encodedTag, "base64url").toString("utf8");
			if (/\p{Cc}/u.test(decoded)) return null;
			tag = decoded;
		} catch {
			return null;
		}
	}
	return { role, nonce, tag };
}

/** Escapes one KDL v1 double-quoted string literal. */
function kdlEscapeString(value: string): string {
	let out = '"';
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code === 0x22) out += '\\"';
		else if (code === 0x5c) out += "\\\\";
		else if (code === 0x0a) out += "\\n";
		else if (code === 0x0d) out += "\\r";
		else if (code === 0x09) out += "\\t";
		else if (code === 0x08) out += "\\b";
		else if (code === 0x0c) out += "\\f";
		else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
			out += `\\u{${code.toString(16)}}`;
		} else {
			out += value[i] ?? "";
		}
	}
	out += '"';
	return out;
}

export interface ZellijSinglePaneLayoutSpec {
	readonly name: string;
	readonly command: string;
	readonly args: ReadonlyArray<string>;
	readonly cwd?: string;
}

/** Builds a private single-pane Zellij KDL layout file with each string escaped individually. */
export function buildZellijSinglePaneLayout(spec: ZellijSinglePaneLayoutSpec): string {
	const attrs = [`name=${kdlEscapeString(spec.name)}`, `command=${kdlEscapeString(spec.command)}`];
	if (spec.cwd !== undefined && spec.cwd.length > 0) attrs.push(`cwd=${kdlEscapeString(spec.cwd)}`);
	attrs.push("close_on_exit=true");
	if (spec.args.length === 0) {
		return `layout { pane ${attrs.join(" ")}; }\n`;
	}
	const escapedArgs = spec.args.map(kdlEscapeString).join(" ");
	return `layout { pane ${attrs.join(" ")} { args ${escapedArgs}; }; }\n`;
}

class KdlParseError extends Error {}

class KdlParser {
	private pos = 0;
	private nodeCount = 0;

	constructor(private readonly src: string) {}

	parseDocument(): KdlNode[] {
		const nodes = this.parseNodes(0, false);
		this.skipWsAndNewlines();
		if (this.pos < this.src.length) {
			throw new KdlParseError(`unexpected trailing token at offset ${this.pos}`);
		}
		return nodes;
	}

	private parseNodes(depth: number, stopAtBrace: boolean): KdlNode[] {
		if (depth > MAX_KDL_DEPTH) throw new KdlParseError(`KDL nesting exceeded ${MAX_KDL_DEPTH} levels`);
		const nodes: KdlNode[] = [];
		while (this.pos < this.src.length) {
			this.skipWsAndNewlines();
			if (this.pos >= this.src.length) break;
			const ch = this.src[this.pos];
			if (ch === "}") {
				if (!stopAtBrace) throw new KdlParseError(`unexpected '}' at offset ${this.pos}`);
				break;
			}
			if (ch === ";") {
				this.pos += 1;
				continue;
			}
			// Slashdash comment: /- <node>
			const slashdashed = this.consumeSlashdash();
			const node = this.parseNode(depth);
			if (!slashdashed) nodes.push(node);
		}
		return nodes;
	}

	private parseNode(depth: number): KdlNode {
		this.nodeCount += 1;
		if (this.nodeCount > MAX_KDL_NODES) throw new KdlParseError(`KDL node count exceeded ${MAX_KDL_NODES}`);
		this.skipOptionalTypeAnnotation();
		const name = this.readIdentifierOrString();
		const args: KdlValue[] = [];
		const props: Record<string, KdlValue> = {};
		let children: KdlNode[] = [];
		let sawChildren = false;

		while (this.pos < this.src.length) {
			this.skipHorizontalWs();
			if (this.pos >= this.src.length) break;
			const ch = this.src[this.pos];
			if (ch === "\n" || ch === "\r") {
				this.consumeNewline();
				break;
			}
			if (ch === ";") {
				this.pos += 1;
				break;
			}
			if (ch === "}") break;
			if (ch === "\\") {
				this.consumeLineContinuation();
				continue;
			}
			if (ch === "/" && this.src[this.pos + 1] === "/") {
				this.skipLineComment();
				continue;
			}
			if (ch === "/" && this.src[this.pos + 1] === "*") {
				this.skipBlockComment();
				continue;
			}
			if (ch === "/" && this.src[this.pos + 1] === "-") {
				this.pos += 2;
				this.skipWsAndNewlines();
				if (this.src[this.pos] === "{") {
					this.pos += 1;
					this.parseNodes(depth + 1, true);
					this.expectChar("}");
				} else {
					this.readArgOrProp();
				}
				continue;
			}
			if (ch === "{") {
				if (sawChildren) throw new KdlParseError(`duplicate child block on node '${name}'`);
				sawChildren = true;
				this.pos += 1;
				children = this.parseNodes(depth + 1, true);
				this.expectChar("}");
				continue;
			}
			if (sawChildren) throw new KdlParseError(`unexpected token after child block on node '${name}'`);
			const entry = this.readArgOrProp();
			if (entry.key !== undefined) props[entry.key] = entry.value;
			else args.push(entry.value);
		}
		return { name, args, props, children };
	}

	private readArgOrProp(): { readonly key?: string; readonly value: KdlValue } {
		this.skipOptionalTypeAnnotation();
		const saved = this.pos;
		const ch = this.src[this.pos];
		if (ch === '"' || (ch === "r" && (this.src[this.pos + 1] === '"' || this.src[this.pos + 1] === "#"))) {
			const text = ch === '"' ? this.readQuotedString() : this.readRawString();
			if (this.src[this.pos] === "=") {
				this.pos += 1;
				this.skipOptionalTypeAnnotation();
				return { key: text, value: this.readValue() };
			}
			return { value: text };
		}
		const ident = this.readBareToken();
		if (this.src[this.pos] === "=") {
			this.pos += 1;
			this.skipOptionalTypeAnnotation();
			return { key: ident, value: this.readValue() };
		}
		this.pos = saved;
		return { value: this.readValue() };
	}

	private readValue(): KdlValue {
		const ch = this.src[this.pos];
		if (ch === '"') return this.readQuotedString();
		if (ch === "r" && (this.src[this.pos + 1] === '"' || this.src[this.pos + 1] === "#")) return this.readRawString();
		const token = this.readBareToken();
		if (token === "true") return true;
		if (token === "false") return false;
		if (token === "null") return null;
		const cleaned = token.replaceAll("_", "");
		if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(cleaned)) {
			const num = Number(cleaned);
			if (Number.isFinite(num)) return num;
		}
		return token;
	}

	private readIdentifierOrString(): string {
		const ch = this.src[this.pos];
		if (ch === '"') return this.readQuotedString();
		if (ch === "r" && (this.src[this.pos + 1] === '"' || this.src[this.pos + 1] === "#")) return this.readRawString();
		return this.readBareToken();
	}

	private readBareToken(): string {
		const start = this.pos;
		while (this.pos < this.src.length) {
			const ch = this.src[this.pos];
			if (
				ch === undefined ||
				ch === " " ||
				ch === "\t" ||
				ch === "\n" ||
				ch === "\r" ||
				ch === ";" ||
				ch === "{" ||
				ch === "}" ||
				ch === "(" ||
				ch === ")" ||
				ch === "=" ||
				ch === '"' ||
				ch === "\\"
			) {
				break;
			}
			if (ch === "/" && (this.src[this.pos + 1] === "/" || this.src[this.pos + 1] === "*")) break;
			this.pos += 1;
		}
		if (this.pos === start) throw new KdlParseError(`expected token at offset ${this.pos}`);
		return this.src.slice(start, this.pos);
	}

	private readQuotedString(): string {
		this.expectChar('"');
		let out = "";
		while (this.pos < this.src.length) {
			const ch = this.src[this.pos];
			this.pos += 1;
			if (ch === '"') return out;
			if (ch !== "\\") {
				out += ch ?? "";
				continue;
			}
			if (this.pos >= this.src.length) throw new KdlParseError("unterminated escape sequence");
			const esc = this.src[this.pos];
			this.pos += 1;
			if (esc === '"') out += '"';
			else if (esc === "\\") out += "\\";
			else if (esc === "/") out += "/";
			else if (esc === "n") out += "\n";
			else if (esc === "r") out += "\r";
			else if (esc === "t") out += "\t";
			else if (esc === "b") out += "\b";
			else if (esc === "f") out += "\f";
			else if (esc === "u") {
				this.expectChar("{");
				const hexStart = this.pos;
				while (this.pos < this.src.length && this.src[this.pos] !== "}") this.pos += 1;
				const hex = this.src.slice(hexStart, this.pos);
				this.expectChar("}");
				if (!/^[0-9a-fA-F]{1,6}$/u.test(hex)) throw new KdlParseError(`invalid unicode escape '\\u{${hex}}'`);
				const cp = Number.parseInt(hex, 16);
				if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
					throw new KdlParseError(`out-of-range unicode escape '\\u{${hex}}'`);
				}
				out += String.fromCodePoint(cp);
			} else {
				throw new KdlParseError(`unsupported KDL escape '\\${String(esc)}'`);
			}
		}
		throw new KdlParseError("unterminated quoted string");
	}

	private readRawString(): string {
		this.expectChar("r");
		let hashes = 0;
		while (this.src[this.pos] === "#") {
			hashes += 1;
			this.pos += 1;
		}
		this.expectChar('"');
		const closing = `"${"#".repeat(hashes)}`;
		const end = this.src.indexOf(closing, this.pos);
		if (end < 0) throw new KdlParseError("unterminated raw string");
		const content = this.src.slice(this.pos, end);
		this.pos = end + closing.length;
		return content;
	}

	private skipOptionalTypeAnnotation(): void {
		if (this.src[this.pos] !== "(") return;
		this.pos += 1;
		while (this.pos < this.src.length && this.src[this.pos] !== ")") this.pos += 1;
		this.expectChar(")");
	}

	private consumeSlashdash(): boolean {
		if (this.src[this.pos] !== "/" || this.src[this.pos + 1] !== "-") return false;
		this.pos += 2;
		this.skipWsAndNewlines();
		return true;
	}

	private consumeLineContinuation(): void {
		this.expectChar("\\");
		this.skipHorizontalWs();
		if (this.src[this.pos] === "/" && this.src[this.pos + 1] === "/") this.skipLineComment();
		if (this.src[this.pos] !== "\n" && this.src[this.pos] !== "\r") {
			throw new KdlParseError(`invalid line continuation at offset ${this.pos}`);
		}
		this.consumeNewline();
	}

	private consumeNewline(): void {
		if (this.src[this.pos] === "\r" && this.src[this.pos + 1] === "\n") this.pos += 2;
		else if (this.src[this.pos] === "\n" || this.src[this.pos] === "\r") this.pos += 1;
	}

	private skipHorizontalWs(): void {
		while (this.pos < this.src.length) {
			const ch = this.src[this.pos];
			if (ch === " " || ch === "\t" || ch === "\uFEFF") {
				this.pos += 1;
			} else if (ch === "/" && this.src[this.pos + 1] === "*") {
				this.skipBlockComment();
			} else {
				break;
			}
		}
	}

	private skipWsAndNewlines(): void {
		while (this.pos < this.src.length) {
			const ch = this.src[this.pos];
			if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\uFEFF") {
				this.pos += 1;
			} else if (ch === "/" && this.src[this.pos + 1] === "/") {
				this.skipLineComment();
			} else if (ch === "/" && this.src[this.pos + 1] === "*") {
				this.skipBlockComment();
			} else {
				break;
			}
		}
	}

	private skipLineComment(): void {
		this.pos += 2;
		while (this.pos < this.src.length && this.src[this.pos] !== "\n" && this.src[this.pos] !== "\r") {
			this.pos += 1;
		}
	}

	private skipBlockComment(): void {
		this.pos += 2;
		let depth = 1;
		while (this.pos < this.src.length && depth > 0) {
			if (this.src[this.pos] === "/" && this.src[this.pos + 1] === "*") {
				depth += 1;
				this.pos += 2;
			} else if (this.src[this.pos] === "*" && this.src[this.pos + 1] === "/") {
				depth -= 1;
				this.pos += 2;
			} else {
				this.pos += 1;
			}
		}
		if (depth !== 0) throw new KdlParseError("unterminated block comment");
	}

	private expectChar(expected: string): void {
		if (this.src[this.pos] !== expected) {
			throw new KdlParseError(`expected '${expected}' at offset ${this.pos}`);
		}
		this.pos += 1;
	}
}

function stringProp(node: KdlNode, key: string): string | undefined {
	const value = node.props[key];
	return typeof value === "string" ? value : undefined;
}

function nativeIdOf(node: KdlNode, keys: ReadonlyArray<string>): string | undefined {
	for (const key of keys) {
		const raw = node.props[key];
		if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return String(raw);
		if (typeof raw === "string" && DECIMAL_RE.test(raw)) return raw;
	}
	return undefined;
}

function resolveInheritedCwd(parentCwd: string, rawCwd: string | undefined): string {
	if (rawCwd === undefined || rawCwd.length === 0) return parentCwd;
	if (path.isAbsolute(rawCwd)) return rawCwd;
	return parentCwd.length > 0 && path.isAbsolute(parentCwd) ? path.resolve(parentCwd, rawCwd) : rawCwd;
}

function isPluginPane(node: KdlNode): boolean {
	if (node.props.plugin !== undefined) return true;
	return node.children.some((child) => child.name === "plugin");
}

function extractPaneLeaves(
	nodes: ReadonlyArray<KdlNode>,
	parentCwd: string,
	floating: boolean,
	out: ParsedZellijPane[],
): void {
	for (const node of nodes) {
		if (node.name === "floating_panes") {
			extractPaneLeaves(node.children, parentCwd, true, out);
			continue;
		}
		if (node.name !== "pane") continue;
		if (isPluginPane(node)) continue;
		const cwd = resolveInheritedCwd(parentCwd, stringProp(node, "cwd"));
		const childPanes = node.children.filter((child) => child.name === "pane" || child.name === "floating_panes");
		if (childPanes.length > 0) {
			extractPaneLeaves(childPanes, cwd, floating, out);
			continue;
		}
		const name = stringProp(node, "name") ?? "";
		const command = stringProp(node, "command");
		const argsNode = node.children.find((child) => child.name === "args");
		const args =
			argsNode !== undefined ? argsNode.args.map((item) => (typeof item === "string" ? item : String(item))) : undefined;
		const nativeId = nativeIdOf(node, ["pane_id", "id"]);
		out.push({
			name,
			focus: node.props.focus === true,
			cwd,
			...(command !== undefined ? { command } : {}),
			...(args !== undefined ? { args } : {}),
			...(nativeId !== undefined ? { nativeId } : {}),
			floating,
		});
	}
}

/**
 * Parses `zellij action dump-layout` KDL output under strict byte, depth, and
 * node ceilings, returning tabs and non-plugin leaf panes in layout order.
 */
export function parseZellijLayout(
	raw: string,
): { readonly ok: true; readonly layout: ParsedZellijLayout } | { readonly ok: false; readonly error: string } {
	if (raw.includes("\0")) return { ok: false, error: "zellij dump-layout contains NUL bytes" };
	if (Buffer.byteLength(raw, "utf8") > MAX_KDL_BYTES) {
		return { ok: false, error: `zellij dump-layout exceeded ${MAX_KDL_BYTES} bytes` };
	}
	let topNodes: KdlNode[];
	try {
		topNodes = new KdlParser(raw).parseDocument();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `failed to parse zellij layout KDL: ${message}` };
	}
	const layoutNodes = topNodes.filter((node) => node.name === "layout");
	if (layoutNodes.length !== 1 || layoutNodes[0] === undefined) {
		return { ok: false, error: "zellij dump-layout must contain exactly one layout root node" };
	}
	const root = layoutNodes[0];
	const layoutCwdNode = root.children.find((child) => child.name === "cwd");
	const layoutCwd = typeof layoutCwdNode?.args[0] === "string" ? layoutCwdNode.args[0] : (stringProp(root, "cwd") ?? "");

	const tabs: ParsedZellijTab[] = [];
	for (const child of root.children) {
		if (child.name === "cwd" || IGNORED_LAYOUT_CHILDREN.has(child.name)) continue;
		if (child.name !== "tab") {
			return { ok: false, error: `unsupported top-level zellij layout node '${child.name}'` };
		}
		const tabCwdNode = child.children.find((node) => node.name === "cwd");
		const tabCwdRaw = typeof tabCwdNode?.args[0] === "string" ? tabCwdNode.args[0] : stringProp(child, "cwd");
		const tabCwd = resolveInheritedCwd(layoutCwd, tabCwdRaw);
		const panes: ParsedZellijPane[] = [];
		extractPaneLeaves(child.children, tabCwd, false, panes);
		const nativeId = nativeIdOf(child, ["tab_id", "id"]);
		tabs.push({
			name: stringProp(child, "name") ?? "",
			focus: child.props.focus === true,
			cwd: tabCwd,
			...(nativeId !== undefined ? { nativeId } : {}),
			panes,
		});
	}
	if (tabs.length === 0) {
		return { ok: false, error: "zellij dump-layout contained no tabs" };
	}
	return { ok: true, layout: { tabs } };
}
