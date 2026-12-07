// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shapes for the pinned external-tool registry.
 *
 * PanCode uses a handful of third-party terminal programs (a pane multiplexer, a
 * file manager, a transfer tool). None of them is a dependency of the product:
 * every consumer degrades when the tool is absent. What the registry adds is a
 * single place where each tool's exact version, download location, checksum,
 * license, and acceptable PATH floor are written down, so an install is
 * reproducible and an operator can see which copy PanCode would actually run.
 */

/** Platforms the registry can describe a download for. */
export type ProgramPlatform = "linux-x64" | "linux-arm64" | "darwin-x64" | "darwin-arm64" | "win32-x64";

/** How a downloaded asset is packed. `raw` is a bare executable. */
export type ProgramArchiveKind = "raw" | "zip" | "tar.gz";

/**
 * One platform's asset for one pinned tool.
 *
 * `sha256` is the hash of the asset exactly as downloaded, before any
 * unpacking, so the verification happens on the bytes that crossed the network
 * rather than on whatever an extractor produced from them.
 */
export interface PinnedProgramDownload {
	url: string;
	sha256: string;
	archive: ProgramArchiveKind;
	/**
	 * Binary name to its path inside the archive. A `raw` download has exactly
	 * one entry whose value is the empty string: the asset is the binary.
	 */
	binaryMembers: Readonly<Record<string, string>>;
	/**
	 * Files copied beside the binaries, given as paths inside the archive. This
	 * is where a tool's own LICENSE comes from when upstream ships it in the
	 * release asset. Each lands under its basename in the version directory.
	 */
	documentMembers: ReadonlyArray<string>;
	/**
	 * Files the binary loads at run time from a fixed place beside itself, given
	 * as paths inside the archive. Each keeps its relative path under the version
	 * directory, because that layout is the contract: herdr on Windows looks for
	 * `conpty/conpty.dll` next to `herdr.exe` and nowhere else.
	 */
	runtimeMembers?: ReadonlyArray<string>;
}

/**
 * A document fetched separately from the asset, for tools whose release asset
 * is a bare binary carrying no license text. Pinned by checksum like the asset.
 */
export interface PinnedProgramDocument {
	name: string;
	url: string;
	sha256: string;
}

/** One row of the pinned table. */
export interface PinnedProgram {
	/** Distribution/source notice written beside a separately installed program. */
	notice?: string;
	id: string;
	version: string;
	summary: string;
	homepage: string;
	/** SPDX identifier of the upstream license. */
	license: string;
	/** Every executable the install places, in the order they are reported. */
	binaries: ReadonlyArray<string>;
	/** The executable whose `--version` answers for the whole tool. */
	primaryBinary: string;
	/**
	 * Lowest version PanCode accepts from a copy already on PATH. Below this the
	 * resolution ladder falls through to the vendored copy, because the surface
	 * PanCode drives is only known to exist at or above this version.
	 */
	minimumVersion: string;
	/** Arguments that make the primary binary print its version. */
	versionArgs: ReadonlyArray<string>;
	downloads: Readonly<Partial<Record<ProgramPlatform, PinnedProgramDownload>>>;
	/** Documents fetched alongside the asset. Usually empty. */
	documents: ReadonlyArray<PinnedProgramDocument>;
	/** User-facing feature name for status/diagnostic rows (e.g. "files pane") instead of the binary id. */
	displayName?: string;
	/**
	 * True when the tool is part of PanCode rather than borrowed from the operator: every lookup
	 * resolves only PanCode's vendored pin, never a PATH copy, and a pin bump deletes only the
	 * version directories that hold PanCode's own install receipt for that version.
	 */
	pinnedOnly?: true;
}

/** Where a resolved binary came from. */
export type ProgramSource = "path" | "vendored" | "none";

/** What a PATH candidate looked like, kept even when it was rejected. */
export interface ProgramPathCandidate {
	path: string;
	version: string | null;
	satisfiesMinimum: boolean;
}

/** The answer of one trip down the resolution ladder. */
export interface ProgramResolution {
	source: ProgramSource;
	/** Absolute path of the binary PanCode would run, or null when unresolved. */
	binaryPath: string | null;
	/** Version of the resolved binary when it could be read. */
	version: string | null;
	/** The registry row this resolution used, when the name is a pinned tool. */
	entry: PinnedProgram | null;
	/** A PATH copy that was found, whether or not it was accepted. */
	pathCandidate: ProgramPathCandidate | null;
	/** The vendored copy's path when the pinned version is installed. */
	vendoredPath: string | null;
}

/** Per-entry state, the shape the CLI and doctor both render. */
export interface ProgramStatus {
	id: string;
	version: string;
	license: string;
	platform: ProgramPlatform | null;
	/** False when the registry has no asset for the running platform. */
	supported: boolean;
	installed: boolean;
	installDir: string;
	resolution: ProgramResolution;
	/** Binaries missing from an otherwise partially present vendored pin (e.g. `ya` absent beside `yazi`). */
	missingBinaries?: ReadonlyArray<string>;
}
