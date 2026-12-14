// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import { updateSettings } from "../../core/config.js";
import type { FleetHostSettings } from "../../core/defaults.js";
import { sha256Hex } from "../../core/hash.js";
import { observeMachineFingerprintSync } from "../../core/machine-id.js";
import { readPancodeVersion, resolvePackageRoot } from "../../core/package-root.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { packageManagerLaunch } from "../../core/self-update.js";
import { shellQuote } from "../../core/shell-quote.js";
import { pancodeCacheDir, pancodeConfigPath } from "../../core/xdg.js";
import { createRedactionTally, redactSecretsText } from "../../lib/secrets/redact.js";
import { fleetHost } from "./fleet-hosts.js";
import { fleetConnectionHash } from "./fleet-preflight.js";
import { buildSshArgs } from "./transport.js";

interface FleetHostInstallPlan {
	host: FleetHostSettings;
	connectionHash: string;
	version: string;
	sha256: string;
	bytes: number;
	tarball: string;
	cleanup(): void;
}

const CONTROL_CHARS = /\p{Cc}/u;

/**
 * Mirrors `physicalPath` and `atOrAbove` from src/core/xdg.ts for remote Node
 * snippets so symlink aliases and home-ancestor roots are caught on the host.
 */
const REMOTE_PATH_SAFETY_SNIPPET = [
	"const physicalPath=(target)=>{",
	"let cursor=path.resolve(target);const suffix=[];",
	"while(!fs.existsSync(cursor)){",
	"const parent=path.dirname(cursor);if(parent===cursor)break;",
	'suffix.unshift(cursor.slice(parent.length).replace(/^[/\\\\]+/u,""));cursor=parent;}',
	"try{cursor=fs.realpathSync(cursor);}catch{}",
	"const joined=path.resolve(cursor,...suffix);",
	'return process.platform==="win32"?joined.toLowerCase():joined;};',
	"const atOrAbove=(a,b)=>{",
	"if(a===b)return true;",
	"const rel=path.relative(a,b);",
	'return rel!==""&&rel!==".."&&!rel.startsWith("../")&&!rel.startsWith(".."+path.sep)&&!path.isAbsolute(rel);};',
].join("");

/**
 * Mirrors src/core/xdg.ts (`resolveRole`/`platformDefaults` and
 * `pancodeDirLayoutProblems`) for the `data` role on the remote host so
 * installs follow its own platform and env while rejecting relative roots and
 * roots at or above the remote home directory (#30).
 */
const REMOTE_WORKERS_ROOT_SNIPPET = [
	'const root=(()=>{const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),env=process.env;',
	REMOTE_PATH_SAFETY_SNIPPET,
	'const fail=(msg)=>{process.stderr.write(msg+"\\n");process.exit(3);};',
	'const d=(env.PANCODE_DATA_DIR||"").trim(),h=(env.PANCODE_HOME||"").trim(),home=os.homedir();',
	"let dataDir,pancodeHome=null;",
	'if(d){if(!path.isAbsolute(d))fail("PANCODE_DATA_DIR is relative: "+d);dataDir=d;}',
	'else if(h){if(!path.isAbsolute(h))fail("PANCODE_HOME is relative: "+h);pancodeHome=h;dataDir=path.join(h,"data");}',
	'else if(process.platform==="darwin"){dataDir=path.join(home,"Library","Application Support","pancode","data");}',
	'else if(process.platform==="win32"){const a=env.APPDATA||path.join(home,"AppData","Roaming");dataDir=path.join(a,"pancode","data");}',
	'else{const x=(env.XDG_DATA_HOME||"").trim();dataDir=path.join(x&&path.isAbsolute(x)?x:path.join(home,".local","share"),"pancode");}',
	'if(!path.isAbsolute(dataDir))fail("data root is relative: "+dataDir);',
	"const physHome=physicalPath(home),physData=physicalPath(dataDir);",
	'if(atOrAbove(physData,physHome))fail("data root is the home directory or above it: "+dataDir);',
	'if(pancodeHome!==null&&atOrAbove(physicalPath(pancodeHome),physHome))fail("PANCODE_HOME is the home directory or above it: "+pancodeHome);',
	'return path.join(path.resolve(dataDir),"workers");})();',
].join("");

function sanitizeRemoteDetail(stderr: string): string {
	const cleaned = stderr
		.replace(/\p{Cc}+/gu, " ")
		.trim()
		.slice(0, 300);
	return cleaned.length > 0 ? redactSecretsText(cleaned, createRedactionTally()) : "";
}

function parseRemoteWorkersRoot(stdout: string): string {
	const root = stdout.replace(/\n$/u, "");
	if (!posix.isAbsolute(root) || CONTROL_CHARS.test(root) || posix.basename(root) !== "workers") {
		throw new Error(
			"host returned an invalid PanCode workers root; check its noninteractive shell output and PANCODE_*_DIR settings",
		);
	}
	return root;
}

/**
 * The npm pack launch. On Windows npm is a `.cmd` shim run through cmd.exe,
 * whose allow-list refuses paths with spaces, so npm runs in the destination
 * directory (its default pack destination) and names the package root by a
 * relative spec rather than passing the destination path.
 */
export function fleetPackLaunch(
	root: string,
	directory: string,
	platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; cwd: string } {
	if (platform !== "win32")
		return {
			file: "npm",
			args: ["pack", "--ignore-scripts", "--json", "--pack-destination", directory],
			cwd: root,
		};
	const spec = win32.relative(directory, root) || ".";
	return { ...packageManagerLaunch("npm", ["pack", spec, "--ignore-scripts", "--json"], platform), cwd: directory };
}

/** Pack the package this client actually runs; never substitute a registry release. */
export async function prepareFleetHostInstall(id: string): Promise<FleetHostInstallPlan> {
	const host = fleetHost(id);
	const root = resolvePackageRoot();
	if (!existsSync(join(root, "dist/cli/index.js")))
		throw new Error("client build is missing; build this checkout before installing hosts");
	const directory = mkdtempSync(join(pancodeCacheDir(), "fleet-install-"));
	try {
		const launch = fleetPackLaunch(root, directory);
		const packed = await runCommandVector(launch.file, launch.args, {
			cwd: launch.cwd,
			workspaceRoot: root,
			timeoutMs: 120_000,
			env: { TMPDIR: directory, npm_config_cache: join(directory, "npm-cache") },
		});
		if (packed.exitCode !== 0) throw new Error(`could not pack client: ${packed.stderr.trim()}`);
		const entries = JSON.parse(packed.stdout) as Array<{ filename: string }>;
		const filename = entries[0]?.filename;
		if (!filename || basename(filename) !== filename) throw new Error("npm pack returned no safe package filename");
		const tarball = join(directory, filename);
		const payload = readFileSync(tarball);
		const sha256 = sha256Hex(payload);
		return {
			host,
			connectionHash: fleetConnectionHash(host),
			version: readPancodeVersion(),
			sha256,
			bytes: payload.byteLength,
			tarball,
			cleanup: () => rmSync(directory, { recursive: true, force: true }),
		};
	} catch (error) {
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}

export function describeFleetHostInstall(plan: FleetHostInstallPlan): string {
	return [
		`Install client PanCode ${plan.version} on ${plan.host.id} (${plan.host.host}).`,
		`Transfer ${(plan.bytes / 1024 / 1024).toFixed(1)} MiB; SHA-256 ${plan.sha256}.`,
		`Create workers/${plan.sha256} under the host's PanCode data directory (PANCODE_DATA_DIR, else PANCODE_HOME/data, else the platform data root such as ~/.local/share/pancode) with the package, npm dependencies, private cache and temporary files.`,
		"Use the host's existing Node >=24.7 and npm. Optional SDK dependencies are omitted.",
		"Update this client's host worker entry after verifying the installed version.",
		"Record this client's active install on the host and remove earlier unreferenced installs under workers/ in the host's PanCode data directory that are a week old, not among the newest three, and not used by any client or running worker.",
		"No sudo, system packages, services, shell profile edits or existing launcher replacement.",
	].join("\n");
}

export async function executeFleetHostInstall(plan: FleetHostInstallPlan): Promise<void> {
	if (fleetConnectionHash(fleetHost(plan.host.id)) !== plan.connectionHash)
		throw new Error("host configuration changed since the install preview; preview again");
	const payload = readFileSync(plan.tarball);
	if (sha256Hex(payload) !== plan.sha256) throw new Error("client package changed since the preview");
	const checkAndRootScript =
		'const v=process.versions.node.split(".").map(Number);' +
		"if(v[0]<24||(v[0]===24&&v[1]<7))process.exit(2);" +
		`${REMOTE_WORKERS_ROOT_SNIPPET}process.stdout.write(root+"\\n");`;
	const check = await runCommandVector(
		"ssh",
		buildSshArgs(plan.host, `command -v npm >/dev/null && node -e ${shellQuote(checkAndRootScript)}`),
		{ timeoutMs: 20_000 },
	);
	if (check.exitCode === 3) {
		const detail = sanitizeRemoteDetail(check.stderr);
		throw new Error(
			`unsafe remote PanCode data directory layout on ${plan.host.id}${detail ? `: ${detail}` : ""}; set an absolute PANCODE_DATA_DIR or PANCODE_HOME below the home directory`,
		);
	}
	if (check.exitCode !== 0) {
		const sshTarget = `${plan.host.user !== undefined ? `${plan.host.user}@` : ""}${plan.host.host}${plan.host.port !== undefined ? ` -p ${plan.host.port}` : ""}`;
		throw new Error(
			`host needs Node >=24.7.0 and npm on its noninteractive SSH PATH; install Node 24 at user level on the host (for example with fnm: curl -fsSL https://fnm.vercel.app/install | bash, then fnm install 24; or with nvm: nvm install 24; or from https://nodejs.org/en/download) and make sure node and npm are on the noninteractive SSH PATH (verify with: ssh ${sshTarget} 'node -v && npm -v')`,
		);
	}
	const workersRoot = parseRemoteWorkersRoot(check.stdout);
	const prefix = posix.join(workersRoot, plan.sha256);
	const quotedPrefix = shellQuote(prefix);
	const cli = shellQuote(`${prefix}/node_modules/.bin/pancode`);
	const workerEntry = `${cli} worker`;
	const versionCommand = `${cli} --version`;
	const transfer = await runCommandVector(
		"ssh",
		buildSshArgs(plan.host, `umask 077; p=${quotedPrefix}; mkdir -p "$p" && cat > "$p/client.tgz"`),
		{ input: payload, timeoutMs: 120_000 },
	);
	if (transfer.exitCode !== 0) throw new Error(`package transfer failed: ${transfer.stderr.trim()}`);
	const verifyScript =
		"const fs=require('node:fs'),crypto=require('node:crypto');const hash=crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex');if(hash!==process.argv[2])process.exit(1)";
	const installed = await runCommandVector(
		"ssh",
		buildSshArgs(
			plan.host,
			`set -e; umask 077; p=${quotedPrefix}; node -e ${shellQuote(verifyScript)} "$p/client.tgz" ${shellQuote(plan.sha256)}; ` +
				`mkdir -p "$p/tmp" "$p/cache"; TMPDIR="$p/tmp" npm_config_cache="$p/cache" npm install --prefix "$p" --omit=dev --omit=optional --no-audit --no-fund --no-save "$p/client.tgz"; ` +
				`${versionCommand}; rm -f "$p/client.tgz"; rm -rf "$p/cache" "$p/tmp"`,
		),
		{ timeoutMs: 300_000, maxOutputBytes: 128_000 },
	);
	if (installed.exitCode !== 0)
		throw new Error(`host installation failed; inspect ${prefix}: ${installed.stderr.trim()}`);
	const verified = await runCommandVector("ssh", buildSshArgs(plan.host, versionCommand), { timeoutMs: 20_000 });
	if (
		verified.exitCode !== 0 ||
		!verified.stdout
			.split("\n")
			.some((line) => line.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/u)?.[0] === plan.version)
	) {
		throw new Error("installed worker version does not match this client; host configuration was not changed");
	}
	updateSettings((settings) => {
		const host = settings.fleet.hosts.find((item) => item.id === plan.host.id);
		if (!host || fleetConnectionHash(host) !== plan.connectionHash)
			throw new Error("host configuration changed during installation; register the installed worker entry explicitly");
		host.pancodeEntry = workerEntry;
		host.pancodeVersionCommand = versionCommand;
	});
	await pruneFleetHostInstalls(plan, workersRoot);
}

/** Stable host-side key for this client's settings home so multiple clients sharing a host keep their own installs (#30). */
function fleetClientInstallId(): string {
	const machine = observeMachineFingerprintSync() ?? hostname();
	return sha256Hex(`pancode-fleet-client\0${machine}\0${pancodeConfigPath()}`).slice(0, 32);
}

/**
 * Each rebuild of a source checkout installs a new directory, so setup after
 * every rebuild would grow the host's disk without bound. Record which install
 * each client uses under `.clients/<clientId>`, spare every client-pinned
 * install and every install a running worker uses (via `.running/<pid>` leases
 * and live process inspection), and keep the newest three and anything changed
 * within a week (#30).
 */
const PRUNE_SCRIPT = [
	'const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),cp=require("node:child_process");',
	'const currentSha=process.argv[1]||"",clientId=process.argv[2]||"",rawRoot=process.argv[3]||"";',
	"const HEX64=/^[0-9a-f]{64}$/,CLIENT_ID=/^[0-9a-f]{16,64}$/,KEEP_NEWEST=3,MAX_AGE_MS=7*24*60*60*1000;",
	REMOTE_PATH_SAFETY_SNIPPET,
	"if(!rawRoot||!path.isAbsolute(rawRoot))process.exit(0);",
	"const root=path.resolve(rawRoot);",
	'if(path.basename(root)!=="workers")process.exit(0);',
	"const physHome=physicalPath(os.homedir());",
	"if(atOrAbove(physicalPath(path.dirname(root)),physHome)||atOrAbove(physicalPath(root),physHome))process.exit(0);",
	"if(!fs.existsSync(root))process.exit(0);",
	'const clientsDir=path.join(root,".clients");',
	'try{fs.mkdirSync(clientsDir,{recursive:true,mode:0o700});if(CLIENT_ID.test(clientId)&&HEX64.test(currentSha)){const tmp=path.join(clientsDir,clientId+"."+process.pid+".tmp");fs.writeFileSync(tmp,currentSha+"\\n",{mode:0o600});fs.renameSync(tmp,path.join(clientsDir,clientId));}}catch{}',
	"const pinned=new Set();if(HEX64.test(currentSha))pinned.add(currentSha);",
	'try{for(const name of fs.readdirSync(clientsDir)){if(!CLIENT_ID.test(name))continue;try{const sha=fs.readFileSync(path.join(clientsDir,name),"utf8").trim();if(HEX64.test(sha))pinned.add(sha);}catch{}}}catch{}',
	"const running=new Set();",
	'const pidAlive=(pid)=>{try{process.kill(pid,0);return true;}catch(e){return Boolean(e&&e.code==="EPERM");}};',
	'const runningDir=path.join(root,".running");',
	'try{for(const name of fs.readdirSync(runningDir)){if(!/^\\d+$/.test(name))continue;const pid=Number(name),file=path.join(runningDir,name);if(!pidAlive(pid)){try{fs.rmSync(file,{force:true});}catch{}continue;}try{const sha=fs.readFileSync(file,"utf8").trim();if(HEX64.test(sha))running.add(sha);}catch{}}}catch{}',
	'const marker=path.sep+"workers"+path.sep;',
	"const scan=(text)=>{let i=text.indexOf(marker);while(i!==-1){const c=text.slice(i+marker.length,i+marker.length+64);if(HEX64.test(c))running.add(c);i=text.indexOf(marker,i+marker.length);}};",
	"let observed=false;",
	'if(fs.existsSync("/proc")){try{for(const e of fs.readdirSync("/proc")){if(!/^\\d+$/.test(e)||Number(e)===process.pid)continue;for(const s of ["cmdline","environ"]){try{scan(fs.readFileSync("/proc/"+e+"/"+s,"utf8"));}catch{}}for(const s of ["cwd","exe"]){try{scan(fs.readlinkSync("/proc/"+e+"/"+s));}catch{}}}observed=true;}catch{}}',
	'if(!observed){try{const out=cp.execFileSync("ps",["-eo","pid=,args="],{encoding:"utf8",timeout:5000});for(const line of out.split("\\n")){const m=/^\\s*(\\d+)\\s+(.*)$/.exec(line);if(m&&Number(m[1])!==process.pid)scan(m[2]);}observed=true;}catch{}}',
	"if(!observed)process.exit(0);",
	"const entries=[];for(const name of fs.readdirSync(root)){if(!HEX64.test(name))continue;try{const st=fs.statSync(path.join(root,name));if(st.isDirectory())entries.push({name,mtimeMs:st.mtimeMs});}catch{}}",
	"entries.sort((a,b)=>b.mtimeMs-a.mtimeMs);",
	"const cutoff=Date.now()-MAX_AGE_MS;",
	'for(let i=KEEP_NEWEST;i<entries.length;i+=1){const entry=entries[i];if(pinned.has(entry.name)||running.has(entry.name)||entry.mtimeMs>=cutoff)continue;try{fs.rmSync(path.join(root,entry.name),{recursive:true,force:true});console.log("pruned="+entry.name);}catch{}}',
].join("\n");

async function pruneFleetHostInstalls(plan: FleetHostInstallPlan, workersRoot: string): Promise<void> {
	try {
		await runCommandVector(
			"ssh",
			buildSshArgs(
				plan.host,
				`umask 077; node -e ${shellQuote(PRUNE_SCRIPT)} ${shellQuote(plan.sha256)} ${shellQuote(fleetClientInstallId())} ${shellQuote(workersRoot)}`,
			),
			{ timeoutMs: 60_000, maxOutputBytes: 64_000 },
		);
	} catch {
		// Pruning only reclaims disk; the verified install and its entry already stand.
	}
}
