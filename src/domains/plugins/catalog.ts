// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { HubRevocation } from "../../core/hub-revocations.js";
import { gitVia } from "../../core/internal-git-run.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import { parsePackagedYaml } from "../../core/packaged-yaml.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { isPluginId } from "../../core/plugin-id.js";
import { runStagingCommandSync } from "../../core/safe-exec.js";
import { isSemanticVersion } from "../extensions/compatibility.js";
import {
	HUB_DOMAINS,
	HUB_INDEX_MAX_BYTES,
	HUB_LINEAGE_LIMITS,
	HUB_PROVIDES_LIMITS,
	HUB_TIERS,
	type HubDomain,
	type HubLineage,
	type HubPackEntry,
	type HubProvidedResource,
	type HubRequirementRef,
	type HubRowSource,
	type HubTier,
	isHubAuditState,
	isHubComponentKind,
	isHubDomain,
	isHubKind,
} from "./hub-types.js";
import { pluginContentDigest } from "./integrity.js";

export type PluginCatalogEntry = HubPackEntry;

export interface PluginSource {
	root: string;
	cleanup: () => void;
	/** The exact commit a remote source was fetched at; absent for a local directory. */
	commit?: string;
}

/** A commit is named only by its full lowercase SHA-1; a short or uppercase name could be ambiguous. */
const HUB_COMMIT_PATTERN = /^[0-9a-f]{40}$/;
export const HUB_PUBLISHER_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}$/;
const GITHUB_REPO = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

/** Explicit GitHub tree URLs identify both the revision and the bundle directory. */
export function parsePluginGithubSource(
	source: string,
): { url: string; ref: string; subdir: string; owner: string } | undefined {
	const match =
		/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/tree\/([A-Za-z0-9_.-]+)(?:\/(.*?))?\/?$/.exec(source);
	if (!match?.[1] || !match[2] || !match[3]) return undefined;
	const subdir = match[4] ?? "";
	if (!safeSubdir(subdir)) return undefined;
	return { url: `https://github.com/${match[1]}/${match[2]}.git`, ref: match[3], subdir, owner: match[1] };
}

function safeSubdir(subdir: string): boolean {
	return (
		!subdir.startsWith("/") &&
		!subdir.split("/").some((part) => part === ".." || part === ".") &&
		!subdir.includes("\\") &&
		!subdir.includes("\0")
	);
}

/** The GitHub owner a repository URL names, lowercased as a publisher, or undefined for another host. */
export function githubOwnerOf(repo: string): string | undefined {
	const owner = (GITHUB_REPO.exec(repo) ?? /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\//.exec(repo))?.[1]?.toLowerCase();
	return owner && HUB_PUBLISHER_PATTERN.test(owner) ? owner : undefined;
}

/**
 * Canonical repository URL for duplicate and publisher comparisons: strips trailing slashes and `.git`, and
 * lowercases the GitHub owner and repository name while leaving any separate package subdirectory case-sensitive.
 */
export function canonicalHubRepo(repo: string): string {
	const trimmed = repo
		.trim()
		.replace(/\/+$/u, "")
		.replace(/\.git$/iu, "");
	const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/iu.exec(trimmed);
	if (match?.[1] && match[2]) return `https://github.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}`;
	return trimmed;
}

/** Canonical repository + case-preserving package subdirectory key for duplicate-upstream detection. */
function canonicalUpstreamKey(source: HubRowSource): string {
	const subdir = source.subdir.replace(/^\/+|\/+$/gu, "");
	return `${canonicalHubRepo(source.repo)}#${subdir}`;
}

/** The tree URL a community row is shown and recorded as: the repository at its exact commit. */
function hubSourceUrl(source: HubRowSource): string {
	const repo = source.repo.replace(/\.git$/u, "").replace(/\/$/u, "");
	return `${repo}/tree/${source.commit}${source.subdir ? `/${source.subdir}` : ""}`;
}

export function pluginLocalPath(source: string, cwd = process.cwd()): string {
	return path.resolve(cwd, source.startsWith("~/") ? path.join(homedir(), source.slice(2)) : source);
}

const GIT_OPTIONS = {
	timeoutMs: 120_000,
	maxOutputBytes: 1_000_000,
	env: { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
} as const;

function fetchableRepo(repo: string): boolean {
	return /^https:\/\/[^\s]+$/u.test(repo) || /^file:\/\/[^\s]+$/u.test(repo);
}

/**
 * Resolve a tag or branch name to the commit it names now, once, so the install
 * records that commit. A peeled tag wins over the tag object, and a tag wins
 * over a branch of the same name.
 */
function resolveGitRef(repo: string, ref: string): string {
	if (HUB_COMMIT_PATTERN.test(ref)) return ref;
	if (!fetchableRepo(repo)) throw new Error(`unsupported repository URL: ${repo}`);
	const output = gitVia(runStagingCommandSync, ["ls-remote", "--exit-code", "--", repo, ref], GIT_OPTIONS);
	const refs = new Map<string, string>();
	for (const line of output.split("\n")) {
		const [commit, name] = line.trim().split(/\s+/u);
		if (commit && name && HUB_COMMIT_PATTERN.test(commit)) refs.set(name, commit);
	}
	const commit = refs.get(`refs/tags/${ref}^{}`) ?? refs.get(`refs/tags/${ref}`) ?? refs.get(`refs/heads/${ref}`);
	if (!commit) throw new Error(`no tag or branch ${ref} in ${repo}`);
	return commit;
}

export interface FetchPluginCommitSigner {
	publisher: string;
	/** Authorized SSH public key strings (`<keytype> <base64> [comment]`) enrolled for `publisher`. */
	allowedSigners: ReadonlyArray<string>;
}

export interface FetchPluginCommitOptions {
	expectedSha256?: string;
	/** When supplied, verifies the fetched commit's cryptographic signature against enrolled publisher keys. */
	verifySigner?: FetchPluginCommitSigner;
}

function verifyFetchedCommitSigner(repoDir: string, commit: string, signer: FetchPluginCommitSigner): void {
	if (!HUB_PUBLISHER_PATTERN.test(signer.publisher))
		throw new Error(`publisher_signature_invalid: invalid publisher ${signer.publisher}`);
	const keys = signer.allowedSigners.map((key) => key.trim()).filter(Boolean);
	if (keys.length === 0)
		throw new Error(`publisher_signature_invalid: publisher ${signer.publisher} has no enrolled signing keys`);
	for (const key of keys) {
		if (/[\r\n\0]/u.test(key) || !/^(?:ssh-|sk-ssh-|ecdsa-sha2-)\S+\s+\S+/u.test(key))
			throw new Error(`publisher_signature_invalid: malformed SSH public key for ${signer.publisher}`);
	}
	const signerTemp = mkdtempSync(path.join(tmpdir(), "pancode-hub-signers-"));
	try {
		const signersFile = path.join(signerTemp, "allowed_signers");
		const content = `${keys.map((key) => `${signer.publisher} namespaces="git" ${key}`).join("\n")}\n`;
		writeFileSync(signersFile, content, { mode: 0o600 });
		const gitSigArgs = ["-C", repoDir, "-c", "gpg.format=ssh", "-c", `gpg.ssh.allowedSignersFile=${signersFile}`];
		try {
			gitVia(runStagingCommandSync, [...gitSigArgs, "verify-commit", "HEAD"], GIT_OPTIONS);
		} catch (error) {
			throw new Error(
				`publisher_signature_invalid: commit ${commit} is not signed by an authorized key for ${signer.publisher}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const check = gitVia(runStagingCommandSync, [...gitSigArgs, "log", "-1", "--format=%G?%x09%GS", "HEAD"], GIT_OPTIONS)
			.trim()
			.split("\t");
		const status = check[0];
		const principal = check[1] ?? "";
		if (status !== "G" || principal !== signer.publisher) {
			throw new Error(
				`publisher_signature_invalid: commit ${commit} signature status=${status || "none"} signer=${principal || "none"}, expected good signature by ${signer.publisher}`,
			);
		}
	} finally {
		rmSync(signerTemp, { recursive: true, force: true });
	}
}

/**
 * Fetch exactly one commit into a fresh stage under TMPDIR, with hooks off and
 * nothing run from the tree. The checkout must name the requested commit, and
 * with `expectedSha256` the package directory's tree digest must equal it
 * before the caller sees the root. When `verifySigner` is supplied, the commit
 * signature must verify against the publisher's enrolled keys.
 */
export function fetchPluginCommit(source: HubRowSource, options: FetchPluginCommitOptions = {}): PluginSource {
	if (!HUB_COMMIT_PATTERN.test(source.commit))
		throw new Error(`commit must be 40 lowercase hex characters: ${source.commit}`);
	if (!fetchableRepo(source.repo)) throw new Error(`unsupported repository URL: ${source.repo}`);
	if (!safeSubdir(source.subdir)) throw new Error(`unsafe pack directory: ${source.subdir}`);
	const temp = mkdtempSync(path.join(tmpdir(), "pancode-plugin-"));
	const cleanup = (): void => rmSync(temp, { recursive: true, force: true });
	try {
		gitVia(runStagingCommandSync, ["init", "-q", temp], GIT_OPTIONS);
		gitVia(
			runStagingCommandSync,
			[
				"-C",
				temp,
				"-c",
				"core.hooksPath=/dev/null",
				"fetch",
				"--depth",
				"1",
				"--no-tags",
				"--",
				source.repo,
				source.commit,
			],
			GIT_OPTIONS,
		);
		gitVia(
			runStagingCommandSync,
			[
				"-C",
				temp,
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"advice.detachedHead=false",
				"checkout",
				"--detach",
				"FETCH_HEAD",
			],
			GIT_OPTIONS,
		);
		const head = gitVia(runStagingCommandSync, ["-C", temp, "rev-parse", "HEAD"], GIT_OPTIONS).trim();
		if (head !== source.commit) throw new Error(`fetched ${head || "nothing"} where ${source.commit} was requested`);
		if (options.verifySigner) verifyFetchedCommitSigner(temp, source.commit, options.verifySigner);
		const root = source.subdir ? path.join(temp, source.subdir) : temp;
		if (!existsSync(root) || !statSync(root).isDirectory())
			throw new Error(`plugin source has no directory ${source.subdir || "."} at ${source.commit}`);
		if (!isSameOrDescendant(realpathSync(root), realpathSync(temp))) throw new Error("plugin source escapes repository");
		// Repository metadata is transport state, not part of a root-level package.
		if (!source.subdir) rmSync(path.join(temp, ".git"), { recursive: true, force: true });
		if (options.expectedSha256 !== undefined && pluginContentDigest(root) !== options.expectedSha256)
			throw new Error(`plugin_pin_mismatch: ${source.subdir || source.repo} at ${source.commit}`);
		return { root, cleanup, commit: source.commit };
	} catch (error) {
		cleanup();
		throw error;
	}
}

/**
 * A local directory, or a GitHub tree URL fetched at one exact commit. A
 * 40-hex ref is the commit; any other ref is resolved once through ls-remote.
 */
export function fetchPluginSource(source: string, cwd = process.cwd()): PluginSource {
	const local = pluginLocalPath(source, cwd);
	if (existsSync(local)) return { root: local, cleanup: () => {} };
	const remote = parsePluginGithubSource(source);
	if (!remote)
		throw new Error(
			`unsupported plugin source: ${source}; use a local directory or https://github.com/owner/repo/tree/ref/path`,
		);
	return fetchPluginCommit({ repo: remote.url, commit: resolveGitRef(remote.url, remote.ref), subdir: remote.subdir });
}

const PROVIDED_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Parse optional `provides` hints. A malformed hint list is dropped with a
 * diagnostic and the row stays valid: hints support discovery, never admission,
 * so a bad hint must not hide an otherwise installable package.
 */
function providedResources(value: unknown, name: string, diagnostics: string[]): HubProvidedResource[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > HUB_PROVIDES_LIMITS.entries) {
		diagnostics.push(`The hub index provides ignored (not a bounded list): ${name}`);
		return undefined;
	}
	const hints: HubProvidedResource[] = [];
	const seen = new Set<string>();
	for (const raw of value) {
		const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
		if (
			!item ||
			!(isHubComponentKind(item.kind) || item.kind === "extension" || item.kind === "mcp") ||
			typeof item.name !== "string" ||
			item.name.length > HUB_PROVIDES_LIMITS.name ||
			!PROVIDED_NAME.test(item.name) ||
			(item.description !== undefined &&
				(typeof item.description !== "string" || item.description.length > HUB_PROVIDES_LIMITS.description))
		) {
			diagnostics.push(`The hub index provides ignored (malformed hint): ${name}`);
			return undefined;
		}
		const key = `${item.kind}:${item.name}`;
		if (seen.has(key)) continue;
		seen.add(key);
		hints.push({
			kind: item.kind,
			name: item.name,
			...(typeof item.description === "string" ? { description: item.description } : {}),
		});
	}
	return hints;
}

/**
 * How much a row is trusted to say. The bundled index and the verified remote
 * index are PanCode's own and hold the strict schema; the operator's private,
 * project and `--catalog` indexes keep today's looser rules, and their tier is
 * never honoured because trust follows the origin there.
 */
type HubIndexMode = "bundled" | "remote" | "operator";

/** Licences a `verified` row may carry. */
export const HUB_VERIFIED_LICENSES: ReadonlySet<string> = new Set([
	"MIT",
	"Apache-2.0",
	"BSD-2-Clause",
	"BSD-3-Clause",
	"ISC",
	"MPL-2.0",
	"CC-BY-4.0",
	"CC0-1.0",
]);
const SHA256 = /^[a-f0-9]{64}$/;
const SPDX = /^[A-Za-z0-9.+:() -]{1,128}$/u;
const FIRST_PARTY_PUBLISHERS: ReadonlySet<string> = new Set(["pancode", "panstudio"]);
const SHA1_OR_SHA256 = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** Non-blank SPDX expression with no leading or trailing whitespace. */
function isSpdxLicense(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.trim() === value && SPDX.test(value);
}

/** True only for a real Gregorian calendar date in `YYYY-MM-DD` form (refuses `2026-02-31` and non-leap `2026-02-29`). */
export function isCalendarDate(value: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (month < 1 || month > 12 || day < 1 || day > 31) return false;
	const date = new Date(Date.UTC(year, month - 1, day));
	return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Immutable upstream identifier for a `curated` row: a full lowercase Git SHA-1/SHA-256,
 * an exact SemVer version (`1.2.3` or `v1.2.3`, optional prerelease/build), or a valid
 * `YYYY-MM-DD` / `YYYY.MM.DD` date tag. Branch names such as `main` or `development` fail.
 */
function isImmutableRevision(value: string): boolean {
	if (SHA1_OR_SHA256.test(value)) return true;
	const semverCandidate = value.startsWith("v") ? value.slice(1) : value;
	if (isSemanticVersion(semverCandidate)) return true;
	if (isCalendarDate(value)) return true;
	if (/^\d{4}\.\d{2}\.\d{2}$/u.test(value) && isCalendarDate(value.replaceAll(".", "-"))) return true;
	return false;
}

function boundedText(value: unknown, limit: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 && trimmed.length <= limit ? trimmed : undefined;
}

function parseHubLineage(value: unknown, item: Record<string, unknown>, mode: HubIndexMode): HubLineage | string {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return "lineage must be a mapping with kind native, curated, synthesized or community";
	const record = value as Record<string, unknown>;
	const kind = record.kind;
	const publisher = typeof item.publisher === "string" ? item.publisher : undefined;
	if (kind === "native") {
		const extra = Object.keys(record).filter((key) => key !== "kind");
		if (extra.length > 0) return `native lineage has unknown field(s): ${extra.join(", ")}`;
		if (publisher !== undefined && !FIRST_PARTY_PUBLISHERS.has(publisher))
			return "native lineage is reserved for PanStudio first-party publishers";
		return { kind: "native" };
	}
	if (kind === "curated") {
		const extra = Object.keys(record).filter(
			(key) => !["kind", "upstream", "revision", "license", "adaptation"].includes(key),
		);
		if (extra.length > 0) return `curated lineage has unknown field(s): ${extra.join(", ")}`;
		if (publisher !== undefined && !FIRST_PARTY_PUBLISHERS.has(publisher))
			return "curated lineage is reserved for PanStudio first-party publishers";
		const upstream = boundedText(record.upstream, HUB_LINEAGE_LIMITS.upstream);
		if (!upstream) return `curated lineage requires upstream (1..${HUB_LINEAGE_LIMITS.upstream} chars)`;
		const revision = boundedText(record.revision, HUB_LINEAGE_LIMITS.revision);
		if (!revision || !isImmutableRevision(revision))
			return "curated lineage requires an immutable commit SHA, exact SemVer version, or calendar date";
		if (!isSpdxLicense(record.license)) return "curated lineage requires a valid nonblank SPDX license";
		const adaptation = boundedText(record.adaptation, HUB_LINEAGE_LIMITS.adaptation);
		if (!adaptation) return `curated lineage requires adaptation (1..${HUB_LINEAGE_LIMITS.adaptation} chars)`;
		return { kind: "curated", upstream, revision, license: record.license, adaptation };
	}
	if (kind === "synthesized") {
		const extra = Object.keys(record).filter((key) => !["kind", "upstreams", "contribution"].includes(key));
		if (extra.length > 0) return `synthesized lineage has unknown field(s): ${extra.join(", ")}`;
		if (publisher !== undefined && !FIRST_PARTY_PUBLISHERS.has(publisher))
			return "synthesized lineage is reserved for PanStudio first-party publishers";
		if (!Array.isArray(record.upstreams) || record.upstreams.length > HUB_LINEAGE_LIMITS.upstreams)
			return `synthesized lineage requires upstreams list (at most ${HUB_LINEAGE_LIMITS.upstreams} entries)`;
		const upstreams: string[] = [];
		const seenUpstreams = new Set<string>();
		for (const raw of record.upstreams) {
			const credit = boundedText(raw, HUB_LINEAGE_LIMITS.upstream);
			if (!credit)
				return `synthesized lineage upstreams entries must be non-empty strings (1..${HUB_LINEAGE_LIMITS.upstream} chars)`;
			if (seenUpstreams.has(credit)) return `synthesized lineage upstreams repeats ${credit}`;
			seenUpstreams.add(credit);
			upstreams.push(credit);
		}
		const contribution = boundedText(record.contribution, HUB_LINEAGE_LIMITS.contribution);
		if (!contribution) return `synthesized lineage requires contribution (1..${HUB_LINEAGE_LIMITS.contribution} chars)`;
		return { kind: "synthesized", upstreams, contribution };
	}
	if (kind === "community") {
		const extra = Object.keys(record).filter((key) => !["kind", "publisher", "source"].includes(key));
		if (extra.length > 0) return `community lineage has unknown field(s): ${extra.join(", ")}`;
		if (item.source === undefined) return "community lineage requires an external pinned source";
		if (publisher !== undefined && FIRST_PARTY_PUBLISHERS.has(publisher))
			return "community lineage is for independent publishers, not PanStudio";
		if (typeof record.publisher !== "string" || !HUB_PUBLISHER_PATTERN.test(record.publisher))
			return "community lineage requires a lowercase GitHub publisher";
		if (publisher !== undefined && record.publisher !== publisher)
			return `community lineage publisher ${record.publisher} must match row publisher ${publisher}`;
		if (typeof record.source !== "string" || (!GITHUB_REPO.test(record.source) && mode !== "operator"))
			return "community lineage requires a canonical https://github.com/<owner>/<repo> source";
		const rowSource = readRowSource(item.source, mode);
		if (typeof rowSource !== "string" && canonicalHubRepo(record.source) !== canonicalHubRepo(rowSource.repo))
			return `community lineage source ${record.source} must match row source.repo ${rowSource.repo}`;
		return { kind: "community", publisher: record.publisher, source: record.source.trim().replace(/\/+$/u, "") };
	}
	return "lineage.kind must be native, curated, synthesized or community";
}

function readRowSource(value: unknown, mode: HubIndexMode): HubRowSource | string {
	if (!value || typeof value !== "object" || Array.isArray(value)) return "source must be { repo, commit, subdir }";
	const item = value as Record<string, unknown>;
	const keys = Object.keys(item).filter((key) => !["repo", "commit", "subdir"].includes(key));
	if (keys.length > 0) return `source has unknown field(s): ${keys.join(", ")}`;
	if (typeof item.repo !== "string") return "source.repo is required";
	const github = GITHUB_REPO.test(item.repo);
	if (!github && !(mode === "operator" && /^file:\/\/\S+$/u.test(item.repo)))
		return `source.repo must be https://github.com/<owner>/<repo>: ${item.repo}`;
	if (typeof item.commit !== "string" || !HUB_COMMIT_PATTERN.test(item.commit))
		return "source.commit must be 40 lowercase hex characters";
	const subdir = item.subdir === undefined ? "" : item.subdir;
	if (typeof subdir !== "string" || !safeSubdir(subdir))
		return "source.subdir must be a relative path inside the repository";
	return { repo: item.repo.replace(/\/$/u, ""), commit: item.commit, subdir: subdir.replace(/\/$/u, "") };
}

/**
 * The Part of a row that decides where it comes from and who answers for it.
 * Returns the problems that make the row unusable in `mode`; empty means the
 * row may be offered.
 */
function hubRowProblems(item: Record<string, unknown>, mode: HubIndexMode): string[] {
	const problems: string[] = [];
	const strict = mode !== "operator";
	const hasSource = item.source !== undefined;
	const hasUrl = item.sourceUrl !== undefined;
	if (hasSource === hasUrl) problems.push("a row has exactly one of source and sourceUrl");
	if (hasSource) {
		const source = readRowSource(item.source, mode);
		if (typeof source === "string") problems.push(source);
	}
	if (hasUrl && (typeof item.sourceUrl !== "string" || item.sourceUrl.trim().length === 0))
		problems.push("sourceUrl must be a non-empty string");
	if (
		item.publisher !== undefined &&
		(typeof item.publisher !== "string" || !HUB_PUBLISHER_PATTERN.test(item.publisher))
	)
		problems.push("publisher must be a lowercase GitHub owner name");
	if (item.license !== undefined && !isSpdxLicense(item.license))
		problems.push("license must be a nonblank SPDX expression of at most 128 characters");
	if (item.tier !== undefined && !HUB_TIERS.includes(item.tier as HubTier))
		problems.push("tier must be core, verified or listed");
	for (const field of ["envelopeDigest", "mcpDigest"] as const)
		if (item[field] !== undefined && (typeof item[field] !== "string" || !SHA256.test(item[field] as string)))
			problems.push(`${field} must be a SHA-256 digest`);
	if (item.envelopeDigest !== undefined && item.kind !== "extension")
		problems.push("only an extension row has envelopeDigest");
	if (item.default !== undefined && item.default !== true) problems.push("default is true or absent");
	if (item.default === true && hasSource) problems.push("only a first-party row is installed by default");
	if (!strict) return problems;
	if (item.category === undefined) problems.push("category is required");
	else if (!isHubDomain(item.category)) problems.push(`category must be one of ${HUB_DOMAINS.join(", ")}`);
	if (item.lineage === undefined) problems.push("lineage is required");
	else {
		const parsedLineage = parseHubLineage(item.lineage, item, mode);
		if (typeof parsedLineage === "string") problems.push(parsedLineage);
	}
	if (typeof item.publisher !== "string") problems.push("publisher is required");
	if (item.tier === undefined) problems.push("tier is required");
	if (!isSpdxLicense(item.license)) problems.push("license is required");
	if (hasUrl && typeof item.sourceUrl === "string") {
		const url = item.sourceUrl;
		if (/^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i.test(url) || path.isAbsolute(url) || path.win32.isAbsolute(url))
			problems.push(`sourceUrl must be relative to the index: ${url}`);
		else if (!url.startsWith("packs/") || url.split("/").some((part) => part === ".." || part === "."))
			problems.push(`sourceUrl must name a directory under packs/: ${url}`);
		if (item.publisher !== "pancode") problems.push("a first-party row has publisher pancode");
		if (item.tier !== undefined && item.tier !== "core") problems.push("a first-party row has tier core");
	}
	if (hasSource) {
		const source = readRowSource(item.source, mode);
		if (typeof source !== "string" && typeof item.publisher === "string") {
			const owner = githubOwnerOf(source.repo);
			if (owner !== item.publisher)
				problems.push(`publisher ${item.publisher} does not match repository owner ${owner ?? "(unknown)"}`);
		}
		if (item.publisher === "pancode") problems.push("a community row names its own publisher, not pancode");
		if (item.tier === "core") problems.push("a core row comes from packs/, not a community source");
		if (item.tier === "verified" && typeof item.license === "string" && !HUB_VERIFIED_LICENSES.has(item.license))
			problems.push(`a verified row's license is on the allowlist, not ${item.license}`);
	}
	return problems;
}

interface HubCatalogReadOptions {
	mode?: HubIndexMode;
	/** Where a relative sourceUrl resolves; defaults to the index file's directory. */
	packsRoot?: string;
}

const STRICT_ROW_FIELDS: ReadonlySet<string> = new Set([
	"kind",
	"publisher",
	"name",
	"description",
	"category",
	"lineage",
	"audit",
	"triggers",
	"version",
	"sourceUrl",
	"source",
	"sha256",
	"license",
	"tier",
	"envelopeDigest",
	"mcpDigest",
	"default",
	"requires",
	"plugin",
	"verbs",
	"provides",
]);
const REQUIREMENT_REF_PATTERN = /^(?:skill|plugin|extension):[a-z0-9][a-z0-9.-]*$/u;

export interface HubCatalogBaseline {
	/** Human label for error messages (for example a release tag, git ref, or kept sequence). */
	label?: string;
	/** Previously published entries to enforce version-bytes immutability across all kinds and sources. */
	entries?: ReadonlyArray<{ kind: string; name: string; version?: string; sha256?: string }>;
	/** Previously published revocation tombstones that must never disappear. */
	revoked?: ReadonlyArray<Pick<HubRevocation, "sha256">>;
}

export interface HubCatalogValidationOptions extends HubCatalogReadOptions {
	/** Raw index bytes, checked against `HUB_INDEX_MAX_BYTES` (4 MiB) when provided. */
	bytes?: Uint8Array;
	/** Accepted baseline for version-bytes immutability and tombstone-retention checks. */
	baseline?: HubCatalogBaseline;
	/** Skip cross-row `requires` completeness when validating a partial row file in isolation. */
	allowExternalRequires?: boolean;
}

export interface HubCatalogValidationResult {
	ok: boolean;
	entries: HubPackEntry[];
	revoked: HubRevocation[];
	diagnostics: string[];
}

function parseStrictRevocations(value: unknown, file: string, diagnostics: string[]): HubRevocation[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		diagnostics.push(`The hub index revoked list is malformed: ${file}`);
		return [];
	}
	const out: HubRevocation[] = [];
	const seen = new Set<string>();
	for (const [index, raw] of value.entries()) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			diagnostics.push(`The hub index revoked[${index}] must be { sha256, reason, date: YYYY-MM-DD }`);
			continue;
		}
		const item = raw as Record<string, unknown>;
		const extra = Object.keys(item).filter((key) => !["sha256", "reason", "date"].includes(key));
		const rawDate = item.date instanceof Date ? item.date.toISOString().slice(0, 10) : item.date;
		if (
			extra.length > 0 ||
			typeof item.sha256 !== "string" ||
			!SHA256.test(item.sha256) ||
			typeof item.reason !== "string" ||
			item.reason.trim().length === 0 ||
			typeof rawDate !== "string" ||
			!isCalendarDate(rawDate)
		) {
			diagnostics.push(`The hub index revoked[${index}] must be { sha256, reason, date: YYYY-MM-DD }`);
			continue;
		}
		if (seen.has(item.sha256)) {
			diagnostics.push(`The hub index revoked[${index}] duplicates digest ${item.sha256}`);
			continue;
		}
		seen.add(item.sha256);
		out.push({ sha256: item.sha256, reason: item.reason.trim(), date: rawDate });
	}
	return out;
}

function checkCatalogDuplicatesAndGraph(
	entries: ReadonlyArray<HubPackEntry>,
	rawSourceUrls: ReadonlyMap<string, string>,
	revoked: ReadonlyArray<HubRevocation>,
	diagnostics: string[],
	options: HubCatalogValidationOptions,
): void {
	const byRef = new Map<string, HubPackEntry>();
	const byPluginName = new Map<string, HubPackEntry>();
	const byExtensionName = new Map<string, HubPackEntry>();
	const bySha256 = new Map<string, string>();
	const byUpstream = new Map<string, string>();
	const byLocalRoot = new Map<string, string>();
	const revokedSet = new Set(revoked.map((item) => item.sha256));

	for (const entry of entries) {
		const ref = `${entry.kind}:${entry.name}`;
		byRef.set(ref, entry);
		if (entry.sha256 && revokedSet.has(entry.sha256)) {
			diagnostics.push(`The hub index row ${ref} offers revoked digest ${entry.sha256}`);
		}
		if (entry.sha256) {
			const prior = bySha256.get(entry.sha256);
			if (prior) diagnostics.push(`The hub index duplicate content digest: ${ref} and ${prior} share ${entry.sha256}`);
			else bySha256.set(entry.sha256, ref);
		}
		if (entry.source) {
			const upstream = canonicalUpstreamKey(entry.source);
			const prior = byUpstream.get(upstream);
			if (prior) diagnostics.push(`The hub index duplicate upstream: ${ref} and ${prior} both point to ${upstream}`);
			else byUpstream.set(upstream, ref);
		} else {
			const localRoot = (rawSourceUrls.get(ref) ?? entry.sourceUrl).replace(/\/+$/u, "");
			const prior = byLocalRoot.get(localRoot);
			if (prior) diagnostics.push(`The hub index duplicate local root: ${ref} and ${prior} both point to ${localRoot}`);
			else byLocalRoot.set(localRoot, ref);
		}
		if (entry.kind === "extension") {
			const prior = byExtensionName.get(entry.name);
			if (prior) diagnostics.push(`The hub index duplicate extension name: ${entry.name}`);
			else byExtensionName.set(entry.name, entry);
		} else {
			const prior = byPluginName.get(entry.name);
			if (prior) {
				diagnostics.push(`The hub index duplicate install name: ${ref} collides with ${prior.kind}:${prior.name}`);
			} else {
				byPluginName.set(entry.name, entry);
			}
		}
	}

	// Cross-kind same-name pair is permitted ONLY for an explicitly linked plugin and serving extension from the same publisher.
	for (const [name, extension] of byExtensionName) {
		const peer = byPluginName.get(name);
		if (!peer) continue;
		const validPair =
			peer.kind === "plugin" &&
			extension.plugin === name &&
			peer.publisher !== undefined &&
			peer.publisher === extension.publisher;
		if (!validPair) {
			diagnostics.push(
				`The hub index duplicate install name: extension:${name} and ${peer.kind}:${name} are not a linked same-publisher plugin/extension pair`,
			);
		}
	}

	// Every requirement must resolve to an active row and form a DAG.
	if (!options.allowExternalRequires) {
		for (const entry of entries) {
			const ref = `${entry.kind}:${entry.name}`;
			for (const req of entry.requires ?? []) {
				if (!byRef.has(req)) diagnostics.push(`The hub index unresolved requirement: ${ref} requires ${req}`);
			}
		}
		const state = new Map<string, "visiting" | "done">();
		const stack: string[] = [];
		const visit = (ref: string): void => {
			if (state.get(ref) === "done") return;
			const at = stack.indexOf(ref);
			if (at >= 0) {
				diagnostics.push(`The hub index requirement cycle: ${[...stack.slice(at), ref].join(" -> ")}`);
				return;
			}
			const entry = byRef.get(ref);
			if (!entry) return;
			state.set(ref, "visiting");
			stack.push(ref);
			for (const req of entry.requires ?? []) visit(req);
			stack.pop();
			state.set(ref, "done");
		};
		for (const ref of byRef.keys()) visit(ref);
	}

	// Baseline checks: tombstones never disappear, and an unchanged version never acquires different bytes.
	const baseline = options.baseline;
	if (baseline) {
		const since = baseline.label ? ` since ${baseline.label}` : "";
		for (const prev of baseline.revoked ?? []) {
			if (!revokedSet.has(prev.sha256))
				diagnostics.push(`The hub index dropped revocation tombstone ${prev.sha256}${since}`);
		}
		const prevByRef = new Map((baseline.entries ?? []).map((entry) => [`${entry.kind}:${entry.name}`, entry]));
		for (const entry of entries) {
			const ref = `${entry.kind}:${entry.name}`;
			const prev = prevByRef.get(ref);
			if (prev && prev.version === entry.version && prev.sha256 && entry.sha256 && prev.sha256 !== entry.sha256) {
				diagnostics.push(
					`The hub index version immutability violation: ${ref} changed bytes${since} while keeping version ${entry.version}`,
				);
			}
		}
	}
}

/**
 * The single strict catalog-wide validator shared by `hub:pin`, offline `hub:check`,
 * publish preflight, client `refreshRemoteIndex`, and `site/hub-catalog.mjs`.
 */
export function validateHubCatalog(
	parsed: unknown,
	file: string,
	options: HubCatalogValidationOptions = {},
): HubCatalogValidationResult {
	const mode = options.mode ?? "operator";
	const strict = mode !== "operator";
	const base = options.packsRoot ?? path.dirname(file);
	const diagnostics: string[] = [];
	if (options.bytes && options.bytes.byteLength > HUB_INDEX_MAX_BYTES) {
		diagnostics.push(`The hub index ${file} exceeds ${HUB_INDEX_MAX_BYTES} bytes (${options.bytes.byteLength} bytes)`);
	}
	if (strict) {
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			diagnostics.push(`The hub index ${file} must be a mapping containing an entries list`);
			return { ok: false, entries: [], revoked: [], diagnostics };
		}
		const extraTop = Object.keys(parsed).filter((key) => key !== "entries" && key !== "revoked");
		if (extraTop.length > 0)
			diagnostics.push(`The hub index ${file} has unknown top-level field(s): ${extraTop.join(", ")}`);
	}
	const rows: unknown[] | undefined = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
			? (parsed as { entries: unknown[] }).entries
			: undefined;
	if (!rows) {
		diagnostics.push(`The hub index must be a list or contain an entries list: ${file}`);
		return { ok: false, entries: [], revoked: [], diagnostics };
	}
	const rawRevoked =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as { revoked?: unknown }).revoked
			: undefined;
	const revoked = strict ? parseStrictRevocations(rawRevoked, file, diagnostics) : [];
	const seen = new Set<string>();
	const rawSourceUrls = new Map<string, string>();
	const entries = rows.flatMap((row): HubPackEntry[] => {
		if (!row || typeof row !== "object" || Array.isArray(row)) {
			diagnostics.push(`The hub index entry malformed: ${file}`);
			return [];
		}
		const item = row as Record<string, unknown>;
		if (strict) {
			const unknownFields = Object.keys(item).filter((key) => !STRICT_ROW_FIELDS.has(key));
			if (unknownFields.length > 0) {
				diagnostics.push(
					`The hub index row dropped (${String(item.kind)}:${String(item.name)}): unknown field(s): ${unknownFields.join(", ")}`,
				);
				return [];
			}
		}
		const declaresSource = item.source !== undefined;
		if (
			!isHubKind(item.kind) ||
			typeof item.name !== "string" ||
			!isPluginId(item.name) ||
			typeof item.description !== "string" ||
			item.description.trim().length === 0 ||
			(!declaresSource && (typeof item.sourceUrl !== "string" || item.sourceUrl.trim().length === 0)) ||
			!isSemanticVersion(item.version) ||
			typeof item.sha256 !== "string" ||
			!SHA256.test(item.sha256)
		) {
			diagnostics.push(
				`The hub index entry requires name, description, source or sourceUrl, version, and full-tree sha256: ${String(item.name ?? file)}`,
			);
			return [];
		}
		const problems = hubRowProblems(item, mode);
		if (problems.length > 0) {
			diagnostics.push(`The hub index row dropped (${item.kind}:${item.name}): ${problems.join("; ")}`);
			return [];
		}
		const identity = `${item.kind}:${item.name}`;
		if (strict) {
			if (seen.has(identity)) {
				diagnostics.push(`The hub index row dropped (${item.kind}:${item.name}): a second row with the same kind and name`);
				return [];
			}
			seen.add(identity);
		}
		if (
			item.requires !== undefined &&
			(!Array.isArray(item.requires) ||
				item.requires.some((ref) => typeof ref !== "string" || (strict && !REQUIREMENT_REF_PATTERN.test(ref))))
		) {
			diagnostics.push(`hub_requirement_malformed: ${item.name}`);
			return [];
		}
		const source = declaresSource ? (readRowSource(item.source, mode) as HubRowSource) : undefined;
		const sourceUrlText = typeof item.sourceUrl === "string" ? item.sourceUrl : "";
		const remote = !source && /^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i.test(sourceUrlText);
		if (remote && !parsePluginGithubSource(sourceUrlText)) {
			diagnostics.push(`unsupported hub index source: ${sourceUrlText}`);
			return [];
		}
		const provides = providedResources(item.provides, item.name, diagnostics);
		if (
			item.plugin !== undefined &&
			(item.kind !== "extension" || typeof item.plugin !== "string" || !isPluginId(item.plugin))
		) {
			diagnostics.push(`The hub index plugin ignored (only an extension names a plugin it serves): ${item.name}`);
		}
		const serves =
			item.kind === "extension" && typeof item.plugin === "string" && isPluginId(item.plugin) ? item.plugin : undefined;
		if (
			strict &&
			item.verbs !== undefined &&
			(item.kind !== "extension" ||
				!Array.isArray(item.verbs) ||
				item.verbs.some((verb) => typeof verb !== "string" || !/^[a-z][a-z0-9-]*$/u.test(verb)))
		) {
			diagnostics.push(`The hub index verbs invalid for ${item.kind}:${item.name}`);
		}
		const verbs =
			item.kind === "extension" && Array.isArray(item.verbs)
				? item.verbs.filter((verb): verb is string => typeof verb === "string" && /^[a-z][a-z0-9-]*$/u.test(verb))
				: [];
		const publisher =
			typeof item.publisher === "string"
				? item.publisher
				: source
					? githubOwnerOf(source.repo)
					: remote
						? parsePluginGithubSource(sourceUrlText)?.owner.toLowerCase()
						: undefined;
		const category: HubDomain | undefined = isHubDomain(item.category) ? item.category : undefined;
		const parsedLineage = strict ? parseHubLineage(item.lineage, item, mode) : undefined;
		const lineage = parsedLineage && typeof parsedLineage !== "string" ? parsedLineage : undefined;
		if (!source) rawSourceUrls.set(identity, sourceUrlText);
		return [
			{
				kind: item.kind,
				name: item.name,
				description: item.description,
				sourceUrl: source ? hubSourceUrl(source) : remote ? sourceUrlText : path.resolve(base, sourceUrlText),
				version: item.version,
				sha256: item.sha256,
				origin: "catalog",
				...(source ? { source } : {}),
				...(publisher && HUB_PUBLISHER_PATTERN.test(publisher) ? { publisher } : {}),
				...(typeof item.license === "string" ? { license: item.license } : {}),
				...(strict && typeof item.tier === "string" ? { tier: item.tier as HubTier } : {}),
				...(typeof item.envelopeDigest === "string" ? { envelopeDigest: item.envelopeDigest } : {}),
				...(typeof item.mcpDigest === "string" ? { mcpDigest: item.mcpDigest } : {}),
				...(mode === "bundled" && item.default === true ? { default: true as const } : {}),
				...(category ? { category } : {}),
				...(lineage ? { lineage } : {}),
				...(isHubAuditState(item.audit) ? { audit: item.audit } : {}),
				...(Array.isArray(item.triggers)
					? { triggers: item.triggers.filter((value): value is string => typeof value === "string") }
					: {}),
				...(Array.isArray(item.requires) ? { requires: item.requires as HubRequirementRef[] } : {}),
				...(serves ? { plugin: serves } : {}),
				...(verbs.length > 0 ? { verbs } : {}),
				...(provides ? { provides } : {}),
				index: path.resolve(file),
			},
		];
	});
	if (strict) {
		checkCatalogDuplicatesAndGraph(entries, rawSourceUrls, revoked, diagnostics, options);
		// Official bundled and remote catalogs fail closed: any catalog-wide or row diagnostic yields zero trusted rows.
		if (diagnostics.length > 0) return { ok: false, entries: [], revoked: [], diagnostics };
	}
	return { ok: diagnostics.length === 0, entries, revoked, diagnostics };
}

/** Parse index rows already read from YAML. Retained as a named export for `site/hub-catalog.mjs`. */
function parseHubIndexRows(
	parsed: unknown,
	file: string,
	diagnostics: string[],
	options: HubCatalogValidationOptions = {},
): HubPackEntry[] {
	const rows: unknown[] | undefined = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
			? (parsed as { entries: unknown[] }).entries
			: undefined;
	if (!rows) throw new Error("The hub index must be a list or contain an entries list");
	const result = validateHubCatalog(parsed, file, options);
	diagnostics.push(...result.diagnostics);
	return result.entries;
}

export { parseHubIndexRows };

export function readPluginCatalog(
	file: string,
	diagnostics: string[],
	options: HubCatalogReadOptions = {},
): HubPackEntry[] {
	if (!existsSync(file)) return [];
	// The bundled index is package bytes, so its parse comes from the build (src/core/packaged-yaml.ts).
	const parse = options.mode === "bundled" ? parsePackagedYaml : parseYaml;
	try {
		return parseHubIndexRows(parse(readFileSync(file, "utf8")), file, diagnostics, options);
	} catch (error) {
		diagnostics.push(`The hub index unreadable: ${error instanceof Error ? error.message : String(error)}`);
		return [];
	}
}

/** The index shipped inside this PanCode package; rows from it are the only "bundled" evidence. */
export function bundledHubIndexPath(): string {
	return path.join(resolvePackageRoot(), "hub", "index.yaml");
}

export function bundledPluginCatalog(diagnostics: string[]): HubPackEntry[] {
	try {
		return readPluginCatalog(bundledHubIndexPath(), diagnostics, { mode: "bundled" });
	} catch (error) {
		diagnostics.push(`The hub index unavailable: ${error instanceof Error ? error.message : String(error)}`);
		return [];
	}
}
