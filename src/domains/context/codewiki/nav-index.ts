// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Compact, zero-copy transferable navigation index built in the codewiki worker.
 *
 * Packing files, symbols, and edges into one 4-byte-aligned ArrayBuffer with
 * code-point-sorted string tables and CSR adjacency arrays eliminates both the
 * ~100k-object structured-clone stall across worker_threads and main-thread
 * O(N log N) localeCompare / O(d^2) array-includes indexing.
 */
import { compareCodepoints } from "../../../core/ordering.js";
import { FETCHED_GRAMMARS } from "./grammar-assets.js";
import type { Codewiki, CodewikiFile, CodewikiSymbol } from "./schema.js";

export interface NavIndex {
	readonly pathCount: number;
	readonly paths: readonly string[];
	readonly missingGrammarFiles: ReadonlyArray<Pick<CodewikiFile, "lang" | "grammarMissing">>;
	fileById(id: string): CodewikiFile | undefined;
	fileByPath(path: string): CodewikiFile | undefined;
	fileIdsForSymbol(name: string): readonly string[];
	symbolsForFile(fileId: string): readonly CodewikiSymbol[];
	depsForFile(fileId: string): { internal: readonly string[]; external: readonly string[] };
	dependentsForFile(fileId: string): readonly string[];
}

const HEADER_WORDS = 24;
const HEADER_BYTES = HEADER_WORDS * 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const FETCHED_LANGS = new Set<string>(FETCHED_GRAMMARS.map((g) => g.lang));

function align4(n: number): number {
	return (n + 3) & ~3;
}

function encodeStrings(values: readonly string[]): { offsets: Uint32Array; utf8: Uint8Array } {
	const chunks = values.map((v) => encoder.encode(v));
	const offsets = new Uint32Array(values.length + 1);
	let total = 0;
	for (let i = 0; i < chunks.length; i += 1) {
		offsets[i] = total;
		total += (chunks[i] as Uint8Array).byteLength;
	}
	offsets[values.length] = total;
	const utf8 = new Uint8Array(total);
	for (let i = 0; i < chunks.length; i += 1) utf8.set(chunks[i] as Uint8Array, offsets[i] as number);
	return { offsets, utf8 };
}

function packCsr(lists: readonly (readonly number[])[]): { ptr: Uint32Array; idx: Uint32Array } {
	const ptr = new Uint32Array(lists.length + 1);
	let total = 0;
	for (let i = 0; i < lists.length; i += 1) {
		ptr[i] = total;
		total += (lists[i] as readonly number[]).length;
	}
	ptr[lists.length] = total;
	const idx = new Uint32Array(total);
	let pos = 0;
	for (const list of lists) {
		for (const item of list) {
			idx[pos] = item;
			pos += 1;
		}
	}
	return { ptr, idx };
}

/** Build and pack a compact NavIndex buffer off the main thread using code-point sort and Sets. */
export function packNavIndex(codewiki: Codewiki): Uint8Array<ArrayBuffer> {
	const files = [...codewiki.files].sort((a, b) => compareCodepoints(a.path, b.path));
	const fileCount = files.length;
	const idToIdx = new Map<string, number>();
	for (let i = 0; i < fileCount; i += 1) idToIdx.set((files[i] as CodewikiFile).id, i);

	const symbolsByIdx: CodewikiSymbol[][] = Array.from({ length: fileCount }, () => []);
	const symbolToIdxSets = new Map<string, Set<number>>();
	for (const symbol of codewiki.symbols) {
		const idx = idToIdx.get(symbol.fileId);
		if (idx === undefined) continue;
		(symbolsByIdx[idx] as CodewikiSymbol[]).push(symbol);
		let set = symbolToIdxSets.get(symbol.name);
		if (set === undefined) {
			set = new Set<number>();
			symbolToIdxSets.set(symbol.name, set);
		}
		set.add(idx);
	}
	for (const list of symbolsByIdx) {
		list.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
	}
	const symNames = [...symbolToIdxSets.keys()].sort(compareCodepoints);
	const symFileLists = symNames.map((name) =>
		[...(symbolToIdxSets.get(name) as Set<number>)].sort((a, b) =>
			(files[a] as CodewikiFile).id.localeCompare((files[b] as CodewikiFile).id),
		),
	);

	const internalSets: Set<number>[] = Array.from({ length: fileCount }, () => new Set());
	const externalSets: Set<string>[] = Array.from({ length: fileCount }, () => new Set());
	const dependentSets: Set<number>[] = Array.from({ length: fileCount }, () => new Set());
	for (const edge of codewiki.edges) {
		const fromIdx = idToIdx.get(edge.fileId);
		if (fromIdx === undefined) continue;
		if ("toFileId" in edge) {
			const toIdx = idToIdx.get(edge.toFileId);
			if (toIdx === undefined) continue;
			(internalSets[fromIdx] as Set<number>).add(toIdx);
			(dependentSets[toIdx] as Set<number>).add(fromIdx);
		} else {
			(externalSets[fromIdx] as Set<string>).add(edge.externalModule);
		}
	}
	const intDepsLists = internalSets.map((set) =>
		[...set].sort((a, b) => (files[a] as CodewikiFile).path.localeCompare((files[b] as CodewikiFile).path)),
	);
	const extDepsJson = externalSets.map((set) => JSON.stringify([...set].sort((a, b) => a.localeCompare(b))));
	const depLists = dependentSets.map((set) =>
		[...set].sort((a, b) => (files[a] as CodewikiFile).path.localeCompare((files[b] as CodewikiFile).path)),
	);

	const idOrder = Array.from({ length: fileCount }, (_, i) => i).sort((a, b) =>
		compareCodepoints((files[a] as CodewikiFile).id, (files[b] as CodewikiFile).id),
	);
	const idSortedIdx = Uint32Array.from(idOrder);
	const pathsTable = encodeStrings(files.map((f) => f.path));
	const idsTable = encodeStrings(idOrder.map((i) => (files[i] as CodewikiFile).id));
	const fileJsonTable = encodeStrings(
		files.map((f) =>
			JSON.stringify({
				id: f.id,
				path: f.path,
				lang: f.lang,
				loc: f.loc,
				role: f.role,
				...(f.summary ? { summary: f.summary } : {}),
				...(f.grammarMissing !== undefined ? { grammarMissing: f.grammarMissing } : {}),
			}),
		),
	);
	const symNamesTable = encodeStrings(symNames);
	const symFilesCsr = packCsr(symFileLists);
	const fileSymsTable = encodeStrings(
		symbolsByIdx.map((list) =>
			JSON.stringify(
				list.map((s) => ({
					name: s.name,
					kind: s.kind,
					fileId: s.fileId,
					line: s.line,
					...(s.sig ? { sig: s.sig } : {}),
				})),
			),
		),
	);
	const intDepsCsr = packCsr(intDepsLists);
	const extDepsTable = encodeStrings(extDepsJson);
	const dependentsCsr = packCsr(depLists);

	const grammarSeen = new Set<string>();
	const missingGrammarFiles: Array<Pick<CodewikiFile, "lang" | "grammarMissing">> = [];
	for (const f of files) {
		if (!FETCHED_LANGS.has(f.lang)) continue;
		const key = `${f.lang}:${String(f.grammarMissing)}`;
		if (grammarSeen.has(key)) continue;
		grammarSeen.add(key);
		missingGrammarFiles.push({
			lang: f.lang,
			...(f.grammarMissing !== undefined ? { grammarMissing: f.grammarMissing } : {}),
		});
	}
	const missingGrammarUtf8 = encoder.encode(JSON.stringify(missingGrammarFiles));

	const sections: Array<Uint32Array | Uint8Array> = [
		pathsTable.offsets,
		pathsTable.utf8,
		idSortedIdx,
		idsTable.offsets,
		idsTable.utf8,
		fileJsonTable.offsets,
		fileJsonTable.utf8,
		symNamesTable.offsets,
		symNamesTable.utf8,
		symFilesCsr.ptr,
		symFilesCsr.idx,
		fileSymsTable.offsets,
		fileSymsTable.utf8,
		intDepsCsr.ptr,
		intDepsCsr.idx,
		extDepsTable.offsets,
		extDepsTable.utf8,
		dependentsCsr.ptr,
		dependentsCsr.idx,
		missingGrammarUtf8,
	];
	let totalBytes = HEADER_BYTES;
	const offsets: number[] = [];
	for (const sec of sections) {
		totalBytes = align4(totalBytes);
		offsets.push(totalBytes);
		totalBytes += sec.byteLength;
	}
	const buffer = new ArrayBuffer(totalBytes);
	const header = new Uint32Array(buffer, 0, HEADER_WORDS);
	header[0] = fileCount;
	header[1] = symNames.length;
	for (let i = 0; i < offsets.length; i += 1) header[2 + i] = offsets[i] as number;
	header[2 + offsets.length] = missingGrammarUtf8.byteLength;
	const out = new Uint8Array(buffer);
	for (let i = 0; i < sections.length; i += 1) {
		const sec = sections[i] as Uint32Array | Uint8Array;
		out.set(new Uint8Array(sec.buffer, sec.byteOffset, sec.byteLength), offsets[i] as number);
	}
	return out;
}

function binarySearchStrings(offsets: Uint32Array, utf8: Uint8Array, count: number, needle: string): number {
	let lo = 0;
	let hi = count - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const val = decoder.decode(utf8.subarray(offsets[mid] as number, offsets[mid + 1] as number));
		const cmp = compareCodepoints(val, needle);
		if (cmp === 0) return mid;
		if (cmp < 0) lo = mid + 1;
		else hi = mid - 1;
	}
	return -1;
}

/** Open a compact packed NavIndex buffer with O(1) main-thread setup and lazy per-query decoding. */
export function unpackNavIndex(bytes: Uint8Array): NavIndex {
	const { buffer, byteOffset } = bytes;
	const header = new Uint32Array(buffer, byteOffset, HEADER_WORDS);
	const fileCount = header[0] as number;
	const symCount = header[1] as number;
	const u32 = (slot: number, len: number) => new Uint32Array(buffer, byteOffset + (header[slot] as number), len);
	const u8 = (slot: number, len: number) => new Uint8Array(buffer, byteOffset + (header[slot] as number), len);

	const pathsOffsets = u32(2, fileCount + 1);
	const pathsUtf8 = u8(3, pathsOffsets[fileCount] as number);
	const idSortedIdx = u32(4, fileCount);
	const idOffsets = u32(5, fileCount + 1);
	const idUtf8 = u8(6, idOffsets[fileCount] as number);
	const fileJsonOffsets = u32(7, fileCount + 1);
	const fileJsonUtf8 = u8(8, fileJsonOffsets[fileCount] as number);
	const symNameOffsets = u32(9, symCount + 1);
	const symNameUtf8 = u8(10, symNameOffsets[symCount] as number);
	const symFilePtr = u32(11, symCount + 1);
	const symFileIdx = u32(12, symFilePtr[symCount] as number);
	const fileSymsOffsets = u32(13, fileCount + 1);
	const fileSymsUtf8 = u8(14, fileSymsOffsets[fileCount] as number);
	const intDepsPtr = u32(15, fileCount + 1);
	const intDepsIdx = u32(16, intDepsPtr[fileCount] as number);
	const extDepsOffsets = u32(17, fileCount + 1);
	const extDepsUtf8 = u8(18, extDepsOffsets[fileCount] as number);
	const dependentsPtr = u32(19, fileCount + 1);
	const dependentsIdx = u32(20, dependentsPtr[fileCount] as number);
	const missingGrammarFiles = JSON.parse(decoder.decode(u8(21, header[22] as number))) as Array<
		Pick<CodewikiFile, "lang" | "grammarMissing">
	>;

	const fileCache = new Map<number, CodewikiFile>();
	const symCache = new Map<number, CodewikiSymbol[]>();
	let decodedPaths: string[] | null = null;

	const pathAt = (idx: number): string =>
		decoder.decode(pathsUtf8.subarray(pathsOffsets[idx] as number, pathsOffsets[idx + 1] as number));

	const fileAt = (idx: number): CodewikiFile => {
		const cached = fileCache.get(idx);
		if (cached !== undefined) return cached;
		const parsed = JSON.parse(
			decoder.decode(fileJsonUtf8.subarray(fileJsonOffsets[idx] as number, fileJsonOffsets[idx + 1] as number)),
		) as Omit<CodewikiFile, "hash" | "imports">;
		const file: CodewikiFile = { ...parsed, hash: "", imports: [] };
		fileCache.set(idx, file);
		return file;
	};

	const idxById = (id: string): number => {
		const pos = binarySearchStrings(idOffsets, idUtf8, fileCount, id);
		return pos < 0 ? -1 : (idSortedIdx[pos] as number);
	};

	return {
		pathCount: fileCount,
		get paths(): readonly string[] {
			if (decodedPaths === null) {
				decodedPaths = Array.from({ length: fileCount }, (_, i) => pathAt(i)).sort((a, b) => a.localeCompare(b));
			}
			return decodedPaths;
		},
		missingGrammarFiles,
		fileById(id: string): CodewikiFile | undefined {
			const idx = idxById(id);
			return idx < 0 ? undefined : fileAt(idx);
		},
		fileByPath(path: string): CodewikiFile | undefined {
			const idx = binarySearchStrings(pathsOffsets, pathsUtf8, fileCount, path);
			return idx < 0 ? undefined : fileAt(idx);
		},
		fileIdsForSymbol(name: string): readonly string[] {
			const pos = binarySearchStrings(symNameOffsets, symNameUtf8, symCount, name);
			if (pos < 0) return [];
			const start = symFilePtr[pos] as number;
			const end = symFilePtr[pos + 1] as number;
			const out: string[] = [];
			for (let i = start; i < end; i += 1) out.push(fileAt(symFileIdx[i] as number).id);
			return out;
		},
		symbolsForFile(fileId: string): readonly CodewikiSymbol[] {
			const idx = idxById(fileId);
			if (idx < 0) return [];
			const cached = symCache.get(idx);
			if (cached !== undefined) return cached;
			const parsed = JSON.parse(
				decoder.decode(fileSymsUtf8.subarray(fileSymsOffsets[idx] as number, fileSymsOffsets[idx + 1] as number)),
			) as CodewikiSymbol[];
			symCache.set(idx, parsed);
			return parsed;
		},
		depsForFile(fileId: string): { internal: readonly string[]; external: readonly string[] } {
			const idx = idxById(fileId);
			if (idx < 0) return { internal: [], external: [] };
			const start = intDepsPtr[idx] as number;
			const end = intDepsPtr[idx + 1] as number;
			const internal: string[] = [];
			for (let i = start; i < end; i += 1) internal.push(pathAt(intDepsIdx[i] as number));
			const external = JSON.parse(
				decoder.decode(extDepsUtf8.subarray(extDepsOffsets[idx] as number, extDepsOffsets[idx + 1] as number)),
			) as string[];
			return { internal, external };
		},
		dependentsForFile(fileId: string): readonly string[] {
			const idx = idxById(fileId);
			if (idx < 0) return [];
			const start = dependentsPtr[idx] as number;
			const end = dependentsPtr[idx + 1] as number;
			const out: string[] = [];
			for (let i = start; i < end; i += 1) out.push(pathAt(dependentsIdx[i] as number));
			return out;
		},
	};
}
