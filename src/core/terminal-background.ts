// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { detectEditorTerminal } from "./editor-terminal.js";
import { PANTERM_REFRESH_MODE, reportRefreshRate, reportTerminalVersion, terminalHost } from "./terminal-host.js";
import { colorDisabled } from "./terminal-preferences.js";
import { type Rgb, relativeLuminance, type ThemeBackground, xtermRgb } from "./theme-token-hex.js";

/**
 * What the terminal paints behind us, so the theme can solve its palette for it.
 * Resolution order: the PANCODE_THEME override, the last OSC 11 or color
 * scheme report, COLORFGBG, then unknown. OSC 11 and fixed xterm indices give
 * an RGB color; an operator-defined ANSI slot only hints at the scheme.
 * `terminalColorVersion` moves when the reported color or scheme changes.
 *
 * A leaf with no interactive imports: src/cli/pancode.ts probes before the terminal
 * lease loads, and the interactive shell reports later changes.
 */

let reportedScheme: ThemeBackground | null = null;
let reportedColor: Rgb | null = null;
let reportedSixel: boolean | null = null;
let version = 0;

/** True when PANCODE_THEME decides the palette, so terminal reports change nothing. */
export function terminalThemeForced(env: NodeJS.ProcessEnv = process.env): boolean {
	const forced = (env.PANCODE_THEME ?? "").trim().toLowerCase();
	return forced === "dark" || forced === "light" || forced === "neutral";
}

export function terminalBackground(env: NodeJS.ProcessEnv = process.env): ThemeBackground | null {
	const forced = (env.PANCODE_THEME ?? "").trim().toLowerCase();
	if (forced === "dark" || forced === "light") return forced;
	if (forced === "neutral") return null;
	return reportedScheme ?? backgroundFromColorFgBg(env.COLORFGBG);
}

/** The reported color, or a fixed COLORFGBG color consistent with the terminal's last scheme report. */
export function terminalBackgroundColor(env: NodeJS.ProcessEnv = process.env): Rgb | null {
	if (terminalThemeForced(env)) return null;
	if (reportedColor !== null) return reportedColor;
	const hint = colorFgBgHint(env.COLORFGBG);
	return hint !== null && (reportedScheme === null || reportedScheme === hint.scheme) ? hint.color : null;
}

/**
 * What a launcher tells the session it starts in a pane about the real terminal. Both are true only for that one
 * start, so the session forgets them once read and the pane's shell is started without them.
 */
export const TERMINAL_HANDOVER_VARS = ["PANCODE_TERMINAL_BACKGROUND", "PANCODE_TERMINAL_SIZE"] as const;

/** No exact background color to hand over; a scheme hint alone is not RGB. */
const NO_REPORTED_BACKGROUND = "none";

/** Hand over the terminal's size and exact background color, whether from OSC 11 or a fixed COLORFGBG index. */
export function terminalHandover(
	stdout: Pick<NodeJS.WriteStream, "columns" | "rows"> = process.stdout,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const color = terminalBackgroundColor(env);
	// Send an explicit “none” when there is no exact color. An unset variable would make the session probe
	// again inside the pane, where nothing answers before the host's client attaches.
	const handed: Record<string, string> = {
		PANCODE_TERMINAL_BACKGROUND:
			color === null ? NO_REPORTED_BACKGROUND : color.map((channel) => channel.toString(16).padStart(2, "0")).join(""),
	};
	if (stdout.columns > 0 && stdout.rows > 0) handed.PANCODE_TERMINAL_SIZE = `${stdout.columns}x${stdout.rows}`;
	return handed;
}

/** How often a session waiting for its pane's size writes to the pane, which is what makes the host apply it. */
const HOST_NUDGE_MS = 4;

/** How much of the terminal a pane host's own chrome may take from its one pane. */
const HOST_CHROME = { columns: 12, rows: 6 } as const;

/**
 * A session its launcher starts in a pane is running before the host's client has attached, and until then the
 * pane has the host's default size, not the terminal's. A first frame laid out for that size was on screen for 14
 * to 60 ms before the one at the real size replaced it. The launcher hands over the terminal's size, and the first
 * frame waits for the pane to come within the host's chrome of it. The wait is bounded: a host that never resizes
 * the pane gets its frame anyway.
 */
export async function awaitHandedTerminalSize(
	options: { stdout?: NodeJS.WriteStream; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<void> {
	const stdout = options.stdout ?? process.stdout;
	const env = options.env ?? process.env;
	const handed = /^(\d+)x(\d+)$/u.exec(env.PANCODE_TERMINAL_SIZE ?? "");
	Reflect.deleteProperty(env, "PANCODE_TERMINAL_SIZE");
	if (handed === null || !stdout.isTTY) return;
	const columns = Number(handed[1]);
	const rows = Number(handed[2]);
	const attached = (): boolean =>
		stdout.columns <= columns &&
		stdout.columns >= columns - HOST_CHROME.columns &&
		stdout.rows <= rows &&
		stdout.rows >= rows - HOST_CHROME.rows;
	if (attached()) return;
	await new Promise<void>((resolve) => {
		const finish = (): void => {
			clearTimeout(timer);
			clearInterval(nudge);
			stdout.off("resize", onResize);
			resolve();
		};
		const onResize = (): void => {
			if (attached()) finish();
		};
		const timer = setTimeout(finish, options.timeoutMs ?? 1_000);
		// The host resizes the pane when its client attaches but applies that on the pane's next write, or failing
		// that on its own tick about 250 ms later. A session that waits in silence waits for the tick (238 ms of
		// idle before the first frame on 4 of 5 launches), so it keeps writing a sequence that changes nothing on
		// screen: the resize then follows within 2 ms of the first write after the attach.
		const write = (): boolean => stdout.write("\u001b[m");
		const nudge = setInterval(write, HOST_NUDGE_MS);
		stdout.on("resize", onResize);
		write();
	});
}

/** Moves whenever the reported background changes; caches of painted rows key on it through skinEpoch. */
export function terminalColorVersion(): number {
	return version;
}

/**
 * Record what the terminal said. A color settles the scheme by itself, since a
 * multiplexer can report a scheme for its host that its pane does not paint. A
 * scheme alone drops a remembered color from the other scheme. Returns whether
 * anything changed.
 */
export function reportTerminalColors(report: {
	background?: Rgb | undefined;
	scheme?: ThemeBackground | undefined;
}): boolean {
	const color =
		report.background ?? (report.scheme === undefined || report.scheme === reportedScheme ? reportedColor : null);
	const scheme = report.background === undefined ? (report.scheme ?? reportedScheme) : schemeOf(report.background);
	const sameColor =
		color === reportedColor ||
		(color !== null && reportedColor !== null && color.every((channel, at) => channel === reportedColor?.[at]));
	if (sameColor && scheme === reportedScheme) return false;
	reportedColor = color;
	reportedScheme = scheme;
	version += 1;
	return true;
}

function schemeOf(rgb: Rgb): ThemeBackground {
	// Mid gray (#777) sits near 0.18; dark themes land far below and light far above.
	return relativeLuminance(rgb) > 0.18 ? "light" : "dark";
}

/** COLORFGBG ends with the background index. Only the fixed xterm cube and gray ramp give us an RGB color. */
function colorFgBgHint(value: string | undefined): { scheme: ThemeBackground; color: Rgb | null } | null {
	const last = value?.split(";").at(-1);
	if (last === undefined || !/^\d+$/u.test(last)) return null;
	const index = Number(last);
	if (index > 255) return null;
	if (index < 16) return { scheme: index === 7 || index >= 9 ? "light" : "dark", color: null };
	const color = xtermRgb(index);
	return { scheme: schemeOf(color), color };
}

function backgroundFromColorFgBg(value: string | undefined): ThemeBackground | null {
	return colorFgBgHint(value)?.scheme ?? null;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal replies are escape sequences.
const OSC11_REPLY = /\u001b\]11;([^\u0007\u001b]*)(?:\u0007|\u001b\\)/gu;
const RGB_PAYLOAD = /^rgb(a?):([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})(?:\/([0-9a-f]{1,4}))?$/iu;

function hexChannel(text: string): number {
	return Math.round((Number.parseInt(text, 16) / (16 ** text.length - 1)) * 255);
}

/** Decode the first valid, terminated OSC 11 reply, not an RGB prefix in an incomplete or malformed one. */
function colorFromOsc11(reply: string): Rgb | null {
	for (const [, payload = ""] of reply.matchAll(OSC11_REPLY)) {
		if (/^#(?:[0-9a-f]{6}|[0-9a-f]{12})$/iu.test(payload)) {
			const width = (payload.length - 1) / 3;
			const channel = (at: number): number => hexChannel(payload.slice(1 + at * width, 1 + (at + 1) * width));
			return [channel(0), channel(1), channel(2)];
		}
		const rgb = RGB_PAYLOAD.exec(payload);
		if (rgb === null) continue;
		const [, hasAlpha, red = "", green = "", blue = "", alpha] = rgb;
		// rgb takes exactly three channels; rgba takes four, even though background contrast needs only the first three.
		if (Boolean(hasAlpha) === Boolean(alpha)) return [hexChannel(red), hexChannel(green), hexChannel(blue)];
	}
	return null;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal replies are escape sequences.
const DA1_REPLY = /\u001b\[\?([\d;]*)c/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal replies are escape sequences.
const XTVERSION_REPLY = /\u001bP>\|([^\u001b]*)\u001b\\/gu;
const REFRESH_REPORT_REPLY = new RegExp(`\\u001b\\[\\?${PANTERM_REFRESH_MODE};(\\d+)n`, "gu");

/**
 * Whether a Primary Device Attributes (DA1) reply advertises Sixel graphics (parameter `4`),
 * which VS Code's `@xterm/addon-image` reports only when `terminal.integrated.enableImages`
 * and the WebGL renderer are both active. Null when no DA1 reply was present.
 */
function da1SupportsSixel(reply: string): boolean | null {
	DA1_REPLY.lastIndex = 0;
	let sawDa1 = false;
	for (const match of reply.matchAll(DA1_REPLY)) {
		sawDa1 = true;
		const params = (match[1] ?? "").split(";");
		if (params.includes("4")) return true;
	}
	return sawDa1 ? false : null;
}

/** Whether the startup DA1 probe observed parameter `4`, or null if no DA1 reply was read. */
export function terminalSupportsSixel(): boolean | null {
	return reportedSixel;
}

/**
 * The image protocol `PI_IMAGE_PROTOCOL` forces, read exactly as pi-tui's `terminal-image.js` reads it
 * (lowercased, not trimmed): `"kitty"` or `"iterm2"`, `"none"` for `none` or `0`, else null when pi-tui
 * ignores the value and keeps its environment detection.
 */
export function recognizedImageProtocolOverride(
	env: Readonly<Record<string, string | undefined>> = process.env,
): "kitty" | "iterm2" | "none" | null {
	const value = (env.PI_IMAGE_PROTOCOL ?? "").toLowerCase();
	if (value === "kitty" || value === "iterm2") return value;
	if (value === "none" || value === "0") return "none";
	return null;
}

async function probeUntilDa1(
	stdin: NodeJS.ReadStream,
	stdout: NodeJS.WriteStream,
	query: string,
	timeoutMs: number,
	cleanupWrite?: string,
): Promise<string> {
	const wasRaw = stdin.isRaw;
	let buffer = "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onData: ((chunk: Buffer | string) => void) | undefined;
	let enteredRaw = false;
	let wroteQuery = false;
	try {
		return await new Promise<string>((resolve) => {
			const finish = (): void => {
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				if (onData !== undefined) {
					stdin.off("data", onData);
					onData = undefined;
				}
				resolve(buffer);
			};
			onData = (chunk: Buffer | string): void => {
				// Replies are ASCII. A one-byte view keeps a multibyte key split across reads intact for handback.
				buffer += (typeof chunk === "string" ? Buffer.from(chunk) : chunk).toString("latin1");
				DA1_REPLY.lastIndex = 0;
				if (DA1_REPLY.test(buffer)) finish();
				DA1_REPLY.lastIndex = 0;
			};
			stdin.setRawMode(true);
			enteredRaw = true;
			stdin.on("data", onData);
			stdin.resume();
			timer = setTimeout(finish, timeoutMs);
			stdout.write(query);
			wroteQuery = true;
		});
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (onData !== undefined) stdin.off("data", onData);
		try {
			if (wroteQuery && cleanupWrite !== undefined) stdout.write(cleanupWrite);
		} finally {
			stdin.pause();
			if (enteredRaw) stdin.setRawMode(wasRaw);
		}
	}
}

function parseRefreshReply(reply: string): number | null {
	REFRESH_REPORT_REPLY.lastIndex = 0;
	let lastMilliHertz: number | null = null;
	for (const [, raw = ""] of reply.matchAll(REFRESH_REPORT_REPLY)) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed)) lastMilliHertz = parsed;
	}
	return lastMilliHertz;
}

async function probeTerminalRefreshRate(
	options: { stdin?: NodeJS.ReadStream; stdout?: NodeJS.WriteStream; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<number | null> {
	const stdin = options.stdin ?? process.stdin;
	const stdout = options.stdout ?? process.stdout;
	const env = options.env ?? process.env;
	if (!stdin.isTTY || !stdout.isTTY) return null;
	const host = terminalHost(env);
	if (host.panterm === null || host.herdr !== null) return null;
	// Follow CSI ? 7701 h with DA1, which every terminal answers, so a PanTerm build or SSH hop
	// that ignores 7701 costs one round trip instead of waiting for the timeout.
	const reply = await probeUntilDa1(
		stdin,
		stdout,
		`\u001b[?${PANTERM_REFRESH_MODE}h\u001b[c`,
		options.timeoutMs ?? 200,
		`\u001b[?${PANTERM_REFRESH_MODE}l`,
	);
	const lastMilliHertz = parseRefreshReply(reply);
	const rest = reply.replace(REFRESH_REPORT_REPLY, "").replace(DA1_REPLY, "");
	if (rest.length > 0) stdin.unshift(Buffer.from(rest, "latin1"));
	if (lastMilliHertz !== null) reportRefreshRate(lastMilliHertz);
	return lastMilliHertz !== null && lastMilliHertz > 0 ? lastMilliHertz : null;
}

/**
 * Lightweight terminal host and refresh probe for CLI diagnostics (`pancode doctor`) without touching OSC 11 colors:
 * asks XTVERSION + DA1 when the environment does not already name PanTerm, then asks PanTerm for its monitor refresh
 * rate (`CSI ? 7701`). No-op outside a TTY or inside herdr (where `PANCODE_OUTER_TERMINAL` / `PANCODE_OUTER_REFRESH_MHZ`
 * already carry the outer PanTerm facts).
 */
export async function probeTerminalHost(
	options: { stdin?: NodeJS.ReadStream; stdout?: NodeJS.WriteStream; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<void> {
	const stdin = options.stdin ?? process.stdin;
	const stdout = options.stdout ?? process.stdout;
	const env = options.env ?? process.env;
	if (!stdin.isTTY || !stdout.isTTY) return;
	const initial = terminalHost(env);
	if (initial.herdr !== null) return;
	if (initial.panterm === null) {
		const reply = await probeUntilDa1(stdin, stdout, "\u001b[>0q\u001b[c", options.timeoutMs ?? 200);
		for (const [, version = ""] of reply.matchAll(XTVERSION_REPLY)) reportTerminalVersion(version);
		const rest = reply.replace(XTVERSION_REPLY, "").replace(DA1_REPLY, "");
		if (rest.length > 0) stdin.unshift(Buffer.from(rest, "latin1"));
	}
	if (terminalHost(env).panterm !== null) {
		await probeTerminalRefreshRate(options);
	}
}

/**
 * Ask the terminal for its background before anything else owns stdin. The
 * OSC 11 query is followed by XTVERSION, whose reply names the terminal to
 * terminal-host.ts, and DA1, which every terminal answers, so a terminal that
 * ignores either query costs one round trip rather than the timeout. When the
 * terminal identifies as PanTerm, also queries its monitor refresh rate so
 * Stage 0 and herdr launches receive it before the first frame. Bytes that
 * are not one of the replies, such as keys typed during the probe, are
 * handed back to stdin for the editor.
 */
export async function probeTerminalBackground(
	options: { stdin?: NodeJS.ReadStream; stdout?: NodeJS.WriteStream; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ThemeBackground | null> {
	const stdin = options.stdin ?? process.stdin;
	const stdout = options.stdout ?? process.stdout;
	const env = options.env ?? process.env;
	// A pane host has no background to report until a client attaches, and a session its launcher starts is up
	// before that. The launcher hands over the color it resolved for the real terminal, or “none”.
	const handed = /^(?:[0-9a-f]{6}|none)$/iu.exec(env.PANCODE_TERMINAL_BACKGROUND ?? "")?.[0];
	// Read once: a restarted session and every child asks the terminal for itself.
	Reflect.deleteProperty(env, "PANCODE_TERMINAL_BACKGROUND");
	const themeForced = terminalThemeForced(env);
	const vscode = detectEditorTerminal(env)?.id === "vscode";
	if (colorDisabled(env) || !stdin.isTTY || !stdout.isTTY) return themeForced ? terminalBackground(env) : null;
	if (handed !== undefined) {
		if (!themeForced && handed !== NO_REPORTED_BACKGROUND) {
			const channel = (at: number): number => Number.parseInt(handed.slice(at, at + 2), 16);
			reportTerminalColors({ background: [channel(0), channel(2), channel(4)] });
		}
		return terminalBackground(env);
	}
	// With a forced theme, skip OSC 11 and ask XTVERSION and DA1 alone for PanTerm identity (and VS Code image support).
	// When PanTerm is already known from the environment (outside herdr), fold CSI ? 7701 h into the same query so we
	// pay one terminal round trip instead of two; otherwise probe refresh only if XTVERSION discovers PanTerm.
	const initialHost = terminalHost(env);
	const probeRefreshInline = initialHost.panterm !== null && initialHost.herdr === null;
	const query = `${themeForced ? "" : "\u001b]11;?\u0007"}\u001b[>0q${probeRefreshInline ? `\u001b[?${PANTERM_REFRESH_MODE}h` : ""}\u001b[c`;
	const reply = await probeUntilDa1(
		stdin,
		stdout,
		query,
		options.timeoutMs ?? 200,
		probeRefreshInline ? `\u001b[?${PANTERM_REFRESH_MODE}l` : undefined,
	);
	if (!themeForced || vscode) {
		const sixel = da1SupportsSixel(reply);
		if (sixel !== null) reportedSixel = sixel;
	}
	for (const [, version = ""] of reply.matchAll(XTVERSION_REPLY)) reportTerminalVersion(version);
	const refreshMilliHertz = probeRefreshInline ? parseRefreshReply(reply) : null;
	const withoutRefresh = probeRefreshInline ? reply.replace(REFRESH_REPORT_REPLY, "") : reply;
	const rest = withoutRefresh.replace(OSC11_REPLY, "").replace(XTVERSION_REPLY, "").replace(DA1_REPLY, "");
	if (rest.length > 0) stdin.unshift(Buffer.from(rest, "latin1"));
	if (!themeForced) {
		const color = colorFromOsc11(reply);
		if (color !== null) reportTerminalColors({ background: color });
	}
	if (probeRefreshInline) {
		if (refreshMilliHertz !== null) reportRefreshRate(refreshMilliHertz);
	} else if (terminalHost(env).panterm !== null && terminalHost(env).herdr === null) {
		await probeTerminalRefreshRate(options);
	}
	return terminalBackground(env);
}
