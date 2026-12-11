// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import { sha256Hex } from "../../src/core/hash.js";
import * as sig from "../../src/domains/hub/hub-signature.js";
import * as trust from "../../src/domains/hub/hub-trust.js";
import { canonicalHubRepo } from "../../src/domains/plugins/catalog.js";
import { pluginContentDigest } from "../../src/domains/plugins/integrity.js";

const DAY_MS = 86_400_000;
const GIT_STRIP = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"];
const SNAPSHOT_KEYS = ["certificate", "envelope", "index", "trustState", "operatorSentinel"] as const;

type Rec = Record<string, unknown>;
type PStr<K extends string> = Partial<Record<K, string>>;
export type SshKeyPair = Record<"privateKeyPath" | "publicKey", string>;
export type RepoHandle = Record<"canonical" | "url" | "bareDir" | "workDir", string>;
export type KeptSnapshot = Record<(typeof SNAPSHOT_KEYS)[number], Buffer>;
export type SigningFixture = ReturnType<typeof createSigningFixture>;
type StmtOpts = { sequence: number } & PStr<"commit" | "generatedAt" | "expires" | "indexPath" | "indexSha256">;
type CommitOpts = { message: string; signer?: SshKeyPair; subdirs: readonly string[] } & PStr<"branch" | "resetFrom">;
type PluginOpts = Record<"name" | "version" | "description", string> &
	PStr<"license"> & { resources?: Record<string, string>; requires?: string[] };
type ExtOpts = Record<"id" | "version" | "description", string> &
	PStr<"plugin" | "license" | "entrypoint"> & { commands?: Rec[]; ui?: string[]; exec?: boolean };
type McpOpts = { serverId?: string; toolActionClasses?: Record<string, string> };
type Remote = Record<"sha256" | "commit", string> & PStr<"name" | "version" | "repo" | "subdir" | "category">;
type PairedOpts = {
	coreSkill?: { name?: string; sha256: string; sourceUrl?: string };
	plugin?: Remote & { requires?: string[]; mcpDigest?: string };
	extension?: Remote & { plugin?: string; envelopeDigest?: string };
	revoked?: ReadonlyArray<Record<"sha256" | "reason" | "date", string>>;
};

export const encodeEnvelope = (envelope: object): Uint8Array =>
	Buffer.from(`${JSON.stringify(envelope, null, "\t")}\n`, "utf8");

export function createSigningFixture(o: { sequence?: number } & PStr<"notBefore" | "notAfter"> = {}) {
	const root = generateKeyPairSync("ed25519");
	const signing = generateKeyPairSync("ed25519");
	const rootPub = sig.hubPublicKeyBase64(root.publicKey);
	const signingPub = sig.hubPublicKeyBase64(signing.publicKey);
	const signingKeyId = sig.hubKeyId(signingPub);
	if (!signingKeyId) throw new Error("failed to derive Ed25519 signing key id");
	const notBefore = o.notBefore ?? "2026-01-01T00:00:00.000Z";
	const notAfter = o.notAfter ?? "2027-12-31T00:00:00.000Z";
	const keys = [{ keyId: signingKeyId, publicKey: signingPub, notBefore, notAfter }];
	const payload = { sequence: o.sequence ?? 1, keys, revoked: [] };
	const certificateBytes = encodeEnvelope(sig.signHubEnvelope(sig.HUB_KEYS_PAYLOAD_TYPE, payload, [root.privateKey]));
	const pair = { rootKey: root.privateKey, rootPub, signingKey: signing.privateKey };
	return { ...pair, signingPub, signingKeyId, certificateBytes };
}

export function signIndexStatement(indexBytes: Uint8Array, key: KeyObject, now: Date, o: StmtOpts): Uint8Array {
	const generatedAt = o.generatedAt ?? new Date(now.getTime() - 3_600_000).toISOString();
	const expires = o.expires ?? new Date(now.getTime() + 30 * DAY_MS).toISOString();
	const indexPath = o.indexPath ?? "hub/index.yaml";
	const indexSha256 = o.indexSha256 ?? sha256Hex(indexBytes);
	const body = {
		sequence: o.sequence,
		generatedAt,
		expires,
		commit: o.commit ?? "a".repeat(40),
		indexPath,
		indexSha256,
	};
	return encodeEnvelope(sig.signHubEnvelope(sig.HUB_INDEX_PAYLOAD_TYPE, body, [key]));
}

export const assetMapFetch =
	(assets: Partial<Record<string, Uint8Array>>): trust.HubAssetFetch =>
	async (url) => {
		const bytes = assets[path.posix.basename(url.pathname)];
		if (bytes === undefined) throw new Error(`${url.href} answered HTTP 404`);
		return bytes;
	};

export function cleanGitEnv(): NodeJS.ProcessEnv {
	const base = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
	const env: NodeJS.ProcessEnv = { ...process.env, ...base };
	for (const key of GIT_STRIP) Reflect.deleteProperty(env, key);
	return env;
}

export const runGit = (cwd: string, args: ReadonlyArray<string>): string =>
	execFileSync("git", args, { cwd, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function makeSshKey(dir: string, label: string): SshKeyPair {
	const privateKeyPath = path.join(dir, `${label}_ed25519`);
	const args = ["-q", "-t", "ed25519", "-N", "", "-C", `${label}@fixture.test`, "-f", privateKeyPath];
	execFileSync("ssh-keygen", args, { env: cleanGitEnv() });
	const pub = readFileSync(`${privateKeyPath}.pub`, "utf8").trim().split(/\s+/u).slice(0, 2).join(" ");
	return { privateKeyPath, publicKey: pub };
}

export function initFixtureRepo(baseDir: string, url: string): RepoHandle {
	const canonical = canonicalHubRepo(url);
	const slug = canonical.replace(/^https:\/\/github\.com\//u, "").replaceAll("/", "__");
	const bareDir = path.join(baseDir, "bare", `${slug}.git`);
	const workDir = path.join(baseDir, "work", slug);
	mkdirSync(bareDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	runGit(bareDir, ["init", "-q", "--bare"]);
	runGit(bareDir, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
	runGit(bareDir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
	runGit(workDir, ["init", "-q", "-b", "main"]);
	runGit(workDir, ["remote", "add", "origin", pathToFileURL(bareDir).href]);
	return { canonical, url, bareDir, workDir };
}

export function commitTree(repo: RepoHandle, files: Record<string, string>, o: CommitOpts) {
	if (o.branch) runGit(repo.workDir, ["checkout", "-q", "-B", o.branch, ...(o.resetFrom ? [o.resetFrom] : [])]);
	for (const top of new Set(Object.keys(files).map((f) => f.split("/")[0]))) {
		if (top && top !== ".git") rmSync(path.join(repo.workDir, top), { recursive: true, force: true });
	}
	writeFiles(repo.workDir, files);
	runGit(repo.workDir, ["add", "-A"]);
	const sigArgs = o.signer
		? ["-c", "commit.gpgsign=true", "-c", "gpg.format=ssh", "-c", `user.signingkey=${o.signer.privateKeyPath}`]
		: ["-c", "commit.gpgsign=false"];
	const id = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"];
	runGit(repo.workDir, [...id, ...sigArgs, "commit", "-q", "--allow-empty", "-m", o.message]);
	const commit = runGit(repo.workDir, ["rev-parse", "HEAD"]);
	runGit(repo.workDir, ["push", "-q", "origin", `HEAD:refs/heads/${o.branch ?? "main"}`]);
	const digests = new Map(o.subdirs.map((sub) => [sub, pluginContentDigest(path.join(repo.workDir, sub))]));
	const digest = (sub: string) => {
		const hit = digests.get(sub);
		if (hit === undefined) throw new Error(`missing captured digest for ${sub}`);
		return hit;
	};
	return { commit, digest };
}

export function writeFiles(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const target = path.join(root, rel);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, content, "utf8");
	}
}

export const skillMd = (name: string, description: string, body = "Fixture procedure.\n"): string =>
	`---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nlicense: MIT\n---\n\n# ${name}\n\n${body}`;

export function pluginManifest(o: PluginOpts): string {
	const $schema = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
	const ext = { manifestVersion: 1, resources: o.resources ?? { skills: "skills" } };
	if (o.requires) Object.assign(ext, { requires: o.requires });
	const head = { $schema, name: o.name, version: o.version, description: o.description };
	const doc = { ...head, license: o.license ?? "MIT", author: { name: "Fixture" }, extensions: { "dev.pancode": ext } };
	return `${JSON.stringify(doc, null, "\t")}\n`;
}

export function extensionManifestYaml(o: ExtOpts): string {
	const commands = o.commands ?? [{ name: "open", description: "Open fixture desk." }];
	const permissions = { fs: { read: [], write: [] }, exec: o.exec ?? false, net: false };
	const entrypoint = o.entrypoint ?? "runtime/extension.ts";
	const runtime = { api: 2, entrypoint, commands, events: [], ui: o.ui ?? ["status"], permissions };
	const head = { id: o.id, name: `Fixture ${o.id}`, version: o.version, description: o.description };
	const extra = o.plugin ? { plugin: o.plugin } : {};
	return stringifyYaml({ ...head, license: o.license ?? "MIT", ...extra, runtime });
}

export function mcpJson(command: string, args: string[], o?: McpOpts): string {
	const server = { type: "stdio", command, args, toolActionClasses: o?.toolActionClasses ?? { ping: "read" } };
	return `${JSON.stringify({ mcpServers: { [o?.serverId ?? "fixture"]: server } }, null, "\t")}\n`;
}

export function makePairedCatalogDoc(o: PairedOpts): { entries: Rec[]; revoked: Rec[] } {
	const entries: Rec[] = [];
	const row = (kind: "plugin" | "extension", r: Remote, extra: Rec) => {
		const repo = r.repo ?? "https://github.com/acme/suite";
		const source = { repo, commit: r.commit, subdir: r.subdir ?? `packages/${kind}` };
		const lineage = { kind: "community", publisher: "acme", source: repo };
		const head = { kind, publisher: "acme", name: r.name ?? "desk", version: r.version ?? "1.0.0" };
		const body = { description: `Fixture ${kind}.`, category: r.category ?? "papers-and-writing", lineage, source };
		return { ...head, ...body, sha256: r.sha256, license: "MIT", tier: "verified", ...extra };
	};
	if (o.coreSkill) {
		const { name = "core-base", sha256, sourceUrl = "packs/skills/core-base" } = o.coreSkill;
		const head = { kind: "skill", publisher: "pancode", name, description: "Bundled fixture skill." };
		const body = { category: "developer-tools", lineage: { kind: "native" }, audit: "pass", version: "1.0.0" };
		entries.push({ ...head, ...body, sourceUrl, sha256, license: "LicenseRef-PanCode-1.0", tier: "core" });
	}
	if (o.plugin) {
		const { requires, mcpDigest } = o.plugin;
		entries.push(row("plugin", o.plugin, { ...(requires && { requires }), ...(mcpDigest && { mcpDigest }) }));
	}
	if (o.extension) {
		const { plugin, envelopeDigest, name } = o.extension;
		entries.push(
			row("extension", o.extension, { plugin: plugin ?? name ?? "desk", ...(envelopeDigest && { envelopeDigest }) }),
		);
	}
	return { entries, revoked: (o.revoked ?? []).map((r) => ({ ...r })) };
}

export const readOptionalBytes = (file: string): Buffer | undefined =>
	existsSync(file) ? readFileSync(file) : undefined;

export function readKeptSnapshot(stateDir: string, sentinel: string): KeptSnapshot {
	const dir = path.join(stateDir, "hub-index");
	const assets = [trust.HUB_CERTIFICATE_ASSET, trust.HUB_ENVELOPE_ASSET, trust.HUB_INDEX_ASSET];
	const [certificate, envelope, index] = assets.map((f) => readFileSync(path.join(dir, f))) as [Buffer, Buffer, Buffer];
	const trustState = readFileSync(path.join(stateDir, "hub-trust.json"));
	return { certificate, envelope, index, trustState, operatorSentinel: readFileSync(sentinel) };
}

export function assertSnapshotByteIdentical(stateDir: string, sentinel: string, exp: KeptSnapshot, label: string) {
	const actual = readKeptSnapshot(stateDir, sentinel);
	for (const key of SNAPSHOT_KEYS) ok(actual[key].equals(exp[key]), `${label}: kept ${key} bytes changed`);
}
