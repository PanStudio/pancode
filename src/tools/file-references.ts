// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import path from "node:path";
import { expandConfigPath } from "../core/resolve-config-value.js";
import type { ImageContent } from "../engine/types.js";
import { formatDimensionNote, resizeImage } from "../lib/image/image-resize.js";
import type { DocumentKind } from "./read-documents/index.js";
import { formatSize } from "./truncate.js";

interface FileReferenceDiagnostic {
	/** `info` marks a file that went in only in part, such as a PDF cut at the attachment cap. */
	type: "warning" | "error" | "info";
	message: string;
	path?: string;
}

interface FileReferenceResult {
	text: string;
	images: ImageContent[];
	diagnostics: FileReferenceDiagnostic[];
	/** Absolute files that were actually expanded into text or image context. */
	referencedPaths: string[];
}

interface FileReferenceOptions {
	cwd?: string;
	missing?: "error" | "leave";
	includeImages?: boolean;
	signal?: AbortSignal;
	/** Called before a PDF's text extraction starts, the one read slow enough to need a cancel hint. */
	onExtract?: (filePath: string) => void;
}

/** Attachment refusals are input errors, including when expansion happens after boot (#438). */
export class FileReferenceError extends Error {}

const DEFAULT_IMAGE_MAX_BASE64_BYTES = 4.5 * 1024 * 1024;
const MAX_SOURCE_IMAGE_BYTES = 20_000_000;
const BOUNDED_READ_CHUNK_BYTES = 64 * 1024;
/** Rendered PDF or archive text an attachment carries; read continues past it. */
const DOCUMENT_ATTACHMENT_MAX_BYTES = 32 * 1024;

/** Enough of a file to recognise an image or document signature (tar's sits at offset 257). */
const SIGNATURE_BYTES = 4096;

/**
 * Largest text file an `@path` reference inlines whole, the same ceiling the ACP
 * server puts on an embedded resource. A bigger file is named instead, so one
 * reference cannot fill the context window before the turn starts (#438).
 */
export const INLINE_TEXT_MAX_BYTES = 256 * 1024;

interface InlineFileReference {
	start: number;
	end: number;
	raw: string;
	fileArg: string;
	quoted: boolean;
}

function decodeQuotedFileArg(input: string, start: number, quote: '"' | "'"): { value: string; end: number } | null {
	let value = "";
	let escaped = false;
	for (let index = start; index < input.length; index += 1) {
		const character = input[index] ?? "";
		if (escaped) {
			value += character;
			escaped = false;
			continue;
		}
		if (character === "\\") {
			escaped = true;
			continue;
		}
		if (character === quote) return { value, end: index + 1 };
		value += character;
	}
	return null;
}

/** Scanner shared by sync and async expansion; quoted references may contain spaces. */
function inlineFileReferences(input: string): InlineFileReference[] {
	const references: InlineFileReference[] = [];
	for (let start = 0; start < input.length; start += 1) {
		if (input[start] !== "@" || (start > 0 && !/\s/u.test(input[start - 1] ?? ""))) continue;
		const next = input[start + 1];
		if (next === '"' || next === "'") {
			const decoded = decodeQuotedFileArg(input, start + 2, next);
			if (!decoded || decoded.value.length === 0) continue;
			references.push({
				start,
				end: decoded.end,
				raw: input.slice(start, decoded.end),
				fileArg: decoded.value,
				quoted: true,
			});
			start = decoded.end - 1;
			continue;
		}
		let end = start + 1;
		while (end < input.length && !/\s/u.test(input[end] ?? "")) end += 1;
		if (end === start + 1) continue;
		references.push({
			start,
			end,
			raw: input.slice(start, end),
			fileArg: input.slice(start + 1, end),
			quoted: false,
		});
		start = end - 1;
	}
	return references;
}

function renderTextFile(filePath: string, content: string): string {
	return `<file name="${filePath}">\n${content}\n</file>\n`;
}

function renderImageFile(filePath: string, content = ""): string {
	return `<file name="${filePath}">${content}</file>\n`;
}

/** A referenced file whose bytes are not inlined: the block says what it is and how to read it. */
function notInlined(filePath: string, note: string, warning: string): FileReferenceResult {
	return result(
		`<file name="${filePath}">[${note}]</file>\n`,
		[{ type: "warning", message: warning, path: filePath }],
		[],
		[filePath],
	);
}

function nonBlockingReadFlags(noFollow: boolean): number {
	if (process.platform === "win32") return constants.O_RDONLY;
	return constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (noFollow ? (constants.O_NOFOLLOW ?? 0) : 0);
}

async function readHandleBounded(
	handle: FileHandle,
	maxBytes: number,
	signal?: AbortSignal,
	prefix?: Buffer,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; reason: "too-large" | "aborted"; size?: number }> {
	const chunks: Buffer[] = prefix && prefix.byteLength > 0 ? [prefix] : [];
	let total = prefix?.byteLength ?? 0;
	if (total > maxBytes) return { ok: false, reason: "too-large", size: total };
	const limit = maxBytes + 1;
	while (total < limit) {
		if (signal?.aborted) return { ok: false, reason: "aborted" };
		const toRead = Math.min(BOUNDED_READ_CHUNK_BYTES, limit - total);
		const buf = Buffer.allocUnsafe(toRead);
		const { bytesRead } = await handle.read(buf, 0, toRead, null);
		if (bytesRead === 0) break;
		chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
		total += bytesRead;
	}
	if (total > maxBytes) return { ok: false, reason: "too-large", size: total };
	return { ok: true, bytes: chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, total) };
}

type BoundedRegularFileRead =
	| { ok: true; bytes: Buffer }
	| { ok: false; reason: "not-file" | "too-large" | "aborted"; size?: number };

/**
 * Open and read a regular file without blocking on FIFOs or exceeding `maxBytes`
 * even if the file grows or is replaced after stat.
 */
export async function readBoundedRegularFile(
	filePath: string,
	maxBytes: number,
	options?: { noFollow?: boolean; signal?: AbortSignal },
): Promise<BoundedRegularFileRead> {
	if (options?.signal?.aborted) return { ok: false, reason: "aborted" };
	let handle: FileHandle;
	try {
		handle = await open(filePath, nonBlockingReadFlags(options?.noFollow === true));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EISDIR") return { ok: false, reason: "not-file" };
		throw err;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) return { ok: false, reason: "not-file" };
		if (info.size > maxBytes) return { ok: false, reason: "too-large", size: info.size };
		return await readHandleBounded(handle, maxBytes, options?.signal);
	} finally {
		await handle.close();
	}
}

async function readSignatureFromHandle(handle: FileHandle, size: number): Promise<Buffer> {
	const bytes = Buffer.alloc(Math.min(size, SIGNATURE_BYTES));
	let filled = 0;
	while (filled < bytes.length) {
		const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, null);
		if (bytesRead === 0) break;
		filled += bytesRead;
	}
	return bytes.subarray(0, filled);
}

function result(
	text: string,
	diagnostics: FileReferenceDiagnostic[] = [],
	images: ImageContent[] = [],
	referencedPaths: string[] = [],
): FileReferenceResult {
	return { text, diagnostics, images, referencedPaths };
}

export function detectSupportedImageMimeType(bytes: Buffer): string | null {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	const signature = bytes.subarray(0, 6).toString("ascii");
	if (signature === "GIF87a" || signature === "GIF89a") return "image/gif";
	if (
		bytes.length >= 12 &&
		bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
		bytes.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	return null;
}

/** Documents read renders to text before windowing: by extension for notebooks, by magic bytes otherwise. */
export function detectDocumentKind(filePath: string, first: Buffer): DocumentKind | null {
	if (path.extname(filePath).toLowerCase() === ".ipynb") return "notebook";
	if (first.toString("latin1", 0, 5) === "%PDF-") return "pdf";
	if (
		first[0] === 0x50 &&
		first[1] === 0x4b &&
		(first[2] === 3 || first[2] === 5) &&
		(first[3] === 4 || first[3] === 6)
	) {
		return "zip";
	}
	if (first[0] === 0x1f && first[1] === 0x8b) return "gzip";
	if (first.length >= 262 && first.toString("latin1", 257, 262) === "ustar") return "tar";
	return null;
}

/**
 * An archive reference becomes the listing `read` would show on its first call,
 * bounded like a PDF attachment, with the read call that continues it. A
 * damaged archive names the file and the reason instead.
 */
async function renderArchiveReference(
	filePath: string,
	kind: "zip" | "tar" | "gzip",
	size: number,
	signal: AbortSignal | undefined,
): Promise<FileReferenceResult> {
	const { renderDocument, windowDocument } = await import("./read-documents/index.js");
	const request = { numbered: false, offset: 1, limit: null, tail: null, signal };
	const handle = await open(filePath, "r");
	let rendered: Awaited<ReturnType<typeof renderDocument>>;
	try {
		rendered = await renderDocument(kind, filePath, handle, size, request);
	} finally {
		await handle.close();
	}
	signal?.throwIfAborted();
	const view = "error" in rendered ? rendered : windowDocument(rendered.text, request, DOCUMENT_ATTACHMENT_MAX_BYTES);
	if ("error" in view) {
		return notInlined(
			filePath,
			`${kind} archive (${formatSize(size)}), not inlined: ${view.error}`,
			`${kind} archive could not be rendered: ${view.error}`,
		);
	}
	const more =
		view.next === undefined
			? ""
			: `\n[showing ${view.shownCount} of ${view.totalCount} rendered lines; continue with read on this path, ${view.next}]`;
	return result(renderTextFile(filePath, `${view.output}${more}`), [], [], [filePath]);
}

/** Shared tool image encoding; the cap counts base64 bytes actually sent. */
export async function prepareBoundedImage(bytes: Buffer, maxBytes: number): Promise<ImageContent | null> {
	const mimeType = detectSupportedImageMimeType(bytes);
	if (mimeType === null || maxBytes <= 0) return null;
	const original: ImageContent = { type: "image", mimeType, data: bytes.toString("base64") };
	const resized = await resizeImage(original, { maxBytes });
	if (resized) return { type: "image", mimeType: resized.mimeType, data: resized.data };
	return Buffer.byteLength(original.data) <= maxBytes ? original : null;
}

async function readFileReferenceAsync(fileArg: string, options: FileReferenceOptions): Promise<FileReferenceResult> {
	options.signal?.throwIfAborted();
	const filePath = expandConfigPath(fileArg, options.cwd === undefined ? undefined : { cwd: options.cwd });
	const errorText = options.missing === "leave" ? `@${fileArg}` : "";
	let handle: FileHandle;
	try {
		handle = await open(filePath, nonBlockingReadFlags(false));
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			if (options.missing === "leave") return result(`@${fileArg}`);
			return result("", [{ type: "error", message: `file not found: ${filePath}`, path: filePath }]);
		}
		if (code === "EISDIR") {
			return result(errorText, [{ type: "error", message: `not a file: ${filePath}`, path: filePath }]);
		}
		const reason = err instanceof Error ? err.message : String(err);
		return result(errorText, [{ type: "error", message: `file could not be stat'ed: ${reason}`, path: filePath }]);
	}
	let isPdf = path.extname(filePath).toLowerCase() === ".pdf";
	let statSize = 0;
	let signature: Buffer;
	let kind: DocumentKind | null;
	let closed = false;
	const closeHandle = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		await handle.close();
	};
	try {
		let stat: Awaited<ReturnType<FileHandle["stat"]>>;
		try {
			stat = await handle.stat();
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			return result(errorText, [{ type: "error", message: `file could not be stat'ed: ${reason}`, path: filePath }]);
		}
		if (!stat.isFile()) {
			return result(errorText, [{ type: "error", message: `not a file: ${filePath}`, path: filePath }]);
		}
		statSize = stat.size;
		if (statSize === 0)
			return result(options.missing === "leave" ? renderTextFile(filePath, "") : "", [], [], [filePath]);
		// Classify from the first bytes, so a large file is not read into memory just to be named (#438).
		signature = await readSignatureFromHandle(handle, statSize);
		kind = detectDocumentKind(filePath, signature);
		isPdf ||= kind === "pdf";
		if (isPdf) {
			await closeHandle();
			// PDF bytes are not text context; share read's bounded page extraction (#438).
			const [{ pdfTextHeader, renderPdf }, { truncateUtf8 }] = await Promise.all([
				import("./read-documents/pdf.js"),
				import("./truncate-utf8.js"),
			]);
			options.onExtract?.(filePath);
			const rendered = await renderPdf(filePath, {
				numbered: false,
				offset: 1,
				limit: null,
				tail: null,
				signal: options.signal,
			});
			options.signal?.throwIfAborted();
			if ("error" in rendered) throw new Error(rendered.error);
			let content = rendered.text;
			if (Buffer.byteLength(content) > DOCUMENT_ATTACHMENT_MAX_BYTES) {
				const marker = (lastPage: string) =>
					`\n[PDF attachment truncated at 32 KiB; included pages 1-${lastPage}, final page may be partial; use read with pages to inspect more.]`;
				content = truncateUtf8(content, DOCUMENT_ATTACHMENT_MAX_BYTES - Buffer.byteLength(marker("50")), "");
				const lastPage = rendered.pageStarts?.filter((page) => page.offset <= content.length).at(-1)?.page ?? 0;
				// The header must agree with the marker; the rebuilt one is never longer, so the cap holds (#438).
				const firstPage = rendered.pageStarts?.[0]?.page;
				const { headerLength, pageCount } = rendered;
				if (pageCount !== undefined && headerLength !== undefined && firstPage !== undefined && lastPage >= firstPage) {
					const header = pdfTextHeader(path.basename(filePath), pageCount, firstPage, lastPage);
					content = header + content.slice(headerLength);
				}
				content += marker(String(lastPage));
				const of = rendered.pageCount !== undefined ? ` of ${rendered.pageCount}` : "";
				return result(
					renderTextFile(filePath, content),
					[{ type: "info", message: `the first ${lastPage}${of} pages`, path: filePath }],
					[],
					[filePath],
				);
			}
			return result(renderTextFile(filePath, content), [], [], [filePath]);
		}
		const imageMimeType = detectSupportedImageMimeType(signature);
		if (imageMimeType) {
			if (options.includeImages !== true) return result(`@${fileArg}`);
			const imageTooLarge = (actualBytes: number): FileReferenceResult => {
				const actualSize = formatSize(actualBytes);
				return result(
					renderImageFile(
						filePath,
						`[Image omitted: source image (${actualSize}) exceeds the ${formatSize(MAX_SOURCE_IMAGE_BYTES)} limit.]`,
					),
					[{ type: "warning", message: `image too large to include (${actualSize})`, path: filePath }],
					[],
					[filePath],
				);
			};
			if (statSize > MAX_SOURCE_IMAGE_BYTES) return imageTooLarge(statSize);

			const imageRead = await readHandleBounded(handle, MAX_SOURCE_IMAGE_BYTES, options.signal, signature);
			if (!imageRead.ok) {
				if (imageRead.reason === "aborted") options.signal?.throwIfAborted();
				return imageTooLarge(imageRead.size ?? statSize);
			}
			const originalImage: ImageContent = {
				type: "image",
				mimeType: imageMimeType,
				data: imageRead.bytes.toString("base64"),
			};

			const resized = await resizeImage(originalImage);
			if (!resized) {
				if (Buffer.byteLength(originalImage.data, "utf-8") < DEFAULT_IMAGE_MAX_BASE64_BYTES) {
					return result(renderImageFile(filePath), [], [originalImage], [filePath]);
				}
				return result(
					renderImageFile(filePath, "[Image omitted: could not be resized below the inline image size limit.]"),
					[],
					[],
					[filePath],
				);
			}

			return result(
				renderImageFile(filePath, formatDimensionNote(resized)),
				[],
				[{ type: "image", mimeType: resized.mimeType, data: resized.data }],
				[filePath],
			);
		}
		if (kind === "zip" || kind === "tar" || kind === "gzip") {
			await closeHandle();
			return await renderArchiveReference(filePath, kind, statSize, options.signal);
		}
		// A binary or oversized file is named, not refused, so the model can still inspect it with its tools (#438).
		const size = formatSize(statSize);
		const binary = () =>
			notInlined(
				filePath,
				`binary file (${size}), not inlined; inspect it with run_script and a library for its format`,
				`a binary file, not text (${size})`,
			);
		if (signature.includes(0)) return binary();
		if (statSize > INLINE_TEXT_MAX_BYTES) {
			return notInlined(
				filePath,
				`text file (${size}) is larger than the ${formatSize(INLINE_TEXT_MAX_BYTES)} inline limit, not inlined; read it in windows with read and offset/limit`,
				`too large to include (${size})`,
			);
		}
		const textRead = await readHandleBounded(handle, INLINE_TEXT_MAX_BYTES, options.signal, signature);
		if (!textRead.ok) {
			if (textRead.reason === "aborted") options.signal?.throwIfAborted();
			const actualSize = formatSize(textRead.size ?? statSize);
			return notInlined(
				filePath,
				`text file (${actualSize}) is larger than the ${formatSize(INLINE_TEXT_MAX_BYTES)} inline limit, not inlined; read it in windows with read and offset/limit`,
				`too large to include (${actualSize})`,
			);
		}
		// Match read's NUL-based binary check; encoding mismatches and ANSI logs remain text (#438).
		if (textRead.bytes.includes(0)) return binary();
		return result(renderTextFile(filePath, textRead.bytes.toString("utf8")), [], [], [filePath]);
	} catch (err) {
		options.signal?.throwIfAborted();
		const reason = err instanceof Error ? err.message : String(err);
		if (isPdf) throw new FileReferenceError(`PDF attachment ${filePath} could not be extracted: ${reason}`);
		return result(errorText, [{ type: "error", message: `file could not be read: ${reason}`, path: filePath }]);
	} finally {
		await closeHandle();
	}
}

export async function readFileArgsAsync(
	fileArgs: ReadonlyArray<string>,
	options: FileReferenceOptions = {},
): Promise<FileReferenceResult> {
	const diagnostics: FileReferenceDiagnostic[] = [];
	const images: ImageContent[] = [];
	const referencedPaths: string[] = [];
	let text = "";
	for (const fileArg of fileArgs) {
		const ref = await readFileReferenceAsync(fileArg, {
			...options,
			missing: options.missing ?? "error",
			includeImages: true,
		});
		text += ref.text;
		images.push(...ref.images);
		diagnostics.push(...ref.diagnostics);
		referencedPaths.push(...ref.referencedPaths);
	}
	return { text, images, diagnostics, referencedPaths };
}

function splitTrailingPunctuation(token: string): { fileArg: string; suffix: string } {
	const match = token.match(/^(.+?)([),.;:!?]+)$/);
	if (!match?.[1] || !match[2]) return { fileArg: token, suffix: "" };
	const candidate = match[1];
	const suffix = match[2];
	const ext = path.extname(candidate);
	if (ext.length === 0 && suffix.startsWith(".")) return { fileArg: token, suffix: "" };
	return { fileArg: candidate, suffix };
}

export async function expandInlineFileReferencesAsync(
	input: string,
	options: FileReferenceOptions = {},
): Promise<FileReferenceResult> {
	const diagnostics: FileReferenceDiagnostic[] = [];
	const images: ImageContent[] = [];
	const referencedPaths: string[] = [];
	let text = "";
	let lastIndex = 0;
	for (const reference of inlineFileReferences(input)) {
		text += input.slice(lastIndex, reference.start);

		const direct = await readFileReferenceAsync(reference.fileArg, {
			...options,
			missing: "leave",
			includeImages: options.includeImages === true,
		});
		if (direct.text !== `@${reference.fileArg}`) {
			diagnostics.push(...direct.diagnostics);
			images.push(...direct.images);
			referencedPaths.push(...direct.referencedPaths);
			text += direct.text;
			lastIndex = reference.end;
			continue;
		}

		const { fileArg, suffix } = reference.quoted
			? { fileArg: reference.fileArg, suffix: "" }
			: splitTrailingPunctuation(reference.fileArg);
		if (fileArg === reference.fileArg) {
			diagnostics.push(...direct.diagnostics);
			text += reference.raw;
			lastIndex = reference.end;
			continue;
		}

		const stripped = await readFileReferenceAsync(fileArg, {
			...options,
			missing: "leave",
			includeImages: options.includeImages === true,
		});
		if (stripped.text === `@${fileArg}`) {
			diagnostics.push(...(stripped.diagnostics.length > 0 ? stripped.diagnostics : direct.diagnostics));
			text += reference.raw;
			lastIndex = reference.end;
			continue;
		}
		diagnostics.push(...stripped.diagnostics);
		images.push(...stripped.images);
		referencedPaths.push(...stripped.referencedPaths);
		text += `${stripped.text}${suffix}`;
		lastIndex = reference.end;
	}
	text += input.slice(lastIndex);
	return { text, images, diagnostics, referencedPaths };
}
