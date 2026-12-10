// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Terminal dictation: Ctrl+Space captures mic audio, streams it through transcribe.cpp and inserts the transcript into
 * the composer for review, never sending it. Loaded lazily on first press; the engine installs per user like the SDK
 * components and the speech model is a sha256-pinned cache download.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as TranscribeCpp from "transcribe-cpp";
import { GLYPH } from "../core/glyphs.js";
import { loadPinnedAsset } from "../core/pinned-asset.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import { stageNpmComponent } from "../domains/install/component-npm-stage.js";
import { componentInstallDir, componentSearchDirs, usesOperatorComponents } from "../domains/install/components.js";
import { inspectInstallation } from "../domains/install/install-method.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";

const ENGINE = {
	pkg: "transcribe-cpp",
	version: "0.6.0",
	entry: join("node_modules", "transcribe-cpp", "dist", "index.js"),
};
const MODEL_FILE = "moonshine-streaming-tiny-Q8_0.gguf";
const MODEL_URL = `https://huggingface.co/handy-computer/moonshine-streaming-tiny-gguf/resolve/4125c28c22a76494162094ab3566387cd92fb2f5/${MODEL_FILE}`;
const MODEL_SHA256 = "930e4622ad3a24158b91406c30c977fa6a26b34cb32d6ac3e57cfb23383a869e";
const HOLD_MS = 400;
const REPEAT_DELAY_MS = 700;
const REPEAT_GAP_MS = 150;
const REPEAT_RELEASE_MS = 250;
const STOP_GRACE_MS = 1_500;

export interface DictationHost {
	keyLabel(): string;
	status(text: string | null): void;
	notify(level: "info" | "warning", text: string): void;
	confirm(question: string): Promise<boolean>;
	insert(text: string): void;
}

export interface Dictation {
	press(): void;
	release(): void;
	dispose(): void;
}

type ActiveRecording = {
	startedAt: number;
	lastPressAt: number;
	releaseTimer?: ReturnType<typeof setTimeout>;
	stop(abort?: boolean): void;
};

// Package exports only an `import` condition, so require.resolve cannot locate it; the pinned version fixes the path.
const engineEntry = (): string | null =>
	[...componentSearchDirs(ENGINE.pkg, ENGINE.version), inspectInstallation().root]
		.map((prefix) => join(prefix, ENGINE.entry))
		.find(existsSync) ?? null;

function engineUnsupported(): string | null {
	const { platform, arch } = process;
	if ((platform === "darwin" && (arch === "arm64" || arch === "x64")) || (platform === "win32" && arch === "x64"))
		return null;
	if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
		const glibc = (process.report.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header
			?.glibcVersionRuntime;
		return glibc ? null : `Dictation's speech engine has no build for ${platform}-${arch} (musl).`;
	}
	return `Dictation's speech engine has no build for ${platform}-${arch}.`;
}

/** First capture program on PATH emitting 16 kHz mono s16le PCM to stdout, or a user-facing reason none can run. */
function resolveCapture(env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } | string {
	if (!env.PULSE_SERVER) {
		if (env.SSH_CONNECTION || env.SSH_TTY)
			return "Dictation records the machine PanCode runs on, and this session is over SSH. Dictate in a local PanCode.";
		if (process.platform === "linux" && env.WSL_DISTRO_NAME && !existsSync("/mnt/wslg/PulseServer"))
			return "WSL has no audio server here. Dictation needs WSLg's PulseAudio (wsl --update) or a PULSE_SERVER.";
	}
	const sox: [string, string[]] = [
		"sox",
		["-q", "-d", "-t", "raw", "-b", "16", "-e", "signed-integer", "-r", "16000", "-c", "1", "-"],
	];
	const ff = (input: string[]): [string, string[]] => [
		"ffmpeg",
		["-loglevel", "error", "-nostdin", ...input, "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
	];
	const list: Array<[string, string[]]> =
		process.platform === "linux"
			? [
					["pw-record", ["--rate", "16000", "--channels", "1", "--format", "s16", "-"]],
					["parecord", ["--raw", "--format=s16le", "--rate=16000", "--channels=1", "--latency-msec=100"]],
					["arecord", ["-q", "-t", "raw", "-f", "S16_LE", "-r", "16000", "-c", "1"]],
					sox,
					ff(["-f", "pulse", "-i", "default"]),
				]
			: process.platform === "darwin"
				? [sox, ff(["-f", "avfoundation", "-i", ":0"])]
				: [sox];
	for (const [name, args] of list) {
		const file = findExecutableOnPath(name);
		if (file) return { file, args };
	}
	return `Dictation needs ${list.map(([name]) => name).join(", ")} on PATH to reach the microphone.`;
}

function toFloat(bytes: Buffer): Float32Array {
	const pcm = new Float32Array(bytes.length >> 1);
	for (let i = 0; i < pcm.length; i += 1) pcm[i] = bytes.readInt16LE(i * 2) / 32_768;
	return pcm;
}

export function createDictation(host: DictationHost): Dictation {
	let engine: typeof TranscribeCpp | null = null;
	let model: TranscribeCpp.TranscribeModel | null = null;
	let preparing = false;
	let recording: ActiveRecording | null = null;
	let disposed = false;

	const listening = (text: string): void => {
		const tail = text.length > 48 ? `${GLYPH.ellipsis}${text.slice(-47)}` : text;
		host.status(
			`${GLYPH.running} Listening${tail ? ` ${GLYPH.sep} ${tail}` : ""} ${GLYPH.sep} ${host.keyLabel()} inserts`,
		);
	};
	const fail = (error: unknown): void => {
		if (disposed) return;
		host.status(null);
		host.notify("warning", error instanceof Error ? error.message : String(error));
	};

	const loadModel = async (): Promise<TranscribeCpp.TranscribeModel | null> => {
		if (model) return model;
		const unsupported = engineUnsupported();
		if (unsupported) throw new Error(unsupported);
		let entry = engineEntry();
		const modelPath = join(resolvePancodeDirs().cache, "dictation", MODEL_FILE);
		const needEngine = entry === null;
		const needModel = !existsSync(modelPath);
		if (needEngine && usesOperatorComponents())
			throw new Error("Dictation's speech engine is not installed for this run.");
		if (needEngine || needModel) {
			const parts = [
				...(needEngine ? [`the transcribe.cpp speech engine (${ENGINE.pkg}@${ENGINE.version}, about 70 MB)`] : []),
				...(needModel ? ["an English speech model (50 MB)"] : []),
			];
			if (!(await host.confirm(`Dictation needs ${parts.join(" and ")}, downloaded once. Install now?`)) || disposed)
				return null;
		}
		if (entry === null) {
			host.status(`Installing the speech engine${GLYPH.ellipsis}`);
			await stageNpmComponent({
				target: componentInstallDir(ENGINE.pkg, ENGINE.version),
				packageName: ENGINE.pkg,
				version: ENGINE.version,
				// npm fetches only this host's native package; koffi ships prebuilt binaries.
				npmArgs: ["--include=optional", "--ignore-scripts"],
				lockTimeoutMs: 10 * 60_000,
				isInstalled: (target) => existsSync(join(target, ENGINE.entry)),
				npmFailureMessage: (r) => `Installing the dictation engine failed: ${r.stderr || r.stdout}`,
				// Checked on disk rather than importing so a loaded DLL cannot pin the staging dir on Windows.
				afterNpm: async ({ staging }) => {
					const natives = join(staging, "node_modules", "@transcribe-cpp");
					if (!existsSync(natives) || readdirSync(natives).length === 0)
						throw new Error(`npm installed no native ${ENGINE.pkg} build for ${process.platform}-${process.arch}.`);
				},
			});
			entry = engineEntry();
			if (entry === null) throw new Error("The speech engine installed but could not be found.");
		}
		engine ??= (await import(pathToFileURL(entry).href)) as typeof TranscribeCpp;
		if (needModel) host.status(`Downloading the speech model (50 MB)${GLYPH.ellipsis}`);
		await loadPinnedAsset(
			{ label: "the dictation speech model", url: MODEL_URL, sha256: MODEL_SHA256, path: modelPath },
			{ timeoutMs: 10 * 60_000 },
		);
		host.status(`Loading the speech model${GLYPH.ellipsis}`);
		model = await engine.TranscribeModel.load(modelPath);
		return model;
	};

	const start = async (): Promise<void> => {
		const capture = resolveCapture();
		if (typeof capture === "string") return host.notify("warning", capture);
		preparing = true;
		let session: TranscribeCpp.Session | null = null;
		try {
			const loaded = await loadModel();
			if (disposed) return;
			if (loaded === null) return host.status(null);
			session = loaded.createSession();
			const stream = await session.stream({ commitPolicy: "stable_prefix" });
			if (disposed) {
				stream.reset();
				session.dispose();
				return;
			}
			const owned = session;
			session = null;
			const child = spawn(capture.file, capture.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
			let feeding = Promise.resolve();
			let feedError: unknown = null;
			let stopping = false;
			let stderr = "";
			let carry: Buffer | null = null;
			let shown = "";
			const now = performance.now();
			const cleanup = (): void => {
				clearTimeout(active.releaseTimer);
				stream.reset();
				owned.dispose();
				if (recording === active) recording = null;
			};
			const active: ActiveRecording = {
				startedAt: now,
				lastPressAt: now,
				stop(abort = false) {
					if (stopping) return;
					stopping = true;
					clearTimeout(active.releaseTimer);
					if (abort) {
						child.kill();
						return cleanup();
					}
					host.status(`Transcribing${GLYPH.ellipsis}`);
					const closed = new Promise<void>((resolve) => {
						if (child.exitCode !== null || child.signalCode !== null) return resolve();
						child.once("close", () => resolve());
						child.once("error", () => resolve());
					});
					// SIGINT lets the recorder flush buffered audio; Windows has no POSIX signals.
					child.kill(process.platform === "win32" ? undefined : "SIGINT");
					const grace = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
					grace.unref?.();
					void (async () => {
						try {
							await closed;
							clearTimeout(grace);
							await feeding;
							if (disposed) return;
							if (feedError !== null) throw feedError;
							await stream.finalize();
							if (disposed) return;
							const text = stream.text.full.trim();
							host.status(null);
							if (text) host.insert(text);
							else host.notify("info", "Dictation heard no speech.");
						} catch (error) {
							fail(error);
						} finally {
							clearTimeout(grace);
							cleanup();
						}
					})();
				},
			};
			recording = active;
			const died = (message: string): void => {
				if (recording !== active || stopping) return;
				stopping = true;
				cleanup();
				fail(new Error(message));
			};
			child.stderr.on("data", (chunk: Buffer) => {
				if (stderr.length < 4_096) stderr += chunk.toString("utf8");
			});
			child.stdout.on("data", (chunk: Buffer) => {
				const bytes = carry ? Buffer.concat([carry, chunk]) : chunk;
				const even = bytes.length & ~1;
				carry = even < bytes.length ? bytes.subarray(even) : null;
				if (even === 0) return;
				// Fresh buffer per feed: native code reads it on a worker thread until feed() settles.
				const pcm = toFloat(bytes.subarray(0, even));
				feeding = feeding.then(async () => {
					if (disposed || feedError !== null) return;
					try {
						await stream.feed(pcm);
						const text = stream.text.full.trim();
						if (!stopping && text !== shown) {
							shown = text;
							listening(text);
						}
					} catch (error) {
						feedError = error;
					}
				});
			});
			child.once("error", (error) => died(`Could not start ${capture.file}: ${error.message}`));
			child.once("close", (code) => {
				const reason = stderr.match(/\S[^\r\n]*/u)?.[0]?.trim() ?? `${capture.file} exited with code ${code}`;
				died(`No microphone input: ${reason}`);
			});
			listening("");
		} catch (error) {
			session?.dispose();
			fail(error);
		} finally {
			preparing = false;
		}
	};

	return {
		press() {
			if (disposed || preparing) return;
			const active = recording;
			if (active === null) return void start();
			const now = performance.now();
			const sinceLast = now - active.lastPressAt;
			active.lastPressAt = now;
			if (sinceLast < REPEAT_GAP_MS || now - active.startedAt < REPEAT_DELAY_MS) {
				// Legacy hold repeats as fresh presses: stop once the repeats stop.
				clearTimeout(active.releaseTimer);
				active.releaseTimer = setTimeout(() => active.stop(), REPEAT_RELEASE_MS);
				active.releaseTimer.unref?.();
				return;
			}
			active.stop();
		},
		release() {
			if (recording && performance.now() - recording.startedAt >= HOLD_MS) recording.stop();
		},
		dispose() {
			disposed = true;
			recording?.stop(true);
			model?.dispose();
			model = null;
		},
	};
}
