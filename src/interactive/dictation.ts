// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Terminal dictation: captures mic audio, streams it through transcribe.cpp and inserts the transcript into
 * the composer for review, never sending it. Loaded lazily on first use; the engine installs per user like the SDK
 * components and the speech model is a sha256-pinned download under the data directory.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as TranscribeCpp from "transcribe-cpp";
import { GLYPH } from "../core/glyphs.js";
import { loadPinnedAsset } from "../core/pinned-asset.js";
import { stageNpmComponent } from "../domains/install/component-npm-stage.js";
import { componentInstallDir, componentSearchDirs, usesOperatorComponents } from "../domains/install/components.js";
import { inspectInstallation } from "../domains/install/install-method.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import type { VoicePhase } from "./footer/widgets.js";
import {
	formatVoiceModelStatus,
	PINNED_VOICE_MODEL,
	pinnedVoiceModelFilePath,
	readVoiceModelSelection,
	type VoiceModelSelection,
	verifyLocalVoiceModel,
	voiceModelCacheKey,
} from "./voice-models.js";

const ENGINE = {
	pkg: "transcribe-cpp",
	version: "0.6.0",
	entry: join("node_modules", "transcribe-cpp", "dist", "index.js"),
};
const HOLD_MS = 400;
const STOP_GRACE_MS = 1_500;

export type DictationPhase = VoicePhase;

export interface DictationState {
	readonly phase: DictationPhase;
	readonly detail?: string;
	readonly preview?: string;
}

export interface DictationHost {
	onState(state: DictationState): void;
	notify(level: "info" | "warning", text: string): void;
	confirm(question: string): Promise<boolean>;
	insert(text: string): void;
}

export interface Dictation {
	phase(): DictationPhase;
	isBusy(): boolean;
	invalidateModel(): void;
	press(at?: number): void;
	release(at?: number): void;
	start(): boolean;
	stop(): boolean;
	cancel(): boolean;
	dispose(): void;
}

type Attempt = {
	/** Keydown timestamp for a keyboard-started press; null after a short tap or command start so stray keyups no-op. */
	pressedAt: number | null;
	phase: "preparing" | "listening" | "stopping" | "closed";
	finish(): void;
	abort(): void;
};

type LoadedVoiceModel = {
	readonly instance: TranscribeCpp.TranscribeModel;
	readonly selection: VoiceModelSelection;
};

function hasIncompatibleCapabilities(loaded: TranscribeCpp.TranscribeModel): boolean {
	const roles = (loaded as { roles?: readonly string[] }).roles;
	if (Array.isArray(roles) && !roles.includes("asr")) return true;
	const caps = (loaded as { capabilities?: { supportsStreaming?: boolean } }).capabilities;
	if (caps !== undefined && caps.supportsStreaming === false) return true;
	return false;
}

async function installSpeechEngine(): Promise<string> {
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
	const installed = engineEntry();
	if (installed === null) throw new Error("The speech engine installed but could not be found.");
	return installed;
}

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
function resolveCapture(env: NodeJS.ProcessEnv = process.env): { name: string; file: string; args: string[] } | string {
	if (!env.PULSE_SERVER) {
		if (env.SSH_CONNECTION || env.SSH_TTY)
			return "Dictation records the machine PanCode runs on, and this session is over SSH. Dictate in a local PanCode.";
		if (process.platform === "linux" && env.WSL_DISTRO_NAME && !existsSync("/mnt/wslg/PulseServer"))
			return "WSL has no audio server here. Dictation needs WSLg's PulseAudio (wsl --update) or a PULSE_SERVER.";
	}
	const pw: [string, string[]] = ["pw-record", ["--rate", "16000", "--channels", "1", "--format", "s16", "-"]];
	const pa: [string, string[]] = [
		"parecord",
		["--raw", "--format=s16le", "--rate=16000", "--channels=1", "--latency-msec=100"],
	];
	const sox: [string, string[]] = [
		"sox",
		["-q", "-d", "-t", "raw", "-b", "16", "-e", "signed-integer", "-r", "16000", "-c", "1", "-"],
	];
	const ff = (input: string[]): [string, string[]] => [
		"ffmpeg",
		["-loglevel", "error", "-nostdin", ...input, "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
	];
	const preferPulse = Boolean(env.WSL_DISTRO_NAME || env.PULSE_SERVER);
	const list: Array<[string, string[]]> =
		process.platform === "linux"
			? [
					...(preferPulse ? [pa, pw] : [pw, pa]),
					["arecord", ["-q", "-t", "raw", "-f", "S16_LE", "-r", "16000", "-c", "1"]],
					sox,
					ff(["-f", "pulse", "-i", "default"]),
				]
			: process.platform === "darwin"
				? [sox, ff(["-f", "avfoundation", "-i", ":0"])]
				: [sox];
	for (const [name, args] of list) {
		const file = findExecutableOnPath(name);
		if (file) return { name, file, args };
	}
	return `Dictation needs ${list.map(([name]) => name).join(", ")} on PATH to reach the microphone.`;
}

function describeSetupHint(unsupported: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
	if (unsupported) return null;
	if (!env.PULSE_SERVER && (env.SSH_CONNECTION || env.SSH_TTY))
		return "Dictate in a local PanCode or forward PULSE_SERVER.";
	const { platform, arch } = process;
	if (platform === "linux") {
		if (env.WSL_DISTRO_NAME) {
			if (!env.PULSE_SERVER && !existsSync("/mnt/wslg/PulseServer"))
				return "WSL needs WSLg PulseAudio (wsl --update) or PULSE_SERVER, plus parecord (preferred), pw-record, arecord, sox, or ffmpeg on PATH.";
			return `Linux glibc (${arch}) on WSL; prefers Pulse (parecord) over pw-record, arecord, sox, or ffmpeg on PATH.`;
		}
		if (env.PULSE_SERVER)
			return `Linux glibc (${arch}) with PULSE_SERVER; prefers Pulse (parecord) over pw-record, arecord, sox, or ffmpeg on PATH.`;
		return `Linux glibc (${arch}); needs pw-record, parecord, arecord, sox, or ffmpeg on PATH.`;
	}
	if (platform === "darwin") return `macOS (${arch}); needs sox or ffmpeg on PATH and terminal Microphone permission.`;
	return "Windows x64; needs sox on PATH and Visual C++ Redistributable 14.40+.";
}

/** Side-effect-free summary for `/voice` and `/voice status` (no mic, network, native import, install, or disk writes). */
export function formatVoiceStatus(
	phase: DictationPhase,
	keyLabel: string,
	keyDisabled: boolean,
	supportsKeyRelease: boolean,
): string {
	const unsupported = engineUnsupported();
	const capture = resolveCapture();
	const engineInstalled = engineEntry() !== null;
	const setupHint = describeSetupHint(unsupported);
	const keyText = keyDisabled
		? "unbound (/voice settings to bind; Esc cancels)"
		: supportsKeyRelease
			? `${keyLabel} (tap on/off, hold 400ms+, Esc cancels)`
			: `${keyLabel} (tap on/off; toggle only in this terminal, Esc cancels)`;
	const recorderText =
		typeof capture === "string"
			? capture.startsWith("Dictation needs ")
				? "none found on PATH"
				: capture.includes("over SSH")
					? "unavailable over SSH without PULSE_SERVER"
					: capture.startsWith("WSL has no audio server")
						? "unavailable (no WSLg PulseServer or PULSE_SERVER)"
						: capture
			: `${capture.name} (${capture.file}; mic untested)`;
	const engineText = unsupported
		? `${ENGINE.pkg}@${ENGINE.version} (${unsupported})`
		: engineInstalled
			? `${ENGINE.pkg}@${ENGINE.version} (installed, untested)`
			: usesOperatorComponents()
				? `${ENGINE.pkg}@${ENGINE.version} (not installed; unavailable in operator-components mode)`
				: `${ENGINE.pkg}@${ENGINE.version} (not installed; prompts before download)`;
	const modelText = formatVoiceModelStatus(readVoiceModelSelection());
	return [
		`State: ${phase}`,
		`Trigger: ${keyText}`,
		`Recorder: ${recorderText}`,
		`Engine: ${engineText}`,
		`Model: ${modelText}`,
		...(setupHint ? [`Setup: ${setupHint}`] : []),
		"Files and PATH checked only; mic and speech engine are not tested until start.",
	].join("\n");
}

function toFloat(bytes: Buffer): Float32Array {
	const pcm = new Float32Array(bytes.length >> 1);
	for (let i = 0; i < pcm.length; i += 1) pcm[i] = bytes.readInt16LE(i * 2) / 32_768;
	return pcm;
}

export function createDictation(host: DictationHost): Dictation {
	let engine: typeof TranscribeCpp | null = null;
	let model: TranscribeCpp.TranscribeModel | null = null;
	let cachedModelKey: string | null = null;
	let modelLoad: Promise<LoadedVoiceModel | null> | null = null;
	let modelStage: string | null = null;
	let modelGeneration = 0;
	let current: Attempt | null = null;
	let disposed = false;

	const emit = (attempt: Attempt, state: DictationState): void => {
		if (!disposed && current === attempt && attempt.phase !== "closed") host.onState(state);
	};
	const emitIdle = (): void => {
		if (!disposed) host.onState({ phase: "idle" });
	};
	const setLoadStatus = (detail: string): void => {
		modelStage = detail;
		if (!disposed && current?.phase === "preparing") host.onState({ phase: "preparing", detail });
	};
	const fail = (error: unknown): void => {
		if (disposed) return;
		emitIdle();
		host.notify("warning", error instanceof Error ? error.message : String(error));
	};
	const clearCachedModel = (): void => {
		if (model !== null) {
			model.dispose();
			model = null;
		}
		cachedModelKey = null;
	};
	const invalidateModel = (): void => {
		modelGeneration += 1;
		// Do not dispose a native model underneath an active capture attempt.
		if (current === null || current.phase === "closed") clearCachedModel();
		else cachedModelKey = null;
	};

	const loadModel = async (): Promise<LoadedVoiceModel | null> => {
		if (modelLoad) return modelLoad;
		const gen = modelGeneration;
		const stale = (): boolean => disposed || gen !== modelGeneration;
		modelLoad = (async (): Promise<LoadedVoiceModel | null> => {
			const selected = readVoiceModelSelection();
			if (!selected.ok) {
				clearCachedModel();
				throw new Error(
					`Voice model selection is invalid (${selected.error}). Run /voice models to select the pinned Moonshine model or a local .gguf file.`,
				);
			}
			const { selection } = selected;
			const targetKey = voiceModelCacheKey(selection);
			if (model !== null && cachedModelKey !== targetKey) clearCachedModel();

			if (selection.kind === "local") {
				const verifyLocalOrThrow = async (): Promise<boolean> => {
					setLoadStatus(`Verifying the local speech model${GLYPH.ellipsis}`);
					const verified = await verifyLocalVoiceModel(selection, () => stale() || current === null);
					if (stale()) return false;
					if (!verified.ok) {
						if (verified.reason === "cancelled") return false;
						// Never reuse a warm cached model when the underlying file is missing, unreadable, or modified.
						clearCachedModel();
						throw new Error(verified.error);
					}
					return true;
				};
				if (model !== null && cachedModelKey === targetKey) {
					if (!(await verifyLocalOrThrow())) return null;
					return model !== null && cachedModelKey === targetKey ? { instance: model, selection } : null;
				}
				const unsupported = engineUnsupported();
				if (unsupported) throw new Error(unsupported);
				let entry = engineEntry();
				if (entry === null) {
					// Refuse missing, unreadable, or tampered local files before prompting or installing the engine.
					if (!(await verifyLocalOrThrow())) return null;
					if (usesOperatorComponents()) throw new Error("Dictation's speech engine is not installed for this run.");
					if (
						!(await host.confirm(
							`Dictation needs the transcribe.cpp speech engine (${ENGINE.pkg}@${ENGINE.version}, about 70 MB), downloaded once. Install now?`,
						)) ||
						stale() ||
						current === null
					)
						return null;
					setLoadStatus(`Installing the speech engine${GLYPH.ellipsis}`);
					entry = await installSpeechEngine();
					if (stale() || current === null) return null;
				}
				engine ??= (await import(pathToFileURL(entry).href)) as typeof TranscribeCpp;
				if (stale() || current === null) return null;
				// Verify immediately before native load after any setup or import wait (single hash when engine was installed).
				if (!(await verifyLocalOrThrow())) return null;
				if (current === null) return null;
				setLoadStatus(`Loading the local speech model${GLYPH.ellipsis}`);
				let loaded: TranscribeCpp.TranscribeModel;
				try {
					loaded = await engine.TranscribeModel.load(selection.path);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					throw new Error(
						`Could not load local voice model (${detail}). Choose a compatible streaming ASR .gguf file or switch to pinned Moonshine with /voice models.`,
					);
				}
				if (stale()) {
					loaded.dispose();
					return null;
				}
				if (hasIncompatibleCapabilities(loaded)) {
					loaded.dispose();
					throw new Error(
						"Selected local voice model does not support streaming speech recognition. Choose a compatible streaming ASR .gguf file or switch to pinned Moonshine with /voice models.",
					);
				}
				model = loaded;
				cachedModelKey = targetKey;
				return { instance: loaded, selection };
			}

			if (model !== null && cachedModelKey === targetKey) {
				return { instance: model, selection };
			}
			const unsupported = engineUnsupported();
			if (unsupported) throw new Error(unsupported);
			let entry = engineEntry();
			const modelPath = pinnedVoiceModelFilePath();
			const modelAsset = {
				label: "the dictation speech model",
				url: PINNED_VOICE_MODEL.url,
				sha256: PINNED_VOICE_MODEL.sha256,
				path: modelPath,
			};
			const needEngine = entry === null;
			let modelState: "missing" | "corrupt" | "valid" = "missing";
			if (existsSync(modelPath)) {
				try {
					await loadPinnedAsset(modelAsset, { timeoutMs: 0, allowDownload: false });
					modelState = "valid";
				} catch {
					// Hash check failed or file unreadable: prompt before any network repair download.
					modelState = "corrupt";
				}
			}
			if (stale()) return null;
			if (needEngine && usesOperatorComponents())
				throw new Error("Dictation's speech engine is not installed for this run.");
			if (needEngine || modelState !== "valid") {
				const parts = [
					...(needEngine ? [`the transcribe.cpp speech engine (${ENGINE.pkg}@${ENGINE.version}, about 70 MB)`] : []),
					...(modelState === "missing"
						? [`the English speech model (${PINNED_VOICE_MODEL.file}, 50 MB)`]
						: modelState === "corrupt"
							? [
									`a fresh copy of the English speech model (${PINNED_VOICE_MODEL.file}, 50 MB; existing file failed hash check)`,
								]
							: []),
				];
				if (!(await host.confirm(`Dictation needs ${parts.join(" and ")}, downloaded once. Install now?`)) || stale())
					return null;
			}
			if (entry === null) {
				setLoadStatus(`Installing the speech engine${GLYPH.ellipsis}`);
				entry = await installSpeechEngine();
				if (stale()) return null;
			}
			engine ??= (await import(pathToFileURL(entry).href)) as typeof TranscribeCpp;
			if (stale()) return null;
			if (modelState !== "valid") {
				setLoadStatus(`Downloading the speech model (50 MB)${GLYPH.ellipsis}`);
				await loadPinnedAsset(modelAsset, { timeoutMs: 10 * 60_000 });
				if (stale()) return null;
			}
			setLoadStatus(`Loading the speech model${GLYPH.ellipsis}`);
			const loaded = await engine.TranscribeModel.load(modelPath);
			if (stale()) {
				loaded.dispose();
				return null;
			}
			model = loaded;
			cachedModelKey = targetKey;
			return { instance: loaded, selection };
		})().finally(() => {
			modelLoad = null;
			modelStage = null;
		});
		return modelLoad;
	};

	const start = (pressedAt: number | null): void => {
		let pendingSession: TranscribeCpp.Session | null = null;
		const abortPrep = (): void => {
			if (attempt.phase !== "preparing") return;
			attempt.phase = "closed";
			if (current === attempt) current = null;
			emitIdle();
			const s = pendingSession;
			pendingSession = null;
			s?.dispose();
		};
		const attempt: Attempt = {
			pressedAt,
			phase: "preparing",
			finish: abortPrep,
			abort: abortPrep,
		};
		current = attempt;
		void (async () => {
			// Yield one microtask so a synchronous release or cancel replayed after lazy import aborts before setup starts.
			await Promise.resolve();
			if (disposed || current !== attempt || attempt.phase !== "preparing") return;
			const capture = resolveCapture();
			if (typeof capture === "string") {
				attempt.phase = "closed";
				if (current === attempt) current = null;
				emitIdle();
				if (!disposed) host.notify("warning", capture);
				return;
			}
			let stream: TranscribeCpp.Stream | null = null;
			try {
				emit(attempt, modelStage !== null ? { phase: "preparing", detail: modelStage } : { phase: "preparing" });
				const loaded = await loadModel();
				if (disposed || current !== attempt || attempt.phase !== "preparing") return;
				if (loaded === null) {
					abortPrep();
					return;
				}
				try {
					pendingSession = loaded.instance.createSession();
					stream = await pendingSession.stream({ commitPolicy: "stable_prefix" });
				} catch (error) {
					const s = pendingSession;
					pendingSession = null;
					s?.dispose();
					if (loaded.selection.kind === "local") {
						if (model === loaded.instance) clearCachedModel();
						const detail = error instanceof Error ? error.message : String(error);
						throw new Error(
							`Selected local voice model failed to start streaming (${detail}). Choose a compatible streaming ASR .gguf file or switch to pinned Moonshine with /voice models.`,
						);
					}
					throw error;
				}
				if (disposed || current !== attempt || attempt.phase !== "preparing") {
					stream.reset();
					stream = null;
					const s = pendingSession;
					pendingSession = null;
					s?.dispose();
					return;
				}
				const child = spawn(capture.file, capture.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
				const ownedSession = pendingSession;
				const ownedStream = stream;
				pendingSession = null;
				stream = null;

				let feeding = Promise.resolve();
				let feedError: unknown = null;
				let aborted = false;
				let cleaned = false;
				let killGrace: ReturnType<typeof setTimeout> | undefined;
				let stderr = "";
				let carry: Buffer | null = null;
				let shown = "";

				const clearKillGrace = (): void => {
					clearTimeout(killGrace);
					killGrace = undefined;
				};
				const killChild = (signal?: NodeJS.Signals): void => {
					clearKillGrace();
					if (child.exitCode !== null || child.signalCode !== null) return;
					try {
						child.kill(signal);
					} catch {
						// Child exited before signal delivery.
						return;
					}
					killGrace = setTimeout(() => {
						killGrace = undefined;
						if (child.exitCode === null && child.signalCode === null) {
							try {
								child.kill("SIGKILL");
							} catch {
								// Child exited before the SIGKILL fallback fired.
							}
						}
					}, STOP_GRACE_MS);
					killGrace.unref?.();
				};
				const cleanup = (): void => {
					if (cleaned) return;
					cleaned = true;
					attempt.phase = "closed";
					if (current === attempt) current = null;
					ownedStream.reset();
					ownedSession.dispose();
				};

				attempt.phase = "listening";
				attempt.abort = () => {
					if (aborted) return;
					aborted = true;
					killChild();
					cleanup();
					emitIdle();
				};
				attempt.finish = () => {
					if (attempt.phase !== "listening" || aborted) return;
					attempt.phase = "stopping";
					emit(attempt, { phase: "stopping" });
					const closed = new Promise<void>((resolve) => {
						if (child.exitCode !== null || child.signalCode !== null) return resolve();
						child.once("close", () => resolve());
						child.once("error", () => resolve());
					});
					// SIGINT lets the recorder flush buffered audio; Windows has no POSIX signals.
					killChild(process.platform === "win32" ? undefined : "SIGINT");
					void (async () => {
						try {
							await closed;
							clearKillGrace();
							await feeding;
							if (aborted || disposed) return;
							if (feedError !== null) throw feedError;
							await ownedStream.finalize();
							if (aborted || disposed) return;
							const text = ownedStream.text.full.trim();
							cleanup();
							emitIdle();
							if (text) host.insert(text);
							else host.notify("info", "Dictation heard no speech.");
						} catch (error) {
							if (!aborted && !disposed) fail(error);
						} finally {
							cleanup();
						}
					})();
				};

				const died = (message: string): void => {
					if (aborted || disposed || attempt.phase !== "listening") return;
					aborted = true;
					cleanup();
					fail(new Error(message));
				};
				child.once("close", clearKillGrace);
				child.once("error", clearKillGrace);
				child.stderr.on("data", (chunk: Buffer) => {
					if (stderr.length < 4_096) stderr += chunk.toString("utf8");
				});
				child.stdout.on("data", (chunk: Buffer) => {
					if (aborted || disposed || feedError !== null) return;
					const bytes = carry ? Buffer.concat([carry, chunk]) : chunk;
					const even = bytes.length & ~1;
					carry = even < bytes.length ? bytes.subarray(even) : null;
					if (even === 0) return;
					// Fresh buffer per feed: native code reads it on a worker thread until feed() settles.
					const pcm = toFloat(bytes.subarray(0, even));
					feeding = feeding.then(async () => {
						if (aborted || disposed || feedError !== null) return;
						try {
							await ownedStream.feed(pcm);
							if (aborted || disposed || attempt.phase !== "listening") return;
							const text = ownedStream.text.full.trim();
							if (text !== shown) {
								shown = text;
								emit(attempt, { phase: "listening", preview: text });
							}
						} catch (error) {
							if (aborted || disposed || feedError !== null) return;
							feedError = error;
							if (attempt.phase === "listening") {
								aborted = true;
								killChild();
								cleanup();
								fail(error);
							}
						}
					});
				});
				child.once("error", (error) => died(`Could not start ${capture.file}: ${error.message}`));
				child.once("close", (code) => {
					const reason = stderr.match(/\S[^\r\n]*/u)?.[0]?.trim() ?? `${capture.file} exited with code ${code}`;
					died(`No microphone input: ${reason}`);
				});
				emit(attempt, { phase: "listening", preview: "" });
			} catch (error) {
				stream?.reset();
				const s = pendingSession;
				pendingSession = null;
				s?.dispose();
				if (current === attempt) {
					attempt.phase = "closed";
					current = null;
					fail(error);
				}
			}
		})();
	};

	return {
		phase() {
			return current === null || current.phase === "closed" ? "idle" : current.phase;
		},
		isBusy() {
			return (current !== null && current.phase !== "closed") || modelLoad !== null;
		},
		invalidateModel,
		press(at = performance.now()) {
			if (disposed) return;
			const active = current;
			if (active === null) {
				start(at);
				return;
			}
			if (active.phase === "stopping") return;
			active.finish();
		},
		release(at = performance.now()) {
			if (disposed || current === null) return;
			const active = current;
			if (active.pressedAt === null || active.phase === "stopping") return;
			const heldMs = at - active.pressedAt;
			active.pressedAt = null;
			if (heldMs >= HOLD_MS) active.finish();
		},
		start() {
			if (disposed || current !== null) return false;
			start(null);
			return true;
		},
		stop() {
			if (disposed || current === null || current.phase === "stopping" || current.phase === "closed") return false;
			current.finish();
			return true;
		},
		cancel() {
			if (disposed || current === null || current.phase === "closed") return false;
			current.abort();
			return true;
		},
		dispose() {
			disposed = true;
			modelGeneration += 1;
			current?.abort();
			clearCachedModel();
		},
	};
}
