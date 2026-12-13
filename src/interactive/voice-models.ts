// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * User-owned voice model selection for terminal dictation.
 * Stores either the pinned Moonshine model or an explicit absolute local streaming GGUF path with its
 * SHA-256 digest under `resolvePancodeDirs().data/voice/model.json` (mode 0600, atomic locked writes).
 * Never copies, deletes, or downloads arbitrary URLs.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { withStateFileLockSync } from "../core/state-file-lock.js";
import { isRecord } from "../core/type-guards.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import type { AskUserHandler, AskUserQuestion } from "../tools/ask-user.js";

const MODEL_SELECTION_VERSION = 1;
const MAX_SELECTION_BYTES = 16 * 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL/C1 control bytes in model paths.
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/u;
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

export const PINNED_VOICE_MODEL = {
	id: "moonshine-streaming-tiny-q8_0",
	file: "moonshine-streaming-tiny-Q8_0.gguf",
	url: "https://huggingface.co/handy-computer/moonshine-streaming-tiny-gguf/resolve/4125c28c22a76494162094ab3566387cd92fb2f5/moonshine-streaming-tiny-Q8_0.gguf",
	sha256: "930e4622ad3a24158b91406c30c977fa6a26b34cb32d6ac3e57cfb23383a869e",
} as const;

export type VoiceModelSelection =
	| { readonly kind: "pinned"; readonly id: typeof PINNED_VOICE_MODEL.id }
	| { readonly kind: "local"; readonly path: string; readonly sha256: string };

type ReadVoiceModelResult =
	| { readonly ok: true; readonly explicit: boolean; readonly path: string; readonly selection: VoiceModelSelection }
	| { readonly ok: false; readonly path: string; readonly error: string };

type VerifyLocalModelResult =
	| { readonly ok: true; readonly size: number }
	| { readonly ok: false; readonly reason: "cancelled" | "missing" | "mismatch" | "io"; readonly error: string };

export interface VoicePanelHost {
	readonly ask: AskUserHandler;
	readonly notify: (level: "info" | "warning", text: string) => void;
	readonly isDisposed: () => boolean;
}

interface VoiceModelsPickerHost extends VoicePanelHost {
	readonly isBusy: () => boolean;
	readonly onSelectionChanged: () => void;
}

type HashLocalFileResult =
	| { readonly ok: true; readonly sha256: string; readonly size: number }
	| { readonly ok: false; readonly reason: "cancelled" | "missing" | "io"; readonly error: string };

function voiceModelSelectionFilePath(): string {
	return join(resolvePancodeDirs().data, "voice", "model.json");
}

export function pinnedVoiceModelFilePath(): string {
	return join(resolvePancodeDirs().data, "voice", "models", PINNED_VOICE_MODEL.file);
}

export function voiceModelCacheKey(selection: VoiceModelSelection): string {
	if (selection.kind === "pinned") return `pinned:${selection.id}:${pinnedVoiceModelFilePath()}`;
	return `local:${selection.path}:${selection.sha256}`;
}

function validateLocalModelPath(raw: string): { ok: true; path: string } | { ok: false; error: string } {
	if (CONTROL_CHAR.test(raw)) {
		return { ok: false, error: "Local model path must not contain control characters." };
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return { ok: false, error: "Enter an explicit absolute path to a local .gguf model file." };
	}
	if (URL_SCHEME.test(trimmed)) {
		return { ok: false, error: "URLs are not supported; enter an explicit absolute local .gguf file path." };
	}
	if (!isAbsolute(trimmed)) {
		return { ok: false, error: "Enter an explicit absolute path (relative paths and ~ are not accepted)." };
	}
	const normalized = resolve(trimmed);
	if (!/\.gguf$/iu.test(normalized)) {
		return { ok: false, error: "Local voice model path must end with .gguf." };
	}
	return { ok: true, path: normalized };
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	return Object.keys(obj).every((key) => allowed.has(key));
}

const PINNED_KEYS = new Set(["version", "kind", "id"]);
const LOCAL_KEYS = new Set(["version", "kind", "path", "sha256"]);

/**
 * Read the user's private voice model selection.
 * Defaults to pinned Moonshine only when `model.json` does not exist yet; malformed or invalid files
 * return an error without falling back silently.
 */
export function readVoiceModelSelection(): ReadVoiceModelResult {
	const filePath = voiceModelSelectionFilePath();
	try {
		const st = statSync(filePath);
		if (!st.isFile()) return { ok: false, path: filePath, error: "selection path is not a regular file" };
		if (st.size > MAX_SELECTION_BYTES) {
			return { ok: false, path: filePath, error: "selection file exceeds the 16 KiB size limit" };
		}
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (!isRecord(parsed) || parsed.version !== MODEL_SELECTION_VERSION) {
			return { ok: false, path: filePath, error: "expected version 1 JSON" };
		}
		if (parsed.kind === "pinned") {
			if (!hasOnlyKeys(parsed, PINNED_KEYS) || parsed.id !== PINNED_VOICE_MODEL.id) {
				return { ok: false, path: filePath, error: "unsupported or malformed pinned model entry" };
			}
			return {
				ok: true,
				explicit: true,
				path: filePath,
				selection: { kind: "pinned", id: PINNED_VOICE_MODEL.id },
			};
		}
		if (parsed.kind === "local") {
			if (
				!hasOnlyKeys(parsed, LOCAL_KEYS) ||
				typeof parsed.path !== "string" ||
				typeof parsed.sha256 !== "string" ||
				!SHA256_HEX.test(parsed.sha256)
			) {
				return { ok: false, path: filePath, error: "malformed local model path or sha256 digest" };
			}
			const pathCheck = validateLocalModelPath(parsed.path);
			if (!pathCheck.ok || pathCheck.path !== parsed.path) {
				return { ok: false, path: filePath, error: "local model path must be a normalized absolute .gguf path" };
			}
			return {
				ok: true,
				explicit: true,
				path: filePath,
				selection: { kind: "local", path: parsed.path, sha256: parsed.sha256 },
			};
		}
		return { ok: false, path: filePath, error: "unknown model selection kind" };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return {
				ok: true,
				explicit: false,
				path: filePath,
				selection: { kind: "pinned", id: PINNED_VOICE_MODEL.id },
			};
		}
		const detail = error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : String(error);
		return { ok: false, path: filePath, error: detail };
	}
}

function saveVoiceModelSelection(selection: VoiceModelSelection): { ok: true } | { ok: false; error: string } {
	const filePath = voiceModelSelectionFilePath();
	try {
		const payload = `${JSON.stringify({ version: MODEL_SELECTION_VERSION, ...selection }, null, "\t")}\n`;
		withStateFileLockSync(filePath, () => {
			safeResourceWrite(filePath, payload, { mode: 0o600 });
		});
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Side-effect-free, non-downloading status summary for `/voice`, `/voice status`, and `/voice models`. */
export function formatVoiceModelStatus(loaded: ReadVoiceModelResult): string {
	if (!loaded.ok) return `invalid selection (${loaded.error}; run /voice models to recover)`;
	if (loaded.selection.kind === "pinned") {
		const tag = loaded.explicit ? "pinned" : "pinned, default";
		return existsSync(pinnedVoiceModelFilePath())
			? `${PINNED_VOICE_MODEL.file} (${tag}; present on disk; hash verified on start)`
			: `${PINNED_VOICE_MODEL.file} (${tag}; not downloaded; prompts before download)`;
	}
	const { path: modelPath, sha256 } = loaded.selection;
	const shortDigest = `sha256:${sha256.slice(0, 12)}`;
	const name = basename(modelPath);
	try {
		const st = statSync(modelPath);
		if (!st.isFile()) return `${name} (local, ${shortDigest}; not a regular file at ${modelPath}; run /voice models)`;
		if (st.size === 0) return `${name} (local, ${shortDigest}; empty file at ${modelPath}; run /voice models)`;
		return `${name} (local, ${shortDigest}; present at ${modelPath}; hash verified on start)`;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		const state = code === "ENOENT" ? "missing" : "unreadable";
		return `${name} (local, ${shortDigest}; ${state} at ${modelPath}; run /voice models)`;
	}
}

async function hashLocalRegularFile(filePath: string, shouldCancel?: () => boolean): Promise<HashLocalFileResult> {
	if (shouldCancel?.()) return { ok: false, reason: "cancelled", error: "Cancelled." };
	let preStat: Awaited<ReturnType<typeof stat>>;
	try {
		preStat = await stat(filePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return { ok: false, reason: "missing", error: "file not found" };
		return { ok: false, reason: "io", error: error instanceof Error ? error.message : String(error) };
	}
	if (shouldCancel?.()) return { ok: false, reason: "cancelled", error: "Cancelled." };
	if (!preStat.isFile()) return { ok: false, reason: "io", error: "path is not a regular file" };

	let fh: Awaited<ReturnType<typeof open>>;
	try {
		fh = await open(filePath, "r");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return { ok: false, reason: "missing", error: "file not found" };
		return { ok: false, reason: "io", error: error instanceof Error ? error.message : String(error) };
	}

	const hash = createHash("sha256");
	let totalBytes = 0;
	let stream: ReturnType<typeof fh.createReadStream> | null = null;
	try {
		const fdStat = await fh.stat();
		if (shouldCancel?.()) return { ok: false, reason: "cancelled", error: "Cancelled." };
		if (!fdStat.isFile()) return { ok: false, reason: "io", error: "path is not a regular file" };
		if (fdStat.size === 0) return { ok: false, reason: "io", error: "file is empty" };
		stream = fh.createReadStream({ autoClose: false });
		for await (const chunk of stream) {
			if (shouldCancel?.()) {
				stream.destroy();
				return { ok: false, reason: "cancelled", error: "Cancelled." };
			}
			const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
			totalBytes += buf.length;
			hash.update(buf);
		}
	} catch (error) {
		if (shouldCancel?.()) return { ok: false, reason: "cancelled", error: "Cancelled." };
		return { ok: false, reason: "io", error: error instanceof Error ? error.message : String(error) };
	} finally {
		stream?.destroy();
		await fh.close().catch(() => {
			// Close errors after completion or cancellation must not mask the hashing outcome.
		});
	}
	if (shouldCancel?.()) return { ok: false, reason: "cancelled", error: "Cancelled." };
	if (totalBytes === 0) return { ok: false, reason: "io", error: "file is empty" };
	return { ok: true, sha256: hash.digest("hex"), size: totalBytes };
}

/** Verify a selected local regular GGUF file asynchronously via streaming SHA-256 before loading or reusing it. */
export async function verifyLocalVoiceModel(
	selection: Extract<VoiceModelSelection, { kind: "local" }>,
	shouldCancel?: () => boolean,
): Promise<VerifyLocalModelResult> {
	const hashed = await hashLocalRegularFile(selection.path, shouldCancel);
	if (!hashed.ok) {
		if (hashed.reason === "cancelled") return hashed;
		if (hashed.reason === "missing") {
			return {
				ok: false,
				reason: "missing",
				error: `Selected voice model file is missing: ${selection.path}. Run /voice models to select the pinned Moonshine model or another local .gguf file.`,
			};
		}
		return {
			ok: false,
			reason: "io",
			error: `Selected voice model could not be read (${hashed.error}): ${selection.path}. Run /voice models to choose another model.`,
		};
	}
	if (hashed.sha256 !== selection.sha256) {
		return {
			ok: false,
			reason: "mismatch",
			error: `Selected voice model failed SHA-256 verification (file bytes changed): ${selection.path}. Run /voice models to re-confirm this file or switch to pinned Moonshine.`,
		};
	}
	return { ok: true, size: hashed.size };
}

function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

const VOICE_MODELS_BUSY_TEXT = "Close the active dialog before choosing a Voice model.";

export async function askVoiceQuestion(
	host: VoicePanelHost,
	question: AskUserQuestion,
	busyText: string,
): Promise<{ status: "ok"; option?: string; text?: string } | { status: "cancelled" | "unavailable" }> {
	const result = await host.ask([{ ...question, operator_only: true }]);
	if (host.isDisposed()) return { status: "cancelled" };
	if (result.unavailable === true) {
		host.notify("info", busyText);
		return { status: "unavailable" };
	}
	if (result.cancelled === true || result.answers.length === 0) return { status: "cancelled" };
	const answer = result.answers[0];
	const option = answer?.options?.[0];
	const text = answer?.value ?? answer?.answer;
	return {
		status: "ok",
		...(option !== undefined ? { option } : {}),
		...(text !== undefined ? { text } : {}),
	};
}

/** Local transient operator-only picker for `/voice models` and the Voice menu's `Models` action. */
export async function openVoiceModelsPicker(host: VoiceModelsPickerHost): Promise<void> {
	if (host.isDisposed()) return;
	if (host.isBusy()) {
		host.notify("info", "Wait until voice dictation is idle before changing the speech model.");
		return;
	}
	const loaded = readVoiceModelSelection();
	const currentLine = `Current: ${formatVoiceModelStatus(loaded)}`;
	const lines = [
		currentLine,
		...(!loaded.ok
			? [
					`Selection file: ${loaded.path}`,
					"Choose a model below to replace the invalid selection, or Close to leave it untouched.",
				]
			: []),
		"Choose the pinned Moonshine model or an explicit absolute local streaming ASR .gguf file verified by SHA-256.",
		"PanCode never downloads arbitrary URLs and never copies or deletes local model files.",
	];
	const isPinned = loaded.ok && loaded.selection.kind === "pinned";
	const reply = await askVoiceQuestion(
		host,
		{
			header: "Voice models",
			question: lines.join("\n"),
			fixedChoices: true,
			options: [
				{
					label: "Use pinned Moonshine",
					description: `${PINNED_VOICE_MODEL.file} (50 MB; pinned SHA-256${isPinned ? ", current" : ""})`,
				},
				{
					label: "Choose local .gguf file",
					description: "Enter an explicit absolute path; hashed asynchronously and confirmed before saving",
				},
				{ label: "Close", description: "Keep current model selection unchanged" },
			],
		},
		VOICE_MODELS_BUSY_TEXT,
	);
	if (reply.status !== "ok" || reply.option === undefined || reply.option === "Close") return;
	if (host.isDisposed()) return;
	if (host.isBusy()) {
		host.notify("info", "Wait until voice dictation is idle before changing the speech model.");
		return;
	}

	if (reply.option === "Use pinned Moonshine") {
		const saved = saveVoiceModelSelection({ kind: "pinned", id: PINNED_VOICE_MODEL.id });
		if (!saved.ok) {
			host.notify("warning", `Could not save voice model selection: ${saved.error}`);
			return;
		}
		host.onSelectionChanged();
		host.notify("info", `Voice model set to pinned Moonshine (${PINNED_VOICE_MODEL.file}).`);
		return;
	}

	if (reply.option !== "Choose local .gguf file") return;
	const pathReply = await askVoiceQuestion(
		host,
		{
			header: "Local voice model",
			question: [
				"Enter the explicit absolute path to a local streaming ASR .gguf model file.",
				"PanCode verifies the file by streaming SHA-256 and never copies or deletes it.",
			].join("\n"),
		},
		VOICE_MODELS_BUSY_TEXT,
	);
	if (pathReply.status !== "ok") return;
	const validated = validateLocalModelPath(pathReply.text ?? "");
	if (!validated.ok) {
		host.notify("warning", validated.error);
		return;
	}
	if (host.isBusy()) {
		host.notify("info", "Wait until voice dictation is idle before changing the speech model.");
		return;
	}
	const hashed = await hashLocalRegularFile(validated.path, () => host.isDisposed());
	if (host.isDisposed()) return;
	if (!hashed.ok) {
		if (hashed.reason !== "cancelled") {
			host.notify("warning", `Could not read local voice model (${hashed.error}): ${validated.path}`);
		}
		return;
	}
	const confirm = await askVoiceQuestion(
		host,
		{
			header: "Confirm local voice model",
			question: [
				"Use this local GGUF file for voice dictation?",
				`Path: ${validated.path}`,
				`Size: ${formatByteSize(hashed.size)}`,
				`SHA-256: ${hashed.sha256}`,
				"Only the path and digest are saved; PanCode verifies the digest before every use and never copies or deletes the file.",
			].join("\n"),
			fixedChoices: true,
			options: [
				{ label: "Save local model", description: "Record this path and require its SHA-256 digest to match on start" },
				{ label: "Cancel", description: "Keep current model selection unchanged" },
			],
		},
		VOICE_MODELS_BUSY_TEXT,
	);
	if (confirm.status !== "ok" || confirm.option !== "Save local model") return;
	if (host.isDisposed()) return;
	if (host.isBusy()) {
		host.notify("info", "Wait until voice dictation is idle before changing the speech model.");
		return;
	}
	const saved = saveVoiceModelSelection({ kind: "local", path: validated.path, sha256: hashed.sha256 });
	if (!saved.ok) {
		host.notify("warning", `Could not save voice model selection: ${saved.error}`);
		return;
	}
	host.onSelectionChanged();
	host.notify("info", `Voice model set to local ${basename(validated.path)} (sha256:${hashed.sha256.slice(0, 12)}).`);
}
