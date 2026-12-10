// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Terminal dictation: Ctrl+Space records the microphone, streams it through transcribe.cpp and puts the transcript in
 * the composer for review, never sending it. Nothing here loads until the first press. The engine (about 70 MB with
 * its native library) is a per-user component like the Copilot and Claude SDKs, installed on first use with the
 * host's npm, so no bundle carries it. The speech model is a pinned download into the cache dir. transcribe.cpp takes
 * PCM and captures no audio, so the recorder is the first of the platform's own capture programs on PATH.
 */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import type * as TranscribeCpp from "transcribe-cpp";
import { GLYPH } from "../core/glyphs.js";
import { loadPinnedAsset } from "../core/pinned-asset.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import { stageNpmComponent } from "../domains/install/component-npm-stage.js";
import { componentInstallDir, componentSearchDirs, usesOperatorComponents } from "../domains/install/components.js";
import { inspectInstallation } from "../domains/install/install-method.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";

const ENGINE_PACKAGE = "transcribe-cpp";
const ENGINE_VERSION = "0.6.0";
// The package exports only an `import` condition, so require.resolve cannot find it; the pinned version fixes the entry.
const ENGINE_ENTRY = join("node_modules", ENGINE_PACKAGE, "dist", "index.js");

// English streaming model: 50 MB, 4.5% WER on LibriSpeech test-clean, about 50x real time on a laptop CPU.
const MODEL_REVISION = "4125c28c22a76494162094ab3566387cd92fb2f5";
const MODEL_FILE = "moonshine-streaming-tiny-Q8_0.gguf";
const MODEL_SHA256 = "930e4622ad3a24158b91406c30c977fa6a26b34cb32d6ac3e57cfb23383a869e";

const SAMPLE_RATE = 16_000;
/** A kitty release this long after the starting press ends a hold; a quicker one was a tap. */
const HOLD_MS = 400;
/** Legacy terminals repeat a held key as fresh presses: the first after the OS repeat delay, then this close together. */
const REPEAT_DELAY_MS = 700;
const REPEAT_GAP_MS = 150;
/** No repeat for this long means a held key was let go. */
const REPEAT_RELEASE_MS = 250;
const STOP_GRACE_MS = 1_500;

export interface DictationHost {
	keyLabel(): string;
	/** The live microphone line for the footer, or null when the microphone is off. */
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

type Engine = typeof TranscribeCpp;
type Recording = {
	recorder: ChildProcessByStdio<null, Readable, Readable>;
	stream: TranscribeCpp.Stream;
	session: TranscribeCpp.Session;
	feeding: Promise<unknown>;
	startedAt: number;
	lastPressAt: number;
	releaseTimer?: ReturnType<typeof setTimeout>;
	stopping: boolean;
};

function engineEntry(): string | null {
	// A checkout or a package-local install carries it as a dev dependency; a bundle never does.
	for (const prefix of [...componentSearchDirs(ENGINE_PACKAGE, ENGINE_VERSION), inspectInstallation().root]) {
		const entry = join(prefix, ENGINE_ENTRY);
		if (existsSync(entry)) return entry;
	}
	return null;
}

/** transcribe.cpp publishes native builds for glibc Linux x64/arm64, Windows x64 and macOS. */
function engineUnsupported(): string | null {
	const { platform, arch } = process;
	const glibc = (process.report.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header
		?.glibcVersionRuntime;
	const supported =
		(platform === "linux" && (arch === "x64" || arch === "arm64") && glibc !== undefined) ||
		(platform === "win32" && arch === "x64") ||
		platform === "darwin";
	return supported ? null : `Dictation's speech engine has no build for ${platform}-${arch}${glibc ? "" : " (musl)"}.`;
}

function installEngine(): Promise<string> {
	return stageNpmComponent({
		target: componentInstallDir(ENGINE_PACKAGE, ENGINE_VERSION),
		packageName: ENGINE_PACKAGE,
		version: ENGINE_VERSION,
		// npm installs only this host's native package. koffi's install hook is skipped: its binaries are prebuilt.
		npmArgs: ["--include=optional", "--ignore-scripts"],
		lockTimeoutMs: 10 * 60_000,
		isInstalled: (target) => existsSync(join(target, ENGINE_ENTRY)),
		npmFailureMessage: (result) => `Installing the dictation engine failed: ${result.stderr || result.stdout}`,
		// Checked on disk, not by importing: a loaded native library would pin the staging dir on Windows.
		afterNpm: async ({ staging }) => {
			const natives = join(staging, "node_modules", "@transcribe-cpp");
			if (!existsSync(natives) || readdirSync(natives).length === 0)
				throw new Error(`npm installed no native ${ENGINE_PACKAGE} build for ${process.platform}-${process.arch}.`);
		},
	});
}

/** Why no microphone can be reached from here, before trying one. */
function audioUnreachable(env: NodeJS.ProcessEnv = process.env): string | null {
	// A PulseAudio server named explicitly (WSLg, SSH forwarding) reaches a real device.
	if (env.PULSE_SERVER) return null;
	if (env.SSH_CONNECTION || env.SSH_TTY)
		return "Dictation records the machine PanCode runs on, and this session is over SSH. Dictate in a local PanCode.";
	if (process.platform === "linux" && env.WSL_DISTRO_NAME && !existsSync("/mnt/wslg/PulseServer"))
		return "WSL has no audio server here. Dictation needs WSLg's PulseAudio (wsl --update) or a PULSE_SERVER.";
	return null;
}

/** The first capture program on PATH, writing 16 kHz mono signed 16-bit PCM to stdout. */
function findRecorder(): { file: string; args: string[] } | null {
	const rate = String(SAMPLE_RATE);
	const sox = [
		"sox",
		["-q", "-d", "-t", "raw", "-b", "16", "-e", "signed-integer", "-r", rate, "-c", "1", "-"],
	] as const;
	const ffmpeg = (input: string[]) =>
		["ffmpeg", ["-loglevel", "error", "-nostdin", ...input, "-ac", "1", "-ar", rate, "-f", "s16le", "-"]] as const;
	const candidates =
		process.platform === "linux"
			? [
					["pw-record", ["--rate", rate, "--channels", "1", "--format", "s16", "-"]] as const,
					["parecord", ["--raw", "--format=s16le", `--rate=${rate}`, "--channels=1", "--latency-msec=100"]] as const,
					["arecord", ["-q", "-t", "raw", "-f", "S16_LE", "-r", rate, "-c", "1"]] as const,
					sox,
					ffmpeg(["-f", "pulse", "-i", "default"]),
				]
			: process.platform === "darwin"
				? [sox, ffmpeg(["-f", "avfoundation", "-i", ":0"])]
				: [sox];
	for (const [name, args] of candidates) {
		const file = findExecutableOnPath(name);
		if (file) return { file, args: [...args] };
	}
	return null;
}

function recorderAdvice(): string {
	if (process.platform === "linux")
		return "Dictation needs a recorder on PATH: pw-record (PipeWire), parecord (PulseAudio), arecord (ALSA), sox or ffmpeg.";
	if (process.platform === "darwin") return "Dictation needs sox or ffmpeg on PATH to reach the microphone.";
	return "Dictation needs sox on PATH to reach the microphone.";
}

function toFloat(bytes: Buffer): Float32Array {
	const pcm = new Float32Array(bytes.length >> 1);
	for (let i = 0; i < pcm.length; i += 1) pcm[i] = bytes.readInt16LE(i * 2) / 32_768;
	return pcm;
}

function firstLine(text: string): string {
	return (
		text
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? ""
	);
}

export function createDictation(host: DictationHost): Dictation {
	let engine: Engine | null = null;
	let model: TranscribeCpp.TranscribeModel | null = null;
	let preparing = false;
	let recording: Recording | null = null;
	let disposed = false;

	const loadModel = async (): Promise<TranscribeCpp.TranscribeModel | null> => {
		if (model) return model;
		const unsupported = engineUnsupported();
		if (unsupported) throw new Error(unsupported);
		let entry = engineEntry();
		if (entry === null) {
			if (usesOperatorComponents()) throw new Error("Dictation's speech engine is not installed for this run.");
			const ok = await host.confirm(
				`Dictation needs the transcribe.cpp speech engine (${ENGINE_PACKAGE}@${ENGINE_VERSION}, about 70 MB) and an English speech model (50 MB), each downloaded once. Install them now?`,
			);
			if (!ok) return null;
			host.status(`Installing the speech engine${GLYPH.ellipsis}`);
			await installEngine();
			entry = engineEntry();
			if (entry === null) throw new Error("The speech engine installed but could not be found.");
		}
		engine ??= (await import(pathToFileURL(entry).href)) as Engine;
		const path = join(resolvePancodeDirs().cache, "dictation", MODEL_FILE);
		if (!existsSync(path)) host.status(`Downloading the speech model (50 MB)${GLYPH.ellipsis}`);
		await loadPinnedAsset(
			{
				label: "the dictation speech model",
				url: `https://huggingface.co/handy-computer/moonshine-streaming-tiny-gguf/resolve/${MODEL_REVISION}/${MODEL_FILE}`,
				sha256: MODEL_SHA256,
				path,
			},
			{ timeoutMs: 10 * 60_000 },
		);
		host.status(`Loading the speech model${GLYPH.ellipsis}`);
		model = await engine.TranscribeModel.load(path);
		return model;
	};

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

	const start = async (): Promise<void> => {
		const unreachable = audioUnreachable();
		if (unreachable) return host.notify("warning", unreachable);
		const recorder = findRecorder();
		if (recorder === null) return host.notify("warning", recorderAdvice());
		preparing = true;
		try {
			const loaded = await loadModel();
			if (loaded === null || disposed) return host.status(null);
			const session = loaded.createSession();
			const stream = await session.stream({ commitPolicy: "stable_prefix" });
			const child = spawn(recorder.file, recorder.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
			const now = performance.now();
			const current: Recording = {
				recorder: child,
				stream,
				session,
				feeding: Promise.resolve(),
				startedAt: now,
				lastPressAt: now,
				stopping: false,
			};
			recording = current;
			let stderr = "";
			let carry: Buffer | null = null;
			let shown = "";
			child.stderr.on("data", (chunk: Buffer) => {
				if (stderr.length < 4_096) stderr += chunk.toString("utf8");
			});
			child.stdout.on("data", (chunk: Buffer) => {
				const bytes = carry ? Buffer.concat([carry, chunk]) : chunk;
				const even = bytes.length & ~1;
				carry = even < bytes.length ? bytes.subarray(even) : null;
				// A fresh buffer per feed: the engine reads it on a worker thread until the feed settles.
				const pcm = toFloat(bytes.subarray(0, even));
				current.feeding = current.feeding.then(async () => {
					await stream.feed(pcm);
					const text = stream.text.full.trim();
					if (current.stopping || text === shown) return;
					shown = text;
					listening(text);
				});
			});
			child.once("error", (error) => {
				if (recording !== current) return;
				recording = null;
				stream.reset();
				session.dispose();
				fail(new Error(`Could not start ${recorder.file}: ${error.message}`));
			});
			child.once("close", (code) => {
				if (recording !== current || current.stopping) return;
				recording = null;
				stream.reset();
				session.dispose();
				const reason = firstLine(stderr) || `${recorder.file} exited with code ${code}`;
				fail(new Error(`No microphone input: ${reason}`));
			});
			listening("");
		} catch (error) {
			fail(error);
		} finally {
			preparing = false;
		}
	};

	const stop = async (current: Recording): Promise<void> => {
		if (current.stopping) return;
		current.stopping = true;
		clearTimeout(current.releaseTimer);
		host.status(`Transcribing${GLYPH.ellipsis}`);
		const closed = new Promise<void>((resolve) => {
			if (current.recorder.exitCode !== null || current.recorder.signalCode !== null) resolve();
			else current.recorder.once("close", () => resolve());
		});
		// SIGINT lets the recorder flush what it buffered; Windows has no signals and terminates.
		current.recorder.kill(process.platform === "win32" ? undefined : "SIGINT");
		const grace = setTimeout(() => current.recorder.kill("SIGKILL"), STOP_GRACE_MS);
		try {
			await closed;
			clearTimeout(grace);
			await current.feeding;
			await current.stream.finalize();
			const text = current.stream.text.full.trim();
			host.status(null);
			if (text) host.insert(text);
			else host.notify("info", "Dictation heard no speech.");
		} catch (error) {
			fail(error);
		} finally {
			clearTimeout(grace);
			current.stream.reset();
			current.session.dispose();
			if (recording === current) recording = null;
		}
	};

	return {
		press() {
			if (disposed || preparing) return;
			const current = recording;
			if (current === null) {
				void start();
				return;
			}
			if (current.stopping) return;
			const now = performance.now();
			const sinceLast = now - current.lastPressAt;
			current.lastPressAt = now;
			if (sinceLast < REPEAT_GAP_MS || now - current.startedAt < REPEAT_DELAY_MS) {
				// A held key in a terminal without release events: stop once the repeats stop.
				clearTimeout(current.releaseTimer);
				current.releaseTimer = setTimeout(() => void stop(current), REPEAT_RELEASE_MS);
				current.releaseTimer.unref?.();
				return;
			}
			void stop(current);
		},
		release() {
			const current = recording;
			if (current && performance.now() - current.startedAt >= HOLD_MS) void stop(current);
		},
		dispose() {
			disposed = true;
			if (recording) {
				recording.stopping = true;
				recording.recorder.kill();
				recording.stream.reset();
				recording.session.dispose();
				recording = null;
			}
			model?.dispose();
			model = null;
		},
	};
}
