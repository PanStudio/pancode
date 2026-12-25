// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ChildProcess, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { buildColor, buildVerbose } from "./build-output.js";

// `pnpm run build`: the generated runtime-registration.mjs, then tsup beside the source pack, the code map and
// the preparsed YAML, which read the source tree and never dist/. Loading through tsx keeps
// tsup from writing a temporary bundled config into the checkout. Build and watch share the same entry and
// asset policy; watch rebuilds the bundles only.
if (process.argv.includes("--build-worker")) {
	const [{ build }, { default: config }] = await Promise.all([import("tsup"), import("./tsup.config.js")]);
	if (typeof config === "function" || Array.isArray(config)) throw new Error("Expected one root build configuration.");
	await build({
		...config,
		config: false,
		...(process.argv.includes("--watch") ? { watch: true } : {}),
	});
} else if (process.argv.includes("--asset-worker")) {
	// The source pack compresses on the thread pool while the code map parses on this thread.
	await Promise.all([import("./build-source-pack.js"), import("./build-codewiki-asset.js")]);
	await import("./build-preparsed-yaml.js");
} else {
	const watch = process.argv.includes("--watch");
	// Cleaned here, before either child starts: tsup's own clean would delete what the asset steps already wrote.
	if (process.argv.includes("--clean")) rmSync("dist", { recursive: true, force: true });
	// The runtime child loads the generated module from src/, and the bundle imports it too.
	(await import("./build-runtime-registration.js")).writeRuntimeRegistration();
	const verbose = buildVerbose() || watch;
	const color = buildColor();
	// tsup's silent option also drops warnings. Capture its ordinary output in
	// a child so failures can replay every diagnostic without replacing stdout.
	const start = (worker: string, stdio: "inherit" | ["inherit", "pipe", "pipe"], env: NodeJS.ProcessEnv) =>
		spawn(process.execPath, [...process.execArgv, import.meta.filename, ...process.argv.slice(2), worker], {
			stdio,
			env: { ...process.env, ...env },
		});
	const child = start(
		"--build-worker",
		verbose ? "inherit" : ["inherit", "pipe", "pipe"],
		color ? { FORCE_COLOR: "1" } : { NO_COLOR: "1", FORCE_COLOR: "0" },
	);
	// Every source file is compressed on libuv's pool, which has four threads unless a process starts with more.
	const assets = watch
		? null
		: start("--asset-worker", "inherit", { UV_THREADPOOL_SIZE: String(Math.max(4, availableParallelism())) });
	let transcript = "";
	let pending = "";
	const present = (text: string): string => (color ? text : stripVTControlCharacters(text));
	const emit = (line: string): void => {
		const plain = stripVTControlCharacters(line).trimEnd();
		// Only recognized informational lines are omitted; warnings and unfamiliar output stay visible.
		if (/^CLI (?:Building entry:|Using tsconfig:|Using tsup config:|tsup v|Target:|Cleaning output folder)/u.test(plain))
			return;
		if (/^(?:ESM|DTS) (?:Build start$|⚡️? Build success in \d+ms$|dist\/\S+\s+[\d.]+ [KMGT]?B$)/u.test(plain)) return;
		process.stdout.write(present(line));
	};
	child.stdout?.on("data", (chunk: Buffer) => {
		const text = chunk.toString("utf8");
		transcript += text;
		pending += text;
		let newline = pending.indexOf("\n");
		while (newline >= 0) {
			emit(pending.slice(0, newline + 1));
			pending = pending.slice(newline + 1);
			newline = pending.indexOf("\n");
		}
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.toString("utf8");
		transcript += text;
		process.stderr.write(present(text));
	});
	const forwardInterrupt = (): void => {
		for (const running of [child, assets]) running?.kill("SIGINT");
	};
	const forwardTermination = (): void => {
		for (const running of [child, assets]) running?.kill("SIGTERM");
	};
	process.on("SIGINT", forwardInterrupt);
	process.on("SIGTERM", forwardTermination);
	const ended = (running: ChildProcess): Promise<number> =>
		new Promise((resolve, reject) => {
			running.once("error", reject);
			running.once("close", (exitCode, signal) => resolve(exitCode ?? (signal === "SIGINT" ? 130 : 1)));
		});
	const [code, assetCode] = await Promise.all([ended(child), assets ? ended(assets) : 0]).finally(() => {
		process.off("SIGINT", forwardInterrupt);
		process.off("SIGTERM", forwardTermination);
	});
	if (pending) emit(pending);
	if (code !== 0 && !verbose && transcript) process.stderr.write(present(transcript));
	process.exitCode = code || assetCode;
}
