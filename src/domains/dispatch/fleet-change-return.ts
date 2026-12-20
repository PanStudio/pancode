// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { relative, resolve, sep } from "node:path";
import { PANCODE_COMMIT_EMAIL, PANCODE_COMMIT_NAME } from "../../core/commit-attribution.js";
import { landCommitAttribution } from "../../core/git-commit-attribution.js";
import { sha256Hex } from "../../core/hash.js";
import { gitVia } from "../../core/internal-git-run.js";
import { writeRootsCover } from "../../core/path-boundary.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { PROJECT_IGNORE } from "../../core/project-ignore.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { shellQuote } from "../../core/shell-quote.js";
import { canonicalDeliveryJson, deriveDeliveryKeys } from "../../lib/worker-wire/delivery-codec.js";
import type { WorkManifest } from "../../lib/worker-wire/delivery-work.js";
import type { TaskWorktree, TaskWorktreeRemote } from "../../tools/task-worktree.js";
import {
	COMMIT_IDENTITY,
	type GitIdent,
	hostCommitIdents,
	LEFT_UNCOMMITTED_LIST_LIMIT,
} from "../../tools/worktree-commit.js";
import {
	applyOrReconcileStagedWork,
	assembleStagedWorkArtifacts,
	type DeliveryGitRunner,
	importStagedWorkBundle,
} from "./delivery-return.js";
import {
	type DeliveryFaultHook,
	type HomeDeliveryIo,
	type HomeDeliveryRecord,
	homeDeliveryPaths,
	readHomeDeliveryRecord,
	readHomeReceiptPrivateKeyPem,
	readHomeWorkReturnSidecar,
	readOwnedRegularFileSync,
	unwrapHomeToken,
	updateHomeDeliveryRecord,
} from "./delivery-state.js";
import { syncDeliveryStatusSnapshot } from "./delivery-status.js";
import type { SshHostEndpoint } from "./transport.js";
import { buildSshArgs } from "./transport.js";

/**
 * Remote operations own only this run's worktree and branch. Nothing removes them on failure.
 *
 * The commit applies the rule of `commitWorktreePath`: tracked changes, what the
 * worker staged, and the untracked files in `authored` (every one when it is
 * null). It reports the files it left out and a stamp of them, and cleanup
 * force-removes the worktree only while that stamp still holds, so a file that
 * arrived after the import is never deleted.
 */
const REMOTE_OPERATION = `
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto');
const input=JSON.parse(fs.readFileSync(0,'utf8')),w=input.worktree,NUL=String.fromCharCode(0),NL=String.fromCharCode(10);
function run(env,cwd,args){const r=cp.spawnSync('git',['-C',cwd,'-c','core.hooksPath=/dev/null',...args],{env,encoding:'utf8',timeout:30000,maxBuffer:16*1024*1024});if(r.status!==0)throw Error(r.stderr||'remote git failed');return r.stdout;}
function raw(cwd,...args){return run(process.env,cwd,args);}
function git(cwd,...args){return raw(cwd,...args).trim();}
function untracked(){return raw(w.path,'ls-files','--others','--exclude-standard','-z').split(NUL).filter(Boolean);}
function untrackedState(){const paths=untracked(),h=crypto.createHash('sha256');let directory=null;for(const p of paths){let s='gone';try{const t=fs.lstatSync(path.join(w.path,p),{bigint:true});if(t.isDirectory())directory??=p;s=[t.mode,t.ino,t.size,t.mtimeNs,t.ctimeNs].join(':');}catch{}h.update(p+NUL+s+NUL);}return {paths,digest:h.digest('hex'),directory};}
function authoredSet(){if(input.authored===null)return null;const roots=[w.path];try{roots.push(fs.realpathSync(w.path));}catch{}const set=new Set();for(const p of input.authored)for(const r of roots){const x=path.relative(r,path.resolve(p));if(x&&x!=='..'&&!x.startsWith('..'+path.sep)&&!path.isAbsolute(x))set.add(x.split(path.sep).join('/'));}return set;}
let out;
function safeParent(){const rel=path.relative(w.root,w.path);if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw Error('remote worktree must be inside project');let current=w.root;for(const part of rel.split(path.sep).slice(0,-1)){current=path.join(current,part);if(fs.existsSync(current)){if(fs.lstatSync(current).isSymbolicLink()||!fs.statSync(current).isDirectory())throw Error('unsafe worktree parent');}else fs.mkdirSync(current,{mode:448});}}
function coversWorktrees(text){const rules=new Set(['*','/*','**','/**','worktrees','worktrees/','/worktrees','/worktrees/','worktrees/*','/worktrees/*','worktrees/**','/worktrees/**']);let ok=false;for(const raw of text.split(/\\r?\\n/)){const line=raw.trimEnd();if(!line||line.startsWith('#'))continue;if(line.startsWith('!')){if(rules.has(line.slice(1)))ok=false;}else if(rules.has(line))ok=true;}return ok;}
function ensureWorktreesExclude(){const exclude=git(w.root,'rev-parse','--path-format=absolute','--git-path','info/exclude');const rules=fs.existsSync(exclude)?fs.readFileSync(exclude,'utf8'):'';if(!rules.split(/\\r?\\n/).includes('/.pancode/worktrees/')){fs.mkdirSync(path.dirname(exclude),{recursive:true});fs.appendFileSync(exclude,(rules.length===0||rules.endsWith(NL)?'':NL)+'/.pancode/worktrees/'+NL);}}
const owner=path.join(path.dirname(w.path),w.runId+'.remote-owner.json');
function ownership(){const found=JSON.parse(fs.readFileSync(owner,'utf8'));for(const key of ['root','path','branch','base','ownerToken'])if(found[key]!==w[key])throw Error('remote worktree ownership changed');if(git(w.path,'symbolic-ref','HEAD')!=='refs/heads/'+w.branch)throw Error('remote worktree branch changed');}
try {
 if(input.op==='prepare'){
  if(git(w.root,'rev-parse','HEAD')!==w.base||git(w.root,'status','--porcelain','--untracked-files=all'))throw Error('remote source baseline or clean tree changed');
  safeParent();
  const ignoreDir=path.join(w.root,'.pancode'),ignoreFile=path.join(ignoreDir,'.gitignore');
  if(!fs.existsSync(ignoreFile)){try{fs.mkdirSync(ignoreDir,{mode:448});}catch(e){if(e.code!=='EEXIST')throw e;}if(!fs.lstatSync(ignoreDir).isSymbolicLink()&&fs.statSync(ignoreDir).isDirectory()){try{fs.writeFileSync(ignoreFile,input.projectIgnore,{mode:384,flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}}}
  if(fs.existsSync(ignoreFile)&&!coversWorktrees(fs.readFileSync(ignoreFile,'utf8')))ensureWorktreesExclude();
  fs.writeFileSync(owner,JSON.stringify(w),{mode:384,flag:'wx'});
  git(w.root,'worktree','add','-b',w.branch,w.path,w.base);
 }else{
  ownership();
  if(input.op==='commit'){
   if(git(w.path,'merge-base',w.base,'HEAD')!==w.base)throw Error('remote branch lost its approved baseline');
   git(w.path,'add','-u','--','.');
   const authored=authoredSet(),take=untracked().filter((p)=>authored===null||authored.has(p));
   for(let i=0;i<take.length;i+=256)git(w.path,'add','--',...take.slice(i,i+256).map((p)=>':(top,literal)'+p));
   const id=input.identity;if(git(w.path,'diff','--cached','--name-only'))run({...process.env,GIT_AUTHOR_NAME:id.author.name,GIT_AUTHOR_EMAIL:id.author.email,GIT_COMMITTER_NAME:id.committer.name,GIT_COMMITTER_EMAIL:id.committer.email},w.path,['commit','-m',input.message]);
   const remaining=untrackedState();
   out={commit:git(w.path,'rev-parse','HEAD'),untracked:remaining.digest,left:remaining.paths.slice(0,input.listLimit),leftCount:remaining.paths.length};
  }else if(input.op==='cleanup'){
   const remaining=untrackedState();
   if(remaining.directory!==null)throw Error('remote worktree has untracked directory '+remaining.directory+'; destructive cleanup refused; preserved');
   if(git(w.path,'rev-parse','HEAD')!==input.commit||git(w.path,'status','--porcelain','--untracked-files=no')||remaining.digest!==input.untracked)throw Error('remote worktree changed after import; preserved');
   git(w.root,'worktree','remove','--force',w.path);git(w.root,'branch','-D',w.branch);fs.unlinkSync(owner);
   out={commit:input.commit};
  }else throw Error('unknown remote operation');
 }
 console.log(JSON.stringify(out??{commit:git(w.path,'rev-parse','HEAD')}));
}catch(error){console.error(error.message);process.exit(1);}
`;

export interface FleetChangeReturn {
	host: SshHostEndpoint;
	worktree: TaskWorktree;
}

/** What the remote commit produced: the commit to import and the untracked files it left on the host. */
export interface FleetChangeImport {
	commit: string;
	/** Stamp of the untracked files beside the commit; cleanup refuses once it no longer holds. */
	untracked: string;
	/** Absent when the remote commit left no file out. */
	leftUncommitted?: { count: number; paths: string[] };
	/** True when a v1 SSH work delivery reported unaccounted or unreturned items on the remote checkout (#41). */
	unaccountedWork?: boolean;
	/** Number of unreturned remote items recorded in the verified WorkManifest (#41). */
	unreturnedCount?: number;
	/** True when imported from local encrypted staged spool artifacts with zero post-run SSH git fetch (#41). */
	stagedDelivery?: true;
	/** Private local staging directory for verified non-git declared outputs (#41). */
	returnedFilesDir?: string | null;
	/** Outcome of the write-ahead task-worktree apply transaction (`applied` or `held`) (#41). */
	applyPhase?: "applied" | "held";
	/** Drift or hold explanation when `applyPhase === "held"` (#41). */
	applyReason?: string;
}

export interface ImportStagedFleetChangesInput {
	stateDir: string;
	runId: string;
	deliveryId: string;
	rootDigest: string;
	worktree: TaskWorktree;
	writeRoots: ReadonlyArray<string>;
	protectedPaths: ReadonlyArray<string>;
	expectedManifest?: WorkManifest;
	allowMutate?: boolean;
	holdReason?: string;
	runGit?: DeliveryGitRunner;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
}

interface RemoteCommitIdentity {
	author: GitIdent;
	committer: GitIdent;
}

/**
 * Who the remote commit names, decided on the host because the commit lands
 * here: the author and committer a local task commit would record, and PanCode as
 * author with that committer as co-author when `commitAuthor` is `auto`, as
 * for `commitWorktreePath`. The identity travels in the JSON on stdin and
 * reaches git as environment values, so no shell ever parses a name.
 */
function remoteCommitAttribution(
	w: TaskWorktree,
	agentId?: string,
): { identity: RemoteCommitIdentity; message: string } {
	const { author, committer } = hostCommitIdents(w.root, COMMIT_IDENTITY);
	const { authorship, message } = landCommitAttribution(
		w.root,
		`PanCode remote task ${w.runId}`,
		agentId === undefined ? {} : { agentId },
	);
	return {
		identity: {
			author: authorship === null ? author : { name: PANCODE_COMMIT_NAME, email: PANCODE_COMMIT_EMAIL },
			committer,
		},
		message,
	};
}

type RemoteRequest =
	| { op: "prepare"; projectIgnore: string }
	| { op: "commit"; authored: string[] | null; listLimit: number; identity: RemoteCommitIdentity; message: string }
	| { op: "cleanup"; commit: string; untracked: string };

interface RemoteResponse {
	commit: string;
	untracked?: unknown;
	left?: unknown;
	leftCount?: unknown;
}

async function remote(input: FleetChangeReturn, request: RemoteRequest): Promise<RemoteResponse> {
	const result = await runCommandVector("ssh", buildSshArgs(input.host, `node -e ${shellQuote(REMOTE_OPERATION)}`), {
		input: JSON.stringify({ ...request, worktree: input.worktree }),
		timeoutMs: 60_000,
		maxOutputBytes: 128_000,
	});
	if (result.exitCode !== 0)
		throw new Error(
			`SSH change return: ${result.stderr.trim()}; remote branch ${input.worktree.branch} and worktree ${input.worktree.path} are preserved for recovery`,
		);
	const value = JSON.parse(result.stdout) as RemoteResponse;
	if (typeof value.commit !== "string" || !/^[a-f0-9]{40,64}$/.test(value.commit))
		throw new Error("SSH change return: invalid remote commit");
	return value;
}

/** The remote commit, read only when every field has the shape the operation writes. */
async function remoteCommit(
	input: FleetChangeReturn,
	authoredPaths: Iterable<string> | null,
	agentId?: string,
): Promise<FleetChangeImport> {
	const value = await remote(input, {
		op: "commit",
		authored: authoredPaths === null ? null : [...authoredPaths],
		listLimit: LEFT_UNCOMMITTED_LIST_LIMIT,
		...remoteCommitAttribution(input.worktree, agentId),
	});
	const { untracked, left, leftCount } = value;
	if (
		typeof untracked !== "string" ||
		!/^[a-f0-9]{64}$/.test(untracked) ||
		!Array.isArray(left) ||
		!left.every((entry): entry is string => typeof entry === "string") ||
		typeof leftCount !== "number" ||
		!Number.isSafeInteger(leftCount) ||
		leftCount < left.length
	)
		throw new Error("SSH change return: invalid remote commit report");
	return {
		commit: value.commit,
		untracked,
		...(leftCount > 0 ? { leftUncommitted: { count: leftCount, paths: left } } : {}),
	};
}

export async function prepareFleetChangeReturn(
	host: SshHostEndpoint,
	worktree: TaskWorktree,
): Promise<FleetChangeReturn> {
	const input = { host, worktree };
	await remote(input, { op: "prepare", projectIgnore: PROJECT_IGNORE });
	return input;
}

async function git(root: string, args: string[], env?: Record<string, string>): Promise<string> {
	const result = await gitVia(runCommandVector, ["-C", root, "-c", "core.hooksPath=/dev/null", ...args], {
		timeoutMs: 60_000,
		maxOutputBytes: 1024 * 1024,
		...(env ? { env } : {}),
	});
	if (result.exitCode !== 0) throw new Error(`SSH change return: ${result.stderr.trim()}`);
	return result.stdout;
}

/**
 * Commit the remote worktree, fetch into a private ref, validate the exact
 * commit, then fast-forward only the owned local task tree. `authoredPaths` is
 * the run's host-observed write record, or null when it has none, as for
 * `commitWorktreePath`.
 */
export async function importFleetChanges(
	input: FleetChangeReturn,
	authoredPaths: Iterable<string> | null,
	writeRoots: ReadonlyArray<string>,
	protectedPaths: ReadonlyArray<string>,
	agentId?: string,
): Promise<FleetChangeImport> {
	const { host, worktree: w } = input;
	const imported = await remoteCommit(input, authoredPaths, agentId);
	const { commit } = imported;
	// Drops the host, `--` and the empty command: git supplies its own host and remote command to GIT_SSH_COMMAND.
	const sshOptions = buildSshArgs(host, "").slice(0, -3);
	const endpoint = `${host.user ? `${host.user}@` : ""}${host.host.includes(":") ? `[${host.host}]` : host.host}:${w.root}`;
	const fetchedRef = `refs/pancode/remote/${w.runId}`;
	await git(
		w.root,
		["fetch", "--no-tags", "--no-write-fetch-head", "--", endpoint, `refs/heads/${w.branch}:${fetchedRef}`],
		{ GIT_SSH_COMMAND: ["ssh", ...sshOptions.map(shellQuote)].join(" ") },
	);
	if ((await git(w.root, ["rev-parse", fetchedRef])).trim() !== commit)
		throw new Error("SSH change return: branch changed during transfer; preserved");
	if ((await git(w.root, ["merge-base", w.base, commit])).trim() !== w.base)
		throw new Error("SSH change return: returned commit does not descend from approved baseline");
	// The first parent chain must end at the baseline; merge commits could import unrelated history.
	if ((await git(w.root, ["rev-list", "--merges", `${w.base}..${commit}`])).trim())
		throw new Error("SSH change return: merge commits are not supported; remote branch preserved");
	const changed = (await git(w.root, ["diff", "--no-renames", "--name-only", "-z", w.base, commit]))
		.split("\0")
		.filter(Boolean);
	for (const name of changed) {
		const candidate = resolve(w.path, name);
		const rel = relative(w.path, candidate);
		if (!rel || relativePathEscapes(rel) || (writeRoots.length > 0 && !writeRootsCover(writeRoots, candidate)))
			throw new Error(`SSH change return: path outside write permit: ${name}; remote branch preserved`);
		if (protectedPaths.some((path) => candidate === path || candidate.startsWith(`${path}${sep}`)))
			throw new Error(`SSH change return: protected path changed: ${name}; remote branch preserved`);
	}
	if (
		(await git(w.path, ["symbolic-ref", "HEAD"])).trim() !== `refs/heads/${w.branch}` ||
		(await git(w.path, ["rev-parse", "HEAD"])).trim() !== w.base ||
		(await git(w.path, ["status", "--porcelain"])).trim()
	)
		throw new Error("SSH change return: local task worktree changed; remote branch preserved");
	await git(w.path, ["merge", "--ff-only", "--no-edit", commit]);
	return imported;
}

/**
 * Import v1 SSH delivery work strictly from verified local encrypted spool artifacts
 * (`runs/<runId>/stage/<deliveryId>/work/*.rec`) with zero post-run SSH Git fetches and
 * zero automatic remote checkout deletion (#41, Part 2).
 */
export async function importStagedFleetChanges(input: ImportStagedFleetChangesInput): Promise<FleetChangeImport> {
	const paths = homeDeliveryPaths(input.stateDir, input.runId);
	const privateKeyPem = readHomeReceiptPrivateKeyPem(input.stateDir, input.runId);
	const wrappedToken = readOwnedRegularFileSync(paths.tokenPath).toString("utf8");
	const token = unwrapHomeToken({
		privateKeyPem,
		runId: input.runId,
		deliveryId: input.deliveryId,
		wrappedText: wrappedToken,
	});
	const keys = deriveDeliveryKeys(token, input.deliveryId);
	const sidecar = readHomeWorkReturnSidecar(input.stateDir, input.runId, input.deliveryId, privateKeyPem);
	if (sidecar === null) {
		throw new Error("SSH work return: frozen stage/return.enc work-return policy is missing");
	}
	const wt = input.worktree;
	if (
		sidecar.taskWorktree.root !== wt.root ||
		sidecar.taskWorktree.runId !== wt.runId ||
		sidecar.taskWorktree.path !== wt.path ||
		sidecar.taskWorktree.branch !== wt.branch ||
		sidecar.taskWorktree.base !== wt.base ||
		sidecar.taskWorktree.ownerToken !== wt.ownerToken
	) {
		throw new Error("SSH work return: local task worktree identity disagrees with frozen stage/return.enc");
	}

	const assembled = assembleStagedWorkArtifacts({
		stateDir: input.stateDir,
		runId: input.runId,
		deliveryId: input.deliveryId,
		keys,
		...(input.expectedManifest !== undefined ? { expectedManifest: input.expectedManifest } : {}),
	});

	const imported = await importStagedWorkBundle({
		stateDir: input.stateDir,
		runId: input.runId,
		deliveryId: input.deliveryId,
		worktree: wt,
		policy: sidecar.policy,
		manifest: assembled.manifest,
		bundleBytes: assembled.bundleBytes,
		filePayloads: assembled.filePayloads,
		writeRoots: input.writeRoots,
		protectedPaths: input.protectedPaths,
		...(input.runGit !== undefined ? { runGit: input.runGit } : {}),
		...(input.io !== undefined ? { io: input.io } : {}),
		...(input.fault !== undefined ? { fault: input.fault } : {}),
	});

	const policyDigest = sha256Hex(canonicalDeliveryJson(sidecar.policy));
	const reconciled = await applyOrReconcileStagedWork({
		stateDir: input.stateDir,
		runId: input.runId,
		deliveryId: input.deliveryId,
		rootDigest: input.rootDigest,
		worktree: wt,
		tip: imported.tip,
		ref: imported.ref,
		manifest: assembled.manifest,
		filePayloads: assembled.filePayloads,
		policyDigest,
		...(input.allowMutate !== undefined ? { allowMutate: input.allowMutate } : {}),
		...(input.holdReason !== undefined ? { holdReason: input.holdReason } : {}),
		writeRoots: input.writeRoots,
		protectedPaths: input.protectedPaths,
		...(input.runGit !== undefined ? { runGit: input.runGit } : {}),
		...(input.io !== undefined ? { io: input.io } : {}),
		...(input.fault !== undefined ? { fault: input.fault } : {}),
	});

	if (readHomeDeliveryRecord(input.stateDir, input.runId) !== null) {
		updateHomeDeliveryRecord(
			input.stateDir,
			input.runId,
			(current) => {
				const next: HomeDeliveryRecord = {
					...current,
					work: {
						...current.work,
						intentRef: "apply-intent.json",
						state: reconciled.phase,
						unaccountedWork: imported.unaccountedWork,
						unreturnedCount: imported.unreturned.length,
					},
				};
				const { snapshot } = syncDeliveryStatusSnapshot(next);
				return { ...next, status: snapshot };
			},
			{
				...(input.io !== undefined ? { io: input.io } : {}),
				...(input.fault !== undefined ? { fault: input.fault } : {}),
			},
		);
	}

	const unreturnedPaths = imported.unreturned.slice(0, LEFT_UNCOMMITTED_LIST_LIMIT).map((entry) => entry.pathId);
	return {
		commit: imported.tip,
		untracked: sha256Hex(canonicalDeliveryJson(imported.unreturned)),
		...(imported.unreturned.length > 0
			? { leftUncommitted: { count: imported.unreturned.length, paths: unreturnedPaths } }
			: {}),
		unaccountedWork: imported.unaccountedWork,
		unreturnedCount: imported.unreturned.length,
		stagedDelivery: true,
		returnedFilesDir: imported.returnedFilesDir,
		applyPhase: reconciled.phase,
		...(reconciled.reason !== undefined ? { applyReason: reconciled.reason } : {}),
	};
}

/** Call only after the existing verification and guarded application succeeded. */
export async function cleanupFleetChangeReturn(input: FleetChangeReturn, imported: FleetChangeImport): Promise<void> {
	await remote(input, { op: "cleanup", commit: imported.commit, untracked: imported.untracked });
}

/**
 * The host side of a run that ended without importing anything: its worktree still at the baseline, with no untracked
 * file. Cleanup removes it only while that holds, so a worktree where the worker left work stays for recovery.
 */
export function pristineTaskWorktreeRemote(hostId: string, base: string): TaskWorktreeRemote {
	return { hostId, commit: base, untracked: sha256Hex("") };
}

/**
 * Release a run's task worktree and branch on its host once nothing there is needed: its kept branch landed or was
 * discarded here, or the run ended without work. Best effort and never in the way of a land: the host keeps anything
 * that changed since the stamp, and an unreachable or no longer registered host keeps it all. Returns why it stayed.
 */
export async function releaseRemoteTaskWorktree(
	worktree: TaskWorktree,
	record: TaskWorktreeRemote,
	hosts: ReadonlyArray<SshHostEndpoint>,
): Promise<string | null> {
	const host = hosts.find((item) => item.id === record.hostId);
	if (host === undefined)
		return `host '${record.hostId}' is no longer registered, so its task worktree ${worktree.path} and branch ${worktree.branch} stay there`;
	try {
		await cleanupFleetChangeReturn({ host, worktree }, { commit: record.commit, untracked: record.untracked });
		return null;
	} catch (error) {
		const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
		return `the task worktree on host '${host.id}' stays: ${reason}`;
	}
}

/** After a kept branch landed or was discarded here, release the host side its claim recorded; why it stayed, or null. */
export async function releaseKeptRemoteTaskWorktree(
	worktree: TaskWorktree | null,
	record: TaskWorktreeRemote | null,
): Promise<string | null> {
	if (worktree === null || record === null) return null;
	return releaseRemoteTaskWorktree(worktree, record, effectiveSettings().fleet.hosts);
}
