// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Compact, zero-copy transferable navigation index built in the codewiki worker.
 *
 * Packing files, symbols, and edges into one 4-byte-aligned ArrayBuffer with
 * code-point-sorted lookup tables and CSR adjacency arrays eliminates both the
 * ~100k-object structured-clone stall across worker_threads and main-thread
 * index construction, while preserving localeCompare presentation order.
 */
import { compareCodepoints } from "../../../core/ordering.js";
import { FETCHED_GRAMMARS } from "./grammar-assets.js";
import type { Codewiki, CodewikiFile, CodewikiSymbol } from "./schema.js";

export interface NavIndex {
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
const decoder = new TextDecoder();
const localeCompare = new Intl.Collator().compare;
const FETCHED_LANGS = new Set<string>(FETCHED_GRAMMARS.map((g) => g.lang));

function align4(n: number): number {
	return (n + 3) & ~3;
}

function encodeStrings(values: readonly string[]): { offsets: Uint32Array; utf8: Uint8Array } {
	const offsets = new Uint32Array(values.length + 1);
	let total = 0;
	for (let i = 0; i < values.length; i += 1) {
		offsets[i] = total;
		total += Buffer.byteLength(values[i] as string);
	}
	offsets[values.length] = total;
	const utf8 = Buffer.allocUnsafe(total);
	for (let i = 0; i < values.length; i += 1) utf8.write(values[i] as string, offsets[i] as number, "utf8");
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

/** Build and pack a compact NavIndex buffer off the main thread. */
export function packNavIndex(codewiki: Codewiki): Uint8Array<ArrayBuffer> {
	const files = [...codewiki.files].sort((a, b) => compareCodepoints(a.path, b.path));
	const fileCount = files.length;
	const idToIdx = new Map<string, number>();
	for (let i = 0; i < fileCount; i += 1) idToIdx.set((files[i] as CodewikiFile).id, i);
	const localeRank = new Uint32Array(fileCount);
	Array.from({ length: fileCount }, (_, i) => i)
		.sort((a, b) => localeCompare((files[a] as CodewikiFile).path, (files[b] as CodewikiFile).path))
		.forEach((idx, rank) => {
			localeRank[idx] = rank;
		});
	const byLocaleRank = (a: number, b: number): number => (localeRank[a] as number) - (localeRank[b] as number);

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
		list.sort((a, b) => a.line - b.line || localeCompare(a.name, b.name) || localeCompare(a.kind, b.kind));
	}
	const symNames = [...symbolToIdxSets.keys()].sort(compareCodepoints);
	const symFileLists = symNames.map((name) => [...(symbolToIdxSets.get(name) as Set<number>)].sort(byLocaleRank));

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

	const idOrder = Array.from({ length: fileCount }, (_, i) => i).sort((a, b) =>
		compareCodepoints((files[a] as CodewikiFile).id, (files[b] as CodewikiFile).id),
	);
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
	const intDepsCsr = packCsr(internalSets.map((set) => [...set].sort(byLocaleRank)));
	const extDepsTable = encodeStrings(externalSets.map((set) => JSON.stringify([...set].sort(localeCompare))));
	const dependentsCsr = packCsr(dependentSets.map((set) => [...set].sort(byLocaleRank)));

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
	const missingGrammarUtf8 = Buffer.from(JSON.stringify(missingGrammarFiles));

	const sections: Array<Uint32Array | Uint8Array> = [
		pathsTable.offsets,
		pathsTable.utf8,
		Uint32Array.from(idOrder),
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
	const offsets = sections.map((sec) => {
		totalBytes = align4(totalBytes);
		const at = totalBytes;
		totalBytes += sec.byteLength;
		return at;
	});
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

/** Open a compact packed NavIndex buffer with O(1) main-thread setup and lazy per-query decoding. */
export function unpackNavIndex(bytes: Uint8Array): NavIndex {
	const { buffer, byteOffset } = bytes;
	const header = new Uint32Array(buffer, byteOffset, HEADER_WORDS);
	const fileCount = header[0] as number;
	const symCount = header[1] as number;
	const u32 = (slot: number, len: number) => new Uint32Array(buffer, byteOffset + (header[slot] as number), len);
	const u8 = (slot: number, len: number) => new Uint8Array(buffer, byteOffset + (header[slot] as number), len);
	const strTable = (slot: number, count: number) => {
		const offsets = u32(slot, count + 1);
		const utf8 = u8(slot + 1, offsets[count] as number);
		const at = (i: number): string => decoder.decode(utf8.subarray(offsets[i] as number, offsets[i + 1] as number));
		const find = (needle: string): number => {
			let lo = 0;
			let hi = count - 1;
			while (lo <= hi) {
				const mid = (lo + hi) >>> 1;
				const cmp = compareCodepoints(at(mid), needle);
				if (cmp === 0) return mid;
				if (cmp < 0) lo = mid + 1;
				else hi = mid - 1;
			}
			return -1;
		};
		return { at, find };
	};
	const csr = (slot: number, count: number) => {
		const ptr = u32(slot, count + 1);
		const idx = u32(slot + 1, ptr[count] as number);
		return <T>(row: number, map: (item: number) => T): T[] => {
			const out: T[] = [];
			for (let i = ptr[row] as number, end = ptr[row + 1] as number; i < end; i += 1) out.push(map(idx[i] as number));
			return out;
		};
	};

	const paths = strTable(2, fileCount);
	const idSortedIdx = u32(4, fileCount);
	const ids = strTable(5, fileCount);
	const fileJson = strTable(7, fileCount);
	const symNames = strTable(9, symCount);
	const symFiles = csr(11, symCount);
	const fileSyms = strTable(13, fileCount);
	const intDeps = csr(15, fileCount);
	const extDeps = strTable(17, fileCount);
	const dependents = csr(19, fileCount);
	const missingGrammarFiles = JSON.parse(decoder.decode(u8(21, header[22] as number))) as Array<
		Pick<CodewikiFile, "lang" | "grammarMissing">
	>;

	const fileCache = new Map<number, CodewikiFile>();
	const symCache = new Map<number, CodewikiSymbol[]>();
	let decodedPaths: string[] | null = null;

	const fileAt = (idx: number): CodewikiFile => {
		const cached = fileCache.get(idx);
		if (cached !== undefined) return cached;
		const file: CodewikiFile = {
			...(JSON.parse(fileJson.at(idx)) as Omit<CodewikiFile, "hash" | "imports">),
			hash: "",
			imports: [],
		};
		fileCache.set(idx, file);
		return file;
	};
	const idxById = (id: string): number => {
		const pos = ids.find(id);
		return pos < 0 ? -1 : (idSortedIdx[pos] as number);
	};

	return {
		get paths(): readonly string[] {
			if (decodedPaths === null) {
				decodedPaths = Array.from({ length: fileCount }, (_, i) => paths.at(i)).sort(localeCompare);
			}
			return decodedPaths;
		},
		missingGrammarFiles,
		fileById(id: string): CodewikiFile | undefined {
			const idx = idxById(id);
			return idx < 0 ? undefined : fileAt(idx);
		},
		fileByPath(path: string): CodewikiFile | undefined {
			const idx = paths.find(path);
			return idx < 0 ? undefined : fileAt(idx);
		},
		fileIdsForSymbol(name: string): readonly string[] {
			const pos = symNames.find(name);
			return pos < 0 ? [] : symFiles(pos, (idx) => fileAt(idx).id);
		},
		symbolsForFile(fileId: string): readonly CodewikiSymbol[] {
			const idx = idxById(fileId);
			if (idx < 0) return [];
			const cached = symCache.get(idx);
			if (cached !== undefined) return cached;
			const parsed = JSON.parse(fileSyms.at(idx)) as CodewikiSymbol[];
			symCache.set(idx, parsed);
			return parsed;
		},
		depsForFile(fileId: string): { internal: readonly string[]; external: readonly string[] } {
			const idx = idxById(fileId);
			if (idx < 0) return { internal: [], external: [] };
			return { internal: intDeps(idx, paths.at), external: JSON.parse(extDeps.at(idx)) as string[] };
		},
		dependentsForFile(fileId: string): readonly string[] {
			const idx = idxById(fileId);
			return idx < 0 ? [] : dependents(idx, paths.at);
		},
	};
}
