// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer, Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { egressSetupPinProblems } from "../../scripts/build-egress-setup.mjs";
import { resolvePackageRoot } from "../../src/core/package-root.js";
import { sandboxAvailability, sandboxNetworkIsolation } from "../../src/core/sandbox/availability.js";
import { buildBwrapInvocation } from "../../src/core/sandbox/bwrap.js";
import { egressStdio } from "../../src/core/sandbox/egress/bridge.js";
import { egressSetupHelper } from "../../src/core/sandbox/egress/helper.js";
import {
	EGRESS_SETUP_FAILED_EXIT,
	EGRESS_SETUP_SANDBOX_PATH,
	egressSetupArgv,
} from "../../src/core/sandbox/egress/setup.js";

// The native helper (assets/egress-setup/egress-setup.c) speaks Node's IPC handle protocol by hand. These tests drive
// the shipped binary against the Node running them, so a Node release that changes the protocol fails here, and
// prove that every unexpected answer stops the setup before the command runs.
const supported = process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64");
const skip = supported ? false : "the egress setup helper ships for Linux x64 and arm64 only";

const helper = (): string => {
	const path = egressSetupHelper();
	if (path instanceof Error) throw path;
	return path;
};

async function freePorts(count: number): Promise<number[]> {
	const servers = await Promise.all(
		Array.from(
			{ length: count },
			() =>
				new Promise<Server>((resolve) => {
					const server = createServer();
					server.listen(0, "127.0.0.1", () => resolve(server));
				}),
		),
	);
	const ports = servers.map((server) => (server.address() as AddressInfo).port);
	await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
	return ports;
}

/** The command after a successful setup: reads each port's greeting and reports whether it still holds the channel. */
const COMMAND_JS = [
	"const net = require('node:net');",
	"const ports = process.argv.slice(1).map(Number);",
	"Promise.all(ports.map((port) => new Promise((resolve, reject) => {",
	"  let body = ''; net.connect(port, '127.0.0.1').on('data', (d) => { body += d; }).on('end', () => resolve(body)).on('error', reject);",
	"}))).then((bodies) => console.log(['ran', bodies.join(' '), 'channel=' + process.env.NODE_CHANNEL_FD, 'fd3=' + process.env.FD3].join(' ')));",
].join("\n");

interface Launch {
	child: ChildProcess;
	result: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

function launch(ports: string, channel: "ipc" | "pipe" | "none", commandPorts: number[] = []): Launch {
	const [shell, ...args] = egressSetupArgv({ helper: helper(), port: 0 });
	// egressSetupArgv's port list, replaced by the case's own (possibly malformed) one.
	args[args.length - 1] = ports;
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.NODE_CHANNEL_FD;
	delete env.NODE_OPTIONS;
	if (channel === "pipe") env.NODE_CHANNEL_FD = "3";
	const command = [process.execPath, "-e", COMMAND_JS, ...commandPorts.map(String)];
	// Node opens descriptors of its own, so the shell checks fd 3 before it becomes Node.
	const probe = [
		"/bin/sh",
		"-c",
		'if { true >&3; } 2>/dev/null; then FD3=open; else FD3=closed; fi; export FD3; exec "$@"',
		"probe",
	];
	const child = spawn(shell as string, [...args, ...probe, ...command], {
		env,
		stdio: ["ignore", "pipe", "pipe", ...(channel === "none" ? [] : [channel])],
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr?.on("data", (chunk) => {
		stderr += chunk;
	});
	// Node emits no "close" after the host disconnects, and a raw channel stays half open after the child exits, so
	// the result waits for the exit and the output streams only.
	child.on("exit", () => (child.stdio[3] as Socket | undefined)?.destroy());
	const closed = (stream: NodeJS.ReadableStream | null) =>
		new Promise<void>((resolve) => (stream === null ? resolve() : stream.on("close", () => resolve())));
	const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
	const result = Promise.all([exited, closed(child.stdout), closed(child.stderr)]).then(([code]) => ({
		code,
		stdout,
		stderr,
	}));
	return { child, result };
}

/** Asserts the setup failed with `reason` and the command never ran. */
async function refused(started: Launch, reason: RegExp): Promise<void> {
	const { code, stdout, stderr } = await started.result;
	assert.equal(code, EGRESS_SETUP_FAILED_EXIT);
	assert.equal(stdout, "");
	assert.match(stderr, /^pancode: egress proxy setup failed: /u);
	assert.match(stderr, reason);
}

test("the helper hands every listener to the running Node and the command runs without the channel", {
	skip,
}, async (t) => {
	const ports = await freePorts(2);
	const started = launch(ports.join(","), "ipc", ports);
	const served: number[] = [];
	const listeners: Server[] = [];
	t.after(() => {
		for (const listener of listeners) listener.close();
	});
	started.child.on("message", (message: { t?: string; port?: number }, handle: unknown) => {
		assert.equal(message.t, "pancode-egress-listener");
		assert.ok(handle instanceof Server);
		const listener = handle as Server;
		listeners.push(listener);
		assert.deepEqual(listener.address(), { address: "127.0.0.1", family: "IPv4", port: message.port });
		listener.on("connection", (socket: Socket) => socket.end(`served-${message.port}`));
		served.push(message.port as number);
		if (served.length === ports.length) started.child.send({ t: "pancode-egress-ready" });
	});
	const { code, stdout, stderr } = await started.result;
	assert.equal(stderr, "");
	assert.equal(code, 0);
	assert.deepEqual(served, ports);
	assert.equal(stdout, `ran ${ports.map((port) => `served-${port}`).join(" ")} channel=undefined fd3=closed\n`);
});

test("a host that closes the channel before its ready stops the command", { skip }, async () => {
	const [port] = await freePorts(1);
	const started = launch(String(port), "ipc");
	started.child.on("message", (_message, handle) => {
		(handle as Server).close();
		started.child.disconnect();
	});
	await refused(started, /the host closed the channel\n$/u);
});

test("the helper refuses any answer but an ACK per listener and then the ready", { skip }, async () => {
	const ACK = '{"cmd":"NODE_HANDLE_ACK"}\n';
	const READY = '{"t":"pancode-egress-ready"}\n';
	const cases: Array<{ answer: string | null; reason: RegExp | null }> = [
		{ answer: ACK + READY, reason: null },
		{ answer: '{"cmd":"NODE_HANDLE_NACK"}\n', reason: /the host did not take the listener/u },
		{ answer: READY, reason: /the host sent an unexpected message/u },
		{ answer: `${ACK}{"t":"something else"}\n`, reason: /the host sent an unexpected message/u },
		{ answer: "not json\n", reason: /the host sent an unexpected message/u },
		// A NUL where the expected line ends is not that line, and the comparison stops at its own terminator.
		{ answer: `${ACK.slice(0, -1)}\u0000\n`, reason: /the host sent an unexpected message/u },
		{ answer: null, reason: /the host closed the channel/u },
	];
	for (const { answer, reason } of cases) {
		const [port] = await freePorts(1);
		const started = launch(String(port), "pipe");
		const channel = started.child.stdio[3] as Socket;
		let received = "";
		channel.on("data", (chunk) => {
			received += chunk;
			if (!received.endsWith("\n")) return;
			assert.equal(
				received,
				`{"cmd":"NODE_HANDLE","type":"net.Server","msg":{"t":"pancode-egress-listener","port":${port}}}\n`,
			);
			if (answer === null) channel.destroy();
			else channel.write(answer);
		});
		channel.on("error", () => {});
		if (reason === null) {
			const { code, stdout } = await started.result;
			assert.equal(code, 0);
			assert.equal(stdout, "ran  channel=undefined fd3=closed\n");
		} else await refused(started, reason);
	}
});

test("the helper refuses a bad port list, a missing channel and a port it cannot bind", { skip }, async () => {
	for (const ports of ["", "0", "65536", "3128,", ",3128", "31x28", "1,2,3,4,5,6,7,8,9"])
		await refused(launch(ports, "ipc"), /bad port list/u);
	await refused(launch("3128", "none"), /no channel to the host/u);
	const taken = createServer();
	await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
	try {
		const port = (taken.address() as AddressInfo).port;
		await refused(launch(String(port), "ipc"), new RegExp(`listen EADDRINUSE 127\\.0\\.0\\.1:${port}\\n$`, "u"));
	} finally {
		taken.close();
	}
});

test("a clock the helper cannot read stops the setup instead of waiting forever", async (t) => {
	const availability = sandboxAvailability();
	if (!supported || !availability.available || availability.backend !== "bwrap") {
		t.skip("bubblewrap is not available");
		return;
	}
	// A seccomp program that fails clock_gettime with EPERM and allows everything else; the helper calls it directly.
	const [audit, clockGettime] = process.arch === "x64" ? [0xc000003e, 228] : [0xc00000b7, 113];
	const program = Buffer.alloc(6 * 8);
	const steps: Array<[number, number, number, number]> = [
		[0x20, 0, 0, 4], // load the arch
		[0x15, 0, 3, audit],
		[0x20, 0, 0, 0], // load the syscall number
		[0x15, 0, 1, clockGettime],
		[0x06, 0, 0, 0x00050001], // SECCOMP_RET_ERRNO | EPERM
		[0x06, 0, 0, 0x7fff0000], // SECCOMP_RET_ALLOW
	];
	steps.forEach(([code, jt, jf, k], index) => {
		program.writeUInt16LE(code, index * 8);
		program.writeUInt8(jt, index * 8 + 2);
		program.writeUInt8(jf, index * 8 + 3);
		program.writeUInt32LE(k >>> 0, index * 8 + 4);
	});
	const directory = mkdtempSync(join(tmpdir(), "pancode-egress-clock-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const filter = join(directory, "clock.bpf");
	writeFileSync(filter, program);
	const fd = openSync(filter, "r");
	t.after(() => closeSync(fd));
	const child = spawn(
		availability.executable as string,
		["--ro-bind", "/", "/", "--dev", "/dev", "--seccomp", "3", "--", helper(), "3128"],
		{ stdio: ["ignore", "pipe", "pipe", fd] },
	);
	let stderr = "";
	child.stderr?.on("data", (chunk) => {
		stderr += chunk;
	});
	const [code] = await Promise.all([
		new Promise<number | null>((resolve) => child.on("exit", (exit) => resolve(exit))),
		new Promise((resolve) => child.stderr?.on("close", resolve)),
	]);
	assert.equal(stderr, "pancode: egress proxy setup failed: no clock\n");
	assert.equal(code, 1);
});

test("a proxied launch takes only the pinned helper and names why it cannot", { skip }, async () => {
	assert.deepEqual(egressSetupPinProblems(), []);
	const shipped = join(resolvePackageRoot(), "assets", "egress-setup");
	const root = mkdtempSync(join(tmpdir(), "pancode-egress-helper-"));
	try {
		const directory = join(root, "assets", "egress-setup", `linux-${process.arch}`);
		const binary = join(directory, "egress-setup");
		mkdirSync(directory, { recursive: true });
		copyFileSync(join(shipped, "pins.json"), join(root, "assets", "egress-setup", "pins.json"));
		assert.match(String(egressSetupHelper(root)), /egress-setup is missing; reinstall PanCode$/u);
		copyFileSync(join(shipped, `linux-${process.arch}`, "egress-setup"), binary);
		chmodSync(binary, 0o644);
		assert.match(String(egressSetupHelper(root)), /is not executable; reinstall PanCode$/u);
		chmodSync(binary, 0o755);
		assert.equal(egressSetupHelper(root), binary);
		// The pin is reread on every call, so a changed or missing pins.json refuses a helper verified before.
		const pins = join(root, "assets", "egress-setup", "pins.json");
		const pinned = readFileSync(pins, "utf8");
		writeFileSync(pins, JSON.stringify({ x64: "0".repeat(64), arm64: "0".repeat(64) }));
		assert.match(String(egressSetupHelper(root)), /does not match its pin; reinstall PanCode$/u);
		rmSync(pins);
		assert.match(String(egressSetupHelper(root)), /could not be checked \(.*ENOENT.*\); reinstall PanCode$/u);
		writeFileSync(pins, pinned);
		assert.equal(egressSetupHelper(root), binary);
		writeFileSync(binary, "#!/bin/sh\nexit 0\n");
		assert.match(String(egressSetupHelper(root)), /does not match its pin; reinstall PanCode$/u);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("bubblewrap binds only the verified helper file, read-only at a fixed path, so a private /tmp cannot hide it", async (t) => {
	const spec = {
		command: { argv: ["true"] },
		cwd: "/",
		writableRoots: [],
		network: false,
		egressBridge: { helper: "/tmp/pancode-install/assets/egress-setup/linux-x64/egress-setup", port: 3128 },
		maskedPaths: [],
	};
	const { args } = buildBwrapInvocation(spec);
	const bound = args.indexOf(EGRESS_SETUP_SANDBOX_PATH);
	assert.deepEqual(args.slice(bound - 2, bound + 1), ["--ro-bind", spec.egressBridge.helper, EGRESS_SETUP_SANDBOX_PATH]);
	assert.ok(bound > args.indexOf("--tmpfs"), "the bind follows the private /tmp, so it is not shadowed");
	assert.equal(args.lastIndexOf(spec.egressBridge.helper), bound - 1, "the command names the bound path only");
	assert.equal(args[args.indexOf("pancode-egress") + 1], EGRESS_SETUP_SANDBOX_PATH);

	const availability = sandboxAvailability();
	if (
		!supported ||
		!availability.available ||
		availability.backend !== "bwrap" ||
		sandboxNetworkIsolation(availability) !== null
	) {
		t.skip("bubblewrap with network isolation is not available");
		return;
	}
	// An install under /tmp: the launch's private /tmp hides the package, the bound helper still runs.
	const install = mkdtempSync("/tmp/pancode-egress-install-");
	t.after(() => rmSync(install, { recursive: true, force: true }));
	const installed = join(install, "egress-setup");
	copyFileSync(helper(), installed);
	chmodSync(installed, 0o755);
	const port = (await freePorts(1))[0] as number;
	const script = `test -e ${install} && echo package-visible || echo package-hidden; if { true >&3; } 2>/dev/null; then FD3=open; else FD3=closed; fi; export FD3; exec "$@"`;
	const invocation = buildBwrapInvocation(
		{
			...spec,
			command: { argv: ["/bin/sh", "-c", script, "probe", process.execPath, "-e", COMMAND_JS, String(port)] },
			egressBridge: { helper: installed, port },
			privateTmp: true,
		},
		availability.executable as string,
	);
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.NODE_OPTIONS;
	const child = spawn(invocation.file, invocation.args, { env, stdio: egressStdio(["ignore", "pipe", "pipe"]) });
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr?.on("data", (chunk) => {
		stderr += chunk;
	});
	const listeners: Server[] = [];
	t.after(() => {
		for (const listener of listeners) listener.close();
	});
	child.on("message", (message: { port?: number }, handle: unknown) => {
		const listener = handle as Server;
		listeners.push(listener);
		listener.on("connection", (socket: Socket) => socket.end(`served-${message.port}`));
		child.send({ t: "pancode-egress-ready" });
	});
	// Either stream may close before the exit, so all three are awaited from the start.
	const [code] = await Promise.all([
		new Promise<number | null>((resolve) => child.on("exit", (exit) => resolve(exit))),
		...[child.stdout, child.stderr].map((stream) => new Promise((resolve) => stream?.on("close", resolve))),
	]);
	assert.equal(stderr, "");
	assert.equal(code, 0);
	assert.equal(stdout, `package-hidden\nran served-${port} channel=undefined fd3=closed\n`);
});
