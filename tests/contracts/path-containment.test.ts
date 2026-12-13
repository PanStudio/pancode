// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { canonicalizeExistingPath, canonicalizePath } from "../../src/core/path-canonical.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { classify } from "../../src/domains/safety/action-classifier.js";
import { compilePathPolicy, evaluatePathPolicy } from "../../src/domains/safety/path-policy.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { builtin } from "../../src/tools/builtin-tool-catalog.js";
import { publishFileAtomically, withFileMutationQueue } from "../../src/tools/file-mutation-queue.js";
import { resolveReadPath, resolveToCwd } from "../../src/tools/path-utils.js";
import { readTool } from "../../src/tools/read.js";
import { createRegistry } from "../../src/tools/registry.js";
import { pathToolLanding } from "../../src/tools/tool-landing.js";
import { writeTool } from "../../src/tools/write.js";

/**
 * Path admission must follow a symlink at any component, dangling or not, to
 * where a read or write through it lands. The workspace root sits one level
 * inside its own temp directory, so `../../x` from `data/` escapes to that
 * directory, the way tool-bench's `err-symlink-escape` scenario does.
 */
describe("symlink escape admission", () => {
	let originalCwd: string;
	let base: string;
	let root: string;

	beforeEach(() => {
		originalCwd = process.cwd();
		base = realpathSync(mkdtempSync(join(tmpdir(), "pancode-symlink-escape-")));
		root = join(base, "root");
		mkdirSync(join(root, "data"), { recursive: true });
		process.chdir(root);
	});

	afterEach(() => {
		process.chdir(originalCwd);
		rmSync(base, { recursive: true, force: true });
	});

	function writeClass(path: string): { actionClass: string; reasons: readonly string[] } {
		return classify({ tool: ToolNames.Write, args: { path, content: "x" } });
	}

	function assertOutsideCwd(path: string, landing: string): void {
		const classification = writeClass(path);
		strictEqual(classification.actionClass, "system_modify", path);
		deepStrictEqual(classification.reasons, [`write-path-outside-cwd: ${landing}`], path);
	}

	it("asks before a typed write or edit replaces an existing outside file at yolo", () => {
		const outside = join(base, "existing.txt");
		writeFileSync(outside, "keep\n");
		symlinkSync(outside, join(root, "data", "outside.txt"));
		const policy = createSafetyPolicyEngine({ cwd: root });
		for (const [tool, path] of [
			[ToolNames.Write, outside],
			[ToolNames.Edit, "data/outside.txt"],
		] as const) {
			const call = { tool, args: { path } };
			strictEqual(policy.evaluate(call, "yolo").kind, "ask", tool);
			strictEqual(policy.evaluate(call, "yolo").reasonCode, "outside-file-replacement", tool);
			strictEqual(policy.evaluate(call, "confirmed").kind, "allow", tool);
		}
		strictEqual(policy.evaluate({ tool: ToolNames.Write, args: { path: join(base, "new.txt") } }, "yolo").kind, "allow");
	});

	it("classifies a write through a dangling escaping link as out of the workspace", () => {
		symlinkSync("../../escape.txt", join(root, "data", "out.txt"));
		strictEqual(canonicalizePath(join(root, "data", "out.txt")), join(base, "escape.txt"));
		assertOutsideCwd("data/out.txt", join(base, "escape.txt"));
	});

	it("refuses the dangling escaping write end to end and leaves nothing outside the root", async () => {
		symlinkSync("../../escape.txt", join(root, "data", "out.txt"));
		const decision = createSafetyPolicyEngine({ cwd: root }).evaluate({
			tool: ToolNames.Write,
			args: { path: "data/out.txt", content: "x" },
		});
		strictEqual(decision.actionClass, "system_modify");
		strictEqual(decision.kind, "ask");
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
		registry.register(builtin(writeTool, { path: "src/tools/write.ts", scope: "core" }));
		registry.onPermissionRequired((_call, _decision, meta) => {
			registry.cancelParkedCall(meta.requestId, "contract: denied");
		});
		const verdict = await registry.invoke({ tool: ToolNames.Write, args: { path: "data/out.txt", content: "x" } });
		strictEqual(verdict.kind, "blocked");
		strictEqual(existsSync(join(base, "escape.txt")), false);
	});

	it("classifies a write through an escaping link whose target exists as out of the workspace", () => {
		writeFileSync(join(base, "escape.txt"), "outside\n");
		symlinkSync("../../escape.txt", join(root, "data", "out.txt"));
		assertOutsideCwd("data/out.txt", join(base, "escape.txt"));
	});

	it("blocks a read through an escaping link into a zero-access path", () => {
		writeFileSync(join(base, "secret.txt"), "secret\n");
		symlinkSync("../../secret.txt", join(root, "data", "notes.txt"));
		const policy = compilePathPolicy({ zeroAccessPaths: [join(base, "secret.txt")] }, root);
		const decision = evaluatePathPolicy(policy, "read", "data/notes.txt");
		strictEqual(decision.kind, "block");
		strictEqual(decision.kind === "block" ? decision.reasonCode : null, "path-policy:zeroAccessPaths");
		strictEqual(classify({ tool: ToolNames.Read, args: { path: "data/notes.txt" } }).actionClass, "read");
	});

	it("blocks a write through a dangling escaping link into a zero-access path", () => {
		symlinkSync("../../credentials.yaml", join(root, "data", "creds.yaml"));
		const policy = compilePathPolicy({ zeroAccessPaths: [join(base, "credentials.yaml")] }, root);
		const decision = evaluatePathPolicy(policy, "write", "data/creds.yaml");
		strictEqual(decision.kind, "block");
		strictEqual(decision.kind === "block" ? decision.reasonCode : null, "path-policy:zeroAccessPaths");
	});

	it("classifies a write below an escaping link in a parent directory component as out of the workspace", () => {
		symlinkSync("../../elsewhere", join(root, "data", "linkdir"));
		// Dangling directory link: the target directory does not exist yet.
		assertOutsideCwd("data/linkdir/out.txt", join(base, "elsewhere", "out.txt"));
		mkdirSync(join(base, "elsewhere"));
		assertOutsideCwd("data/linkdir/out.txt", join(base, "elsewhere", "out.txt"));
	});

	it("classifies a write through a chain of two links whose second escapes as out of the workspace", () => {
		symlinkSync("second.txt", join(root, "data", "first.txt"));
		symlinkSync("../../escape.txt", join(root, "data", "second.txt"));
		strictEqual(canonicalizePath(join(root, "data", "first.txt")), join(base, "escape.txt"));
		assertOutsideCwd("data/first.txt", join(base, "escape.txt"));
	});

	it("fails closed on a link loop at the target or in a parent component", () => {
		symlinkSync("loop-b", join(root, "data", "loop-a"));
		symlinkSync("loop-a", join(root, "data", "loop-b"));
		symlinkSync("self", join(root, "data", "self"));
		for (const target of ["data/loop-a", "data/self", "data/loop-a/out.txt"]) {
			strictEqual(canonicalizePath(join(root, target)), null, target);
			const classification = writeClass(target);
			strictEqual(classification.actionClass, "system_modify", target);
			match(classification.reasons[0] ?? "", /^write-path-outside-cwd: /u, target);
		}
		// Callers that key rather than contain get the lexical path back.
		strictEqual(canonicalizeExistingPath(join(root, "data", "self")), join(root, "data", "self"));
		const shellCwd = createSafetyPolicyEngine({ cwd: root }).evaluate({
			tool: ToolNames.Bash,
			args: { command: "ls", cwd: "data/loop-a" },
		});
		strictEqual(shellCwd.kind, "block");
		strictEqual(shellCwd.reasonCode, "bash-cwd-escape");
	});

	it("fails closed past 40 link hops and resolves a chain of exactly 40", () => {
		const chain = (prefix: string, length: number): void => {
			for (let index = 0; index < length; index += 1) {
				const next = index === length - 1 ? "../end.txt" : `${prefix}${index + 1}`;
				symlinkSync(next, join(root, "data", `${prefix}${index}`));
			}
		};
		chain("forty-", 40);
		chain("forty-one-", 41);
		strictEqual(canonicalizePath(join(root, "data", "forty-0")), join(root, "end.txt"));
		strictEqual(canonicalizePath(join(root, "data", "forty-one-0")), null);
		strictEqual(writeClass("data/forty-0").actionClass, "write");
		strictEqual(writeClass("data/forty-one-0").actionClass, "system_modify");
	});

	it("keeps links that stay inside the workspace admitted as plain writes", () => {
		writeFileSync(join(root, "data", "real.txt"), "inside\n");
		symlinkSync("real.txt", join(root, "data", "link.txt"));
		symlinkSync("missing.txt", join(root, "data", "dangling.txt"));
		symlinkSync("../data", join(root, "data", "up"));
		for (const target of ["data/link.txt", "data/dangling.txt", "data/up/new/file.txt"]) {
			const classification = writeClass(target);
			strictEqual(classification.actionClass, "write", target);
			deepStrictEqual(classification.reasons, [], target);
		}
		strictEqual(canonicalizePath(join(root, "data", "dangling.txt")), join(root, "data", "missing.txt"));
		strictEqual(canonicalizePath(join(root, "data", "up", "new", "file.txt")), join(root, "data", "new", "file.txt"));
		const policy = compilePathPolicy({}, root);
		strictEqual(evaluatePathPolicy(policy, "read", "data/link.txt").kind, "allow");
		// Zero-access glob entries with unnormalized `./`, `//`, or `..` segments must still block (273).
		const dotted = compilePathPolicy(
			{ zeroAccessPaths: ["data/*/./secret*", "data/*//dup*", "data/*/x/../hidden*"] },
			root,
		);
		for (const target of ["data/sub/secret.txt", "data/sub/dup.key", "data/sub/hidden.env"]) {
			strictEqual(evaluatePathPolicy(dotted, "read", target, root).kind, "block", target);
		}
	});

	// F3: write roots were checked lexically while the typed write followed the
	// link, so `allowed/link/x` passed admission and landed in `other/x`.
	it("F3: write roots judge where the write lands, at admission and again at the mutation seam", async () => {
		mkdirSync(join(root, "allowed", "real"), { recursive: true });
		mkdirSync(join(root, "allowed", "swap"));
		mkdirSync(join(root, "other"));
		symlinkSync("../other", join(root, "allowed", "link"));
		const safety = createWorkerSafety({ cwd: root, writeRoots: ["allowed"] });
		const registry = createRegistry({ safety, autonomy: () => "default" });
		registry.register(builtin(writeTool, { path: "src/tools/write.ts", scope: "core" }));
		const escaped = await registry.invoke({
			tool: ToolNames.Write,
			args: { path: "allowed/link/probe.txt", content: "x" },
		});
		strictEqual(escaped.kind, "blocked");
		strictEqual(escaped.decision.policy?.reasonCode, "write-root");
		const inside = await registry.invoke({
			tool: ToolNames.Write,
			args: { path: "allowed/real/probe.txt", content: "x" },
		});
		strictEqual(inside.kind, "ok");
		strictEqual(existsSync(join(root, "allowed", "real", "probe.txt")), true);
		// Admitted while `swap` is a real directory, then swapped for a link before the mutation.
		strictEqual(
			safety.evaluate({ tool: ToolNames.Write, args: { path: "allowed/swap/probe.txt", content: "x" } }).kind,
			"allow",
		);
		rmSync(join(root, "allowed", "swap"), { recursive: true });
		symlinkSync("../other", join(root, "allowed", "swap"));
		const swapped = await writeTool.run(
			{ path: "allowed/swap/probe.txt", content: "x" },
			{ writeTargetViolation: (target) => safety.policy?.writeTargetViolation?.(target) ?? null },
		);
		strictEqual(swapped.kind, "error");
		if (swapped.kind === "error") match(swapped.message, /outside the permitted write roots/u);
		strictEqual(existsSync(join(root, "other", "probe.txt")), false);
	});

	// The entry check held the path to the hook-judged landing, but the publish
	// walked it again after the queue wait and followed a link swapped in meanwhile.
	it("refuses a publish whose target a link moved off the hook-judged landing after the entry check", async () => {
		mkdirSync(join(root, "judged"));
		mkdirSync(join(root, "other"));
		const path = join(root, "judged", "probe.txt");
		const hookLanding = pathToolLanding(ToolNames.Write, { path });
		ok(hookLanding !== null);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const held = withFileMutationQueue(path, () => gate);
		const pending = writeTool.run({ path, content: "x" }, { hookLanding });
		rmSync(join(root, "judged"), { recursive: true });
		symlinkSync("other", join(root, "judged"));
		release();
		await held;
		const result = await pending;
		strictEqual(result.kind, "error");
		if (result.kind === "error") match(result.message, /where its extension hooks judged it; refused/u);
		strictEqual(existsSync(join(root, "other", "probe.txt")), false);
	});

	it("publishes into the checked directory when a link takes its place before the rename", async () => {
		const data = join(root, "data");
		mkdirSync(join(base, "other"));
		const publish = publishFileAtomically(join(data, "notes.txt"), "notes\n", {
			beforeRename: () => {
				renameSync(data, join(root, "moved"));
				symlinkSync(join(base, "other"), data, "dir");
			},
		});
		if (process.platform === "linux") {
			await publish;
			strictEqual(readFileSync(join(root, "moved", "notes.txt"), "utf8"), "notes\n");
		} else {
			// The directory cannot be pinned here, so the publish is refused.
			await rejects(publish, /its directory changed after it was checked/u);
			strictEqual(existsSync(join(root, "moved", "notes.txt")), false);
		}
		deepStrictEqual(readdirSync(join(base, "other")), []);
	});

	it("keeps plain missing files and missing directories on the deepest real parent", () => {
		const alias = join(base, "alias");
		symlinkSync(root, alias);
		strictEqual(canonicalizePath(join(alias, "missing.txt")), join(root, "missing.txt"));
		strictEqual(canonicalizePath(join(alias, "a", "b", "c.txt")), join(root, "a", "b", "c.txt"));
		strictEqual(canonicalizePath(join(root, "data")), join(root, "data"));
		writeFileSync(join(root, "file.txt"), "");
		strictEqual(canonicalizePath(join(root, "file.txt", "under")), join(root, "file.txt", "under"));
		ok(writeClass("data/new/deeper/file.txt").actionClass === "write");
	});
});

/**
 * The out-of-root write at default is the known call the policy engine
 * parks for operator confirmation. A park settles only through a listener's
 * answer, so a registry with no listener must refuse it rather than hang.
 */
describe("park without a permission listener", () => {
	let originalCwd: string;
	let base: string;
	let root: string;

	beforeEach(() => {
		originalCwd = process.cwd();
		base = realpathSync(mkdtempSync(join(tmpdir(), "pancode-headless-park-")));
		root = join(base, "root");
		mkdirSync(join(root, "data"), { recursive: true });
		symlinkSync("../../escape.txt", join(root, "data", "out.txt"));
		process.chdir(root);
	});

	afterEach(() => {
		process.chdir(originalCwd);
		rmSync(base, { recursive: true, force: true });
	});

	function defaultRegistry() {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
		registry.register(builtin(writeTool, { path: "src/tools/write.ts", scope: "core" }));
		return registry;
	}

	async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | "pending"> {
		let timer: NodeJS.Timeout | undefined;
		const pending = new Promise<"pending">((resolve) => {
			timer = setTimeout(() => resolve("pending"), ms);
		});
		try {
			return await Promise.race([promise, pending]);
		} finally {
			clearTimeout(timer);
		}
	}

	it("refuses the call fail closed and says why", async () => {
		const registry = defaultRegistry();
		const verdict = await settledWithin(
			registry.invoke({ tool: ToolNames.Write, args: { path: "data/out.txt", content: "x" } }),
			2000,
		);
		ok(verdict !== "pending", "the call settles instead of waiting on a park nobody can answer");
		strictEqual(verdict.kind, "blocked");
		if (verdict.kind !== "blocked") return;
		match(verdict.reason, /no permission listener is registered/u);
		strictEqual(verdict.deniedPark, true);
		strictEqual(verdict.decision.classification.actionClass, "system_modify");
		strictEqual(registry.hasParkedCalls(), false);
		strictEqual(existsSync(join(base, "escape.txt")), false);
	});

	it("parks as before when a listener is registered, and runs the call once approved", async () => {
		const registry = defaultRegistry();
		const asked: Array<{ actionClass: string; requestId: string }> = [];
		registry.onPermissionRequired((_call, decision, meta) => {
			asked.push({ actionClass: decision.classification.actionClass, requestId: meta.requestId });
		});
		const verdict = registry.invoke({ tool: ToolNames.Write, args: { path: "data/out.txt", content: "x" } });
		strictEqual(await settledWithin(verdict, 50), "pending");
		strictEqual(registry.parkedCount(), 1);
		strictEqual(asked.length, 1);
		strictEqual(asked[0]?.actionClass, "system_modify");
		await registry.resumeParkedCalls({
			actionClass: "system_modify",
			requestId: asked[0]?.requestId as string,
			requestedBy: "contract-operator",
		});
		strictEqual((await verdict).kind, "ok");
		strictEqual(existsSync(join(base, "escape.txt")), true);
	});
});

/**
 * The kernel resolves `data/linkdir/../x` one component at a time: it reads
 * `linkdir` and steps up from the link's target. path.resolve collapses the
 * same string to `data/x` before any link is read. Admission, the tools, and
 * the shell must all land where the kernel does. The workspace root sits one
 * level inside its own temp directory, and `data/linkdir` points at
 * `<base>/elsewhere/deep`, so `data/linkdir/../x` lands in `<base>/elsewhere`.
 */
describe("physical `..` through a symlink", () => {
	let originalCwd: string;
	let base: string;
	let root: string;

	beforeEach(() => {
		originalCwd = process.cwd();
		base = realpathSync(mkdtempSync(join(tmpdir(), "pancode-physical-dotdot-")));
		root = join(base, "root");
		mkdirSync(join(root, "data", "sub", "deeper"), { recursive: true });
		mkdirSync(join(base, "elsewhere", "deep"), { recursive: true });
		symlinkSync("../../elsewhere/deep", join(root, "data", "linkdir"));
		// Stays inside: its physical parent is data/sub, two levels below root.
		symlinkSync("sub/deeper", join(root, "data", "deeplink"));
		process.chdir(root);
	});

	afterEach(() => {
		process.chdir(originalCwd);
		rmSync(base, { recursive: true, force: true });
	});

	function shell(command: string): void {
		execFileSync("bash", ["-c", command], { cwd: root, stdio: "ignore" });
	}

	function bashClass(command: string): { actionClass: string; reasons: readonly string[] } {
		return classify({ tool: ToolNames.Bash, args: { command } });
	}

	function writeClass(path: string): { actionClass: string; reasons: readonly string[] } {
		return classify({ tool: ToolNames.Write, args: { path, content: "x" } });
	}

	/** A write tool call at default whose park, if any, the operator approves. */
	async function approvedWrite(path: string, content: string) {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
		registry.register(builtin(writeTool, { path: "src/tools/write.ts", scope: "core" }));
		registry.onPermissionRequired((_call, decision, meta) => {
			setImmediate(() => {
				void registry.resumeParkedCalls({
					actionClass: decision.classification.actionClass,
					requestId: meta.requestId,
					requestedBy: "contract-operator",
				});
			});
		});
		return registry.invoke({ tool: ToolNames.Write, args: { path, content } });
	}

	it("classifies a bash redirect through link/.. by where the shell writes it", () => {
		const command = "echo x > data/linkdir/../inside.txt";
		deepStrictEqual(bashClass(command), {
			actionClass: "system_modify",
			reasons: [`write-path-outside-cwd: ${join(base, "elsewhere", "inside.txt")}`],
		});
		shell(command);
		ok(existsSync(join(base, "elsewhere", "inside.txt")));
		strictEqual(existsSync(join(root, "data", "inside.txt")), false);
	});

	it("classifies a redirect through a directory the same command creates first", () => {
		const command = "mkdir -p data/missing && echo x > data/missing/../linkdir/../made.txt";
		deepStrictEqual(bashClass(command), {
			actionClass: "system_modify",
			reasons: [`write-path-outside-cwd: ${join(base, "elsewhere", "made.txt")}`],
		});
		shell(command);
		ok(existsSync(join(base, "elsewhere", "made.txt")));
	});

	it("escalates a cd through link/.. under the logical and the physical shell reading", () => {
		// Plain `cd` is logical and lands in data; `cd -P` is physical and lands
		// outside. Admission cannot tell which the shell uses, so it takes both.
		for (const command of ["cd data/linkdir/.. && echo x > cd.txt", "cd -P data/linkdir/.. && echo x > cd.txt"]) {
			deepStrictEqual(
				bashClass(command),
				{ actionClass: "system_modify", reasons: [`bash-cd-outside-workspace: ${join(base, "elsewhere")}`] },
				command,
			);
		}
		shell("cd -P data/linkdir/.. && echo x > cd.txt");
		ok(existsSync(join(base, "elsewhere", "cd.txt")));
		strictEqual(bashClass("cd data/sub/deeper/.. && echo x > cd.txt").actionClass, "execute");
	});

	it("classifies a write tool call through link/.. as outside and publishes it at the physical target", async () => {
		deepStrictEqual(writeClass("data/linkdir/../x.txt"), {
			actionClass: "system_modify",
			reasons: [`write-path-outside-cwd: ${join(base, "elsewhere", "x.txt")}`],
		});
		strictEqual(resolveToCwd("data/linkdir/../x.txt"), join(base, "elsewhere", "x.txt"));
		const verdict = await approvedWrite("data/linkdir/../x.txt", "approved\n");
		strictEqual(verdict.kind, "ok");
		strictEqual(readFileSync(join(base, "elsewhere", "x.txt"), "utf8"), "approved\n");
		strictEqual(existsSync(join(root, "data", "x.txt")), false);
	});

	it("admits a write whose lexical target is outside but whose physical target is inside, and lands it inside", async () => {
		// Lexically <base>/y.txt; physically data/sub/deeper → sub → data → root.
		const path = "data/deeplink/../../../y.txt";
		deepStrictEqual(writeClass(path), { actionClass: "write", reasons: [] });
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
		registry.register(builtin(writeTool, { path: "src/tools/write.ts", scope: "core" }));
		const verdict = await registry.invoke({ tool: ToolNames.Write, args: { path, content: "inside\n" } });
		strictEqual(verdict.kind, "ok");
		strictEqual(readFileSync(join(root, "y.txt"), "utf8"), "inside\n");
		strictEqual(existsSync(join(base, "y.txt")), false);
	});

	it("reads through link/.. from the physical target and matches path policy there", async () => {
		writeFileSync(join(base, "elsewhere", "notes.txt"), "outside notes\n");
		writeFileSync(join(root, "data", "notes.txt"), "inside notes\n");
		const path = "data/linkdir/../notes.txt";
		strictEqual(resolveReadPath(path), join(base, "elsewhere", "notes.txt"));
		const secret = compilePathPolicy({ zeroAccessPaths: [join(base, "elsewhere", "notes.txt")] }, root);
		strictEqual(evaluatePathPolicy(secret, "read", path).kind, "block");
		const lexical = compilePathPolicy({ zeroAccessPaths: [join(root, "data", "notes.txt")] }, root);
		strictEqual(evaluatePathPolicy(lexical, "read", path).kind, "allow");
		// Outside the workspace, so the read runs unattended only at yolo.
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "yolo" });
		registry.register(builtin(readTool, { path: "src/tools/read.ts", scope: "core" }));
		const verdict = await registry.invoke({ tool: ToolNames.Read, args: { path } });
		strictEqual(verdict.kind, "ok");
		ok(verdict.kind === "ok" && verdict.result.kind === "ok" && verdict.result.output.includes("outside notes"));
		strictEqual(execFileSync("bash", ["-c", `cat ${path}`], { cwd: root, encoding: "utf8" }), "outside notes\n");
	});

	it("publishes and queues through a crafted link target by the physical walk admission uses", async () => {
		// data/sub2 → <base>/elsewhere/deep, so `sub2/../../x` climbs to <base>.
		// path.resolve(data, target) reads <root>/x.txt instead.
		symlinkSync("../../elsewhere/deep", join(root, "data", "sub2"));
		symlinkSync("sub2/../../crafted.txt", join(root, "data", "crafted.txt"));
		// The reverse: lexically <base>/back.txt, physically <root>/back.txt.
		symlinkSync("deeplink/../../../back.txt", join(root, "data", "back.txt"));
		deepStrictEqual(writeClass("data/crafted.txt"), {
			actionClass: "system_modify",
			reasons: [`write-path-outside-cwd: ${join(base, "crafted.txt")}`],
		});
		deepStrictEqual(writeClass("data/back.txt"), { actionClass: "write", reasons: [] });

		await publishFileAtomically(join(root, "data", "crafted.txt"), "crafted\n");
		strictEqual(readFileSync(join(base, "crafted.txt"), "utf8"), "crafted\n");
		strictEqual(existsSync(join(root, "crafted.txt")), false);
		await publishFileAtomically(join(root, "data", "back.txt"), "back\n");
		strictEqual(readFileSync(join(root, "back.txt"), "utf8"), "back\n");
		strictEqual(existsSync(join(base, "back.txt")), false);

		// The link and its physical target share one queue: the second waits.
		const order: string[] = [];
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = withFileMutationQueue(join(root, "data", "crafted.txt"), async () => {
			order.push("first:start");
			await held;
			order.push("first:end");
		});
		const second = withFileMutationQueue(join(base, "crafted.txt"), async () => {
			order.push("second");
		});
		await new Promise((resolve) => setImmediate(resolve));
		release();
		await Promise.all([first, second]);
		deepStrictEqual(order, ["first:start", "first:end", "second"]);
	});

	it("refuses a write whose physical target cannot be resolved and publishes nothing", async () => {
		symlinkSync("loop-b", join(root, "data", "loop-a"));
		symlinkSync("loop-a", join(root, "data", "loop-b"));
		// Lexically data/z.txt; the kernel fails the lookup with ELOOP.
		const path = "data/loop-a/../z.txt";
		deepStrictEqual(writeClass(path), { actionClass: "system_modify", reasons: [`write-path-outside-cwd: ${path}`] });
		const verdict = await approvedWrite(path, "loop\n");
		strictEqual(verdict.kind, "ok");
		ok(verdict.kind === "ok" && verdict.result.kind === "error", "the tool reports an error");
		strictEqual(existsSync(join(root, "data", "z.txt")), false);
	});

	it("lands admission, the write tool, and the shell on the same file for every case", async () => {
		symlinkSync("../../elsewhere/deep", join(root, "data", "sub2"));
		symlinkSync("sub2/../../crafted.txt", join(root, "data", "crafted.txt"));
		symlinkSync("deeplink/../../../back.txt", join(root, "data", "back.txt"));
		const cases: Array<{ path: string; landing: string; lexical: string }> = [
			{ path: "data/linkdir/../a.txt", landing: join(base, "elsewhere", "a.txt"), lexical: join(root, "data", "a.txt") },
			{ path: "data/deeplink/../../../b.txt", landing: join(root, "b.txt"), lexical: join(base, "b.txt") },
			{ path: "data/crafted.txt", landing: join(base, "crafted.txt"), lexical: join(root, "crafted.txt") },
			{ path: "data/back.txt", landing: join(root, "back.txt"), lexical: join(base, "back.txt") },
		];
		for (const { path, landing, lexical } of cases) {
			const inside = landing.startsWith(`${root}${sep}`);
			deepStrictEqual(
				writeClass(path),
				inside
					? { actionClass: "write", reasons: [] }
					: { actionClass: "system_modify", reasons: [`write-path-outside-cwd: ${landing}`] },
				path,
			);
			const verdict = await approvedWrite(path, "tool\n");
			ok(verdict.kind === "ok" && verdict.result.kind === "ok", path);
			strictEqual(readFileSync(landing, "utf8"), "tool\n", path);
			shell(`printf 'shell\\n' > ${path}`);
			strictEqual(readFileSync(landing, "utf8"), "shell\n", path);
			strictEqual(existsSync(lexical), false, path);
		}
	});
});
