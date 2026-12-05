// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FleetHostSettings } from "../../core/defaults.js";
import { gitVia } from "../../core/internal-git-run.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { shellQuote } from "../../core/shell-quote.js";
import { pancodeCacheDir } from "../../core/xdg.js";
import { buildSshArgs } from "./transport.js";

interface FleetHostCheckoutPlan {
	host: FleetHostSettings;
	/** The local Git top level; the host's clone goes to this same absolute path. */
	root: string;
	branch: string;
	head: string;
	/** The local `origin` URL the clone keeps; null leaves the clone without a remote. */
	origin: string | null;
	bundle: string;
	bytes: number;
	cleanup(): void;
}

/**
 * Bundle the checkout's current branch for a host that has no checkout at this path. The host clones it over the
 * SSH channel setup already proved, so it needs no access to the project's remote. A refusal says why no plan exists.
 */
export async function prepareFleetHostCheckout(
	host: FleetHostSettings,
	projectRoot: string,
): Promise<FleetHostCheckoutPlan | { refusal: string }> {
	const git = (args: ReadonlyArray<string>, timeoutMs = 10_000) =>
		gitVia(runCommandVector, ["-C", projectRoot, ...args], { timeoutMs });
	const top = await git(["rev-parse", "--show-toplevel"]);
	if (top.exitCode !== 0)
		return {
			refusal: `${projectRoot} is not a Git checkout, so setup cannot create it on the host; give the host shared storage at the same path`,
		};
	const root = top.stdout.trim();
	const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
	if (branch.exitCode !== 0)
		return { refusal: `${root} is on a detached HEAD; check out a branch so setup can create the host's checkout` };
	const head = await git(["rev-parse", "HEAD"]);
	if (head.exitCode !== 0) return { refusal: `${root} has no commit yet; commit once so the host can clone it` };
	const origin = await git(["config", "--get", "remote.origin.url"]);
	const originUrl =
		origin.exitCode === 0 && origin.stdout.trim() !== "" ? withoutCredentials(origin.stdout.trim()) : null;
	const directory = mkdtempSync(join(pancodeCacheDir(), "fleet-checkout-"));
	try {
		const bundle = join(directory, "project.bundle");
		const name = branch.stdout.trim();
		const created = await git(["bundle", "create", bundle, `refs/heads/${name}`], 300_000);
		if (created.exitCode !== 0) throw new Error(`could not bundle ${root}: ${created.stderr.trim()}`);
		return {
			host,
			root,
			branch: name,
			head: head.stdout.trim(),
			origin: originUrl,
			bundle,
			bytes: statSync(bundle).size,
			cleanup: () => rmSync(directory, { recursive: true, force: true }),
		};
	} catch (error) {
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}

/**
 * The origin URL with no secret in it, so setup never copies a credential to a host or prints one. An HTTP(S) URL loses
 * its whole userinfo, since a token may sit in the user field; any other URL keeps its user (an SSH login such as
 * `git@`) and loses a password. The scp-like `git@host:path` form is not a URL and carries no password.
 */
function withoutCredentials(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return url;
	}
	const web = parsed.protocol === "http:" || parsed.protocol === "https:";
	if (parsed.password === "" && (!web || parsed.username === "")) return url;
	parsed.password = "";
	if (web) parsed.username = "";
	return parsed.toString();
}

export function describeFleetHostCheckout(plan: FleetHostCheckoutPlan): string {
	return [
		`Create the project checkout at ${plan.root} on ${plan.host.id}: branch ${plan.branch} at commit ${plan.head.slice(0, 8)}.`,
		`Transfer a Git bundle of ${plan.branch} (${plan.bytes < 1024 * 1024 ? `${Math.max(1, Math.ceil(plan.bytes / 1024))} KiB` : `${(plan.bytes / 1024 / 1024).toFixed(1)} MiB`}) over SSH; the host needs no access to the project's remote.`,
		plan.origin !== null
			? `Set the clone's origin to ${plan.origin}.`
			: "Leave the clone without a remote, as this checkout has no origin.",
		"Uncommitted local changes are not sent. Setup stops if the path exists on the host; it never overwrites or deletes.",
	].join("\n");
}

/** Clone the bundle at the same path on the host, refusing any existing path, and confirm the clone's commit. */
export async function executeFleetHostCheckout(plan: FleetHostCheckoutPlan): Promise<void> {
	const dest = shellQuote(plan.root);
	const remote =
		plan.origin !== null
			? `git -C "$d" remote set-url origin ${shellQuote(plan.origin)}`
			: `git -C "$d" remote remove origin`;
	// The bundle waits beside the destination, never in the host's /tmp, and goes when the shell exits either way.
	const script = [
		"set -e",
		`d=${dest}`,
		`if [ -e "$d" ] || [ -L "$d" ]; then echo "exists=$d"; exit 3; fi`,
		`p=$(dirname "$d")`,
		`mkdir -p "$p"`,
		`b=$(mktemp "$p/.pancode-checkout-XXXXXX")`,
		`trap 'rm -f "$b"' EXIT`,
		`cat > "$b"`,
		`git -c core.hooksPath=/dev/null clone --quiet --branch ${shellQuote(plan.branch)} "$b" "$d"`,
		remote,
		`echo "head=$(git -C "$d" rev-parse HEAD)"`,
	].join("; ");
	const result = await runCommandVector("ssh", buildSshArgs(plan.host, script), {
		input: readFileSync(plan.bundle),
		timeoutMs: 300_000,
		maxOutputBytes: 64_000,
	});
	if (result.stdout.includes("exists="))
		throw new Error(`${plan.root} already exists on ${plan.host.id}; setup leaves it untouched`);
	if (result.exitCode !== 0)
		throw new Error(`could not create the checkout on ${plan.host.id}: ${result.stderr.trim().split("\n").at(-1) ?? ""}`);
	const head = result.stdout
		.split("\n")
		.find((line) => line.startsWith("head="))
		?.slice("head=".length)
		.trim();
	if (head !== plan.head)
		throw new Error(`the checkout on ${plan.host.id} is at ${head ?? "no commit"}, not ${plan.head.slice(0, 8)}`);
}
