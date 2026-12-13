// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const app = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(app, "../..");
// The engine's ACP wire contract, split by protocol domain; the shims re-export each module whole.
const acpWireTypes = [
	"src/acp/types.ts",
	"src/acp/types-capabilities.ts",
	"src/acp/types-collectives.ts",
	"src/acp/types-fleet.ts",
	"src/acp/types-readouts.ts",
	"src/acp/types-session.ts",
	"src/acp/types-settings.ts",
	"src/acp/types-tools.ts",
	"src/acp/types-views.ts",
];
// The presentation both surfaces draw: pure, browser-safe modules the client imports directly, so the GUI and the
// terminal word a view from one source. The closure test below holds the tree free of Node builtins.
const sharedViews = "src/core/views";
const httpModules = new Map([
	// The server records its loaded build and reads activation so live status can report a pending upgrade.
	// The context ledger's and fleet frames' counts, and every limit, are worded by the canonical renderer on the
	// server; browser contracts carry only rendered strings (#434).
	[
		"src/core/telemetry/render.ts",
		new Set(["renderCompactCount", "renderCount", "renderFact", "renderUsdLimit", "renderUsdSpend"]),
	],
	["src/core/running-build.ts", new Set(["registerRunningBuild", "pendingInstalledVersion"])],
	["src/core/safe-resource-write.ts", new Set(["safeResourceWrite"])],
	[
		"src/core/tailscale.ts",
		new Set(["readTailscaleServePort", "readTailscaleStatus", "tailscaleOrigin", "tailscaleServeFailureReason"]),
	],
	// Launcher file reads share the bounded, non-blocking, regular-file-only reader with `doctor`.
	["src/core/bounded-file.ts", new Set(["readBoundedFile"])],
	// The exact loaded build, so a remote host's GUI is driven by this client only when both builds agree.
	["src/core/build-info.ts", new Set(["runningBuildId"])],
	["src/acp/transport.ts", new Set(["createStdioTransport", "AcpJsonRpcTransport"])],
	["src/acp/errors.ts", new Set(["AcpTimeoutError", "AcpProtocolError"])],
	...acpWireTypes.map((path) => [path, new Set(["*"])] as const),
	["src/core/xdg.ts", new Set(["resolvePancodeDirs", "xdgBaseDir"])],
	["src/core/duration.ts", new Set(["parseDuration"])],
	["src/core/terminal-background.ts", new Set(["terminalBackground"])],
	["src/core/timers.ts", new Set(["MAX_TIMER_DELAY_MS"])],
	["src/core/qr.ts", new Set(["qrMatrix"])],
	["src/core/views/qr.ts", new Set(["qrTextRows"])],
	["src/core/package-root.ts", new Set(["readPantermVersion", "resolvePackageRoot"])],
	["src/core/path-containment.ts", new Set(["relativePathEscapes"])],
	["src/core/context-operation.ts", new Set(["ACP_CONTEXT_STATUS_METHOD"])],
	[
		"src/core/process-identity.ts",
		new Set(["ownerIdentity", "ownerState", "processAlive", "processBirthToken", "processIsZombie"]),
	],
	["src/core/project-root.ts", new Set(["pancodeProjectRoot"])],
	// The background setup's publish lock is the engine's one advisory file lock.
	["src/core/state-file-lock.ts", new Set(["StateFileLockTimeoutError", "withStateFileLock"])],
	// PowerShell single-quoted string literals share one escaping rule (ASCII and typographic single quotes).
	["src/core/shell-quote.ts", new Set(["psSingleQuoted"])],
	// App state directories are made with the engine's bounded mkdir, so a removed home cannot hold shutdown.
	["src/core/make-directory.ts", new Set(["makeDirectory"])],
	// The Start-menu jump list offers the operator's linked folders, read from user settings alone.
	["src/core/linked-folders.ts", new Set(["readUserLinkedFolders"])],
	["src/core/recent-projects.ts", new Set(["recentProjectFolders"])],
	["src/core/window-settings.ts", new Set(["readUserWindowSettings"])],
	["src/core/windows-launcher.ts", new Set(["quoteWindowsArgument"])],
	// The GUI opens links with the CLI's opener choice and SSH rule; its loopback check, spawn and reaping stay its own.
	["src/core/open-browser.ts", new Set(["isSshSession", "urlOpener"])],
	["src/domains/install/install-method.ts", new Set(["readInstallerRecord"])],
	["src/domains/install/version.ts", new Set(["getVersionInfo"])],
	["src/domains/install/update-check.ts", new Set(["startDailyUpdates"])],
	// The approval card reads the scope out of the session option the engine names with this prefix.
	["src/domains/safety/escape-scope.ts", new Set(["ESCAPE_SCOPE_OPTION_PREFIX"])],
	// A file preview withholds the same secret names the agent's read tool and shell sandbox refuse.
	["src/lib/secrets/secret-paths.ts", new Set(["WORKSPACE_SECRET_PATHS"])],
	// Invalid-state recovery messages scrub verified /proc command lines through PanCode's redaction.
	["src/lib/secrets/redact.ts", new Set(["redactCommandOutputSecrets"])],
	// A file preview withholds what the engine treats as secret, content checks included.
	["src/core/sandbox/secret-files.ts", new Set(["isSecretPath"])],
	// WSL path completion and Windows launcher mapping read the active drive automount root from mountinfo.
	["src/core/sandbox/mount-aliases.ts", new Set(["windowsDriveMounts"])],
	// The desktop entry opens PanTerm running the terminal app when PanTerm is installed, with PanCode's PanTerm config.
	[
		"src/lib/panterm/config.ts",
		new Set([
			"deriveWslMountRoot",
			"findPanterm",
			"findWindowsPanterm",
			"pantermConfigDir",
			"pantermConfigFiles",
			"pantermShell",
			"writePantermConfig",
		]),
	],
]);
// The read-model DTO schemas and types cross into the browser contract through wire-shims (#434). dto.ts and its
// leaf modules keep a typebox-only value-import closure, which the closure test below holds for the whole contract
// directory.
const wireDtoModules = new Map([
	[
		"src/core/telemetry/dto.ts",
		new Set([
			"CacheReportV1",
			"CallFilter",
			"CostReportV1",
			"ExplanationV1",
			"RunEvidenceV1",
			"RunTelemetryV1",
			"RunTimelineEntry",
			"SessionTelemetryV1",
			"TelemetryUpdateV1",
			"TimelineEntry",
			"CallFilterSchema",
			"TELEMETRY_DTO_SCHEMAS",
		]),
	],
	["src/core/telemetry/dto-quantities.ts", new Set(["FactRefSchema", "Quantity"])],
	["src/core/telemetry/dto-refs.ts", new Set(["parseFactRef"])],
]);
const adapters = new Set([
	"src/domains/interop/index.ts",
	// The report dialog's host: the same plan and send as the terminal and ACP flows (R-24).
	"src/domains/report/dialog-flow.ts",
	// The bundle builder and offer rules for the Attach step and the offer notice, through the domain's index.
	"src/domains/report/index.ts",
	"src/domains/install/doctor.ts",
	"src/domains/install/setup-status.ts",
	"src/domains/hub/hub-inventory.ts",
	"src/domains/hub/hub-actions.ts",
	"src/domains/plugins/index.ts",
	"src/domains/extensions/state.ts",
	"src/domains/dispatch/types.ts",
	"src/core/settings-layers.ts",
	// The keyboard projection the GUI's shortcuts read from the operator's user layer.
	"src/core/views/keyboard-actions.ts",
	"src/core/route-layers.ts",
	"src/core/route-rows.ts",
	"src/core/routes.ts",
	"src/domains/agents/index.ts",
	"src/domains/hub/skills/loader.ts",
	"src/domains/providers/index.ts",
	"src/core/project-connection-urls.ts",
	"src/core/settings-controls.ts",
	"src/core/settings-areas.ts",
	"src/core/config.ts",
	"src/core/settings-issues.ts",
	"src/core/settings-validate.ts",
	"src/core/settings-change-kind.ts",
	"src/core/settings-copy.ts",
	"src/domains/providers/index.ts",
	"src/domains/providers/registry.ts",
	"src/domains/providers/runtimes/builtins.ts",
	"src/domains/providers/settings-facts.ts",
	"src/domains/providers/auth/index.ts",
	"src/cli/config-inspect.ts",
	"src/core/package-root.ts",
	"src/lib/programs/index.ts",
	"src/core/xdg.ts",
	"src/core/path-containment.ts",
	"src/core/cwd-hash.ts",
	"src/core/workspace-files.ts",
	"src/domains/session/history.ts",
	// The telemetry read model and its cold loader; the adapter serves their DTOs unchanged (#434).
	"src/domains/telemetry/index.ts",
	"src/domains/session/index.ts",
	"src/domains/evidence/index.ts",
	// The run-history read model the fleet and trace adapters page through.
	"src/domains/dispatch/index.ts",
	// V1 read-only collectives view contract; never imports the AgentLedger writer (spec 8, 13 V3).
	"src/session-control/collectives-view.ts",
	// The board's one view list (the dock's and /views'), its document checks and the session's board facts.
	"src/session-control/board-views.ts",
	"src/core/views/board-view.ts",
	"src/core/views/board-source.ts",
	"src/domains/board-facts/index.ts",
	// The saved-task list row ACP `session/list` sends, so the ledger read redacts and bounds as the engine does.
	"src/acp/session-list-row.ts",
	"src/acp/server-bounds.ts",
	// Settings inspection scrubs credential shapes from values as the engine does.
	"src/lib/secrets/redaction.ts",
]);
// Test-only root seams are intentionally enumerated independently of production.
const testModules = new Set([
	// Tests that compare with the canonical CLI run the checkout's source, not a build (tests/fixtures/source-cli.mjs).
	"src/cli/index.ts",
	"src/domains/extensions/state.ts",
	"src/engine/session.ts",
	"src/domains/session/entries.ts",
	"tests/harness/receipt.ts",
	"tests/harness/scratch-env.ts",
	"tests/harness/settled-run.ts",
	"src/domains/dispatch/state.ts",
	"src/domains/dispatch/types.ts",
	"src/domains/dispatch/gate-decisions.ts",
	"src/core/settings-layers.ts",
	"src/core/init.ts",
	"src/core/settings-controls.ts",
	"src/core/workspace-trust.ts",
	"src/cli/config-inspect.ts",
	"src/domains/providers/auth/index.ts",
	"src/lib/programs/index.ts",
	"tests/harness/openai-compat-fixture.ts",
	"tests/harness/telemetry-view.ts",
	"tests/harness/telemetry-lies.ts",
	"src/domains/telemetry/call-journal.ts",
	"src/core/telemetry/paths.ts",
	"src/core/xdg.ts",
	"src/domains/telemetry/index.ts",
	// The fixture child serves telemetry the CLI's own live model computes from records the CLI's encoder writes.
	"src/core/telemetry/envelope.ts",
	"src/core/telemetry/segment.ts",
	"src/domains/quota/observed.ts",
	"src/domains/telemetry/telemetry-live.ts",
]);
function files(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
		entry.name === "node_modules" || entry.name === "dist"
			? []
			: entry.isDirectory()
				? files(resolve(directory, entry.name))
				: /\.(?:[cm]?ts|tsx|[cm]?js)$/.test(entry.name)
					? [resolve(directory, entry.name)]
					: [],
	);
}

function violations(file: string, source: string): string[] {
	const name = relative(app, file),
		errors: string[] = [];
	const production = !name.startsWith("tests/") && !name.startsWith("scripts/");
	const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const check = (specifier: string, names: string[], typeOnly = false) => {
		if (
			production &&
			/^(node:)?(http|https|http2|net|tls|dgram)$/.test(specifier) &&
			!typeOnly &&
			!(name === "server/local-server.ts" && specifier === "node:http" && names.every((name) => name === "request"))
		)
			errors.push("direct socket access outside the pinned downloader and HTTP server dependency");
		if (production && /^(node:)?child_process$/.test(specifier) && name !== "server/process-policy.ts")
			errors.push("process creation outside chokepoint");
		if (
			production &&
			/^(node:)?worker_threads$/.test(specifier) &&
			names.some((symbol) => !["parentPort", "workerData", "threadId", "isMainThread"].includes(symbol)) &&
			!typeOnly &&
			name !== "server/process-policy.ts"
		)
			errors.push("Worker outside chokepoint");
		if (production && /^(?:client|contracts)\//.test(name) && /^(node:)/.test(specifier) && !typeOnly)
			errors.push("Node runtime dependency on browser surface");
		// A view model is plain data in, plain data out: no React, styles, query cache or network client.
		const model = production && /^client\/.*-model\.ts$/.test(name);
		if (model && (/^(?:react|react-dom)(?:\/|$)|^@tanstack\//.test(specifier) || specifier.endsWith(".css")))
			errors.push("UI dependency in a pure model");
		if (!specifier.startsWith(".")) return;
		const target = resolve(dirname(file), specifier).replace(/\.js$/, ".ts");
		const localTarget = relative(app, target),
			rootTarget = relative(root, target);
		if (model && !typeOnly && (localTarget === "client/api/client.ts" || localTarget === "client/api/events.ts"))
			errors.push("network client in a pure model");
		if (
			production &&
			localTarget === "server/pancode/http-shims.ts" &&
			name !== "server/process-policy.ts" &&
			!typeOnly &&
			names.some((symbol) => symbol === "createStdioTransport" || symbol === "*")
		)
			errors.push("ACP process creation outside chokepoint");
		if (production && /^(?:client|contracts)\//.test(name) && localTarget === "server/pancode/http-shims.ts" && !typeOnly)
			errors.push("process shim on browser surface");
		if (rootTarget.startsWith("src/") || rootTarget.startsWith("tests/")) {
			if (!existsSync(target)) errors.push(`root target does not exist: ${rootTarget}`);
			if (name === "server/pancode/wire-shims.ts") {
				const sharedContextTypes = new Map([
					["src/core/context-operation.ts", new Set(["ContextOperation", "ContextOperationFact", "ContextOperationStatus"])],
					["src/core/telemetry/live-events.ts", new Set(["ContextActivityPayload"])],
				]);
				const contextTypes = sharedContextTypes.get(rootTarget);
				const dtoNames = wireDtoModules.get(rootTarget);
				if (
					!(
						(acpWireTypes.includes(rootTarget) && names.every((symbol) => symbol === "*")) ||
						(typeOnly && contextTypes && names.every((symbol) => contextTypes.has(symbol))) ||
						(dtoNames && names.every((symbol) => dtoNames.has(symbol)))
					)
				)
					errors.push(`wire shim allowlist: ${rootTarget} ${names}`);
			} else if (name === "server/pancode/wire-runtime.ts") {
				if (rootTarget !== "src/acp/runtime.ts" || names.some((symbol) => symbol !== "ACP_MAX_JOBS"))
					errors.push(`wire runtime allowlist: ${rootTarget} ${names}`);
			} else if (name === "server/pancode/http-shims.ts") {
				const allowed = httpModules.get(rootTarget);
				if (!allowed || names.some((symbol) => !allowed.has(symbol)))
					errors.push(`HTTP shim allowlist: ${rootTarget} ${names}`);
				if (acpWireTypes.includes(rootTarget) && !typeOnly) errors.push("wire types must be type-only");
			} else if (name.startsWith("server/pancode/adapters/")) {
				if (!adapters.has(rootTarget)) errors.push(`adapter allowlist: ${rootTarget}`);
			} else if (name.startsWith("tests/harness/") || name.startsWith("tests/fixtures/")) {
				if (!testModules.has(rootTarget)) errors.push(`test seam allowlist: ${rootTarget}`);
			} else if (!(/^(?:client|contracts)\//.test(name) && rootTarget.startsWith(`${sharedViews}/`)))
				errors.push(`root import outside pancode seam: ${rootTarget}`);
		}
		if (
			localTarget.startsWith("server/pancode/adapters/") &&
			!name.startsWith("server/pancode/adapters/") &&
			!["server/worker/reads-main.ts", "server/worker/ops-main.ts", "tests/harness/adapter.ts"].includes(name)
		)
			errors.push("blocking adapter outside worker entry");
		if (
			production &&
			localTarget.startsWith("tests/") &&
			!["server/worker/reads-main.ts", "server/worker/ops-main.ts"].includes(name)
		)
			errors.push("test dependency outside fixture-enabled worker entry");
	};
	const walk = (node: ts.Node) => {
		if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
			check(node.argument.literal.text, ["*"], true);
		if (
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
			const names =
				bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
					? bindings.elements.map((entry) => entry.propertyName?.text ?? entry.name.text)
					: ["*"];
			check(
				node.moduleSpecifier.text,
				names,
				ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly,
			);
		}
		if (
			ts.isCallExpression(node) &&
			(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
				(ts.isIdentifier(node.expression) && node.expression.text === "require"))
		) {
			const argument = node.arguments[0];
			if (argument && ts.isStringLiteral(argument)) check(argument.text, ["*"]);
			else errors.push("nonliteral module import");
		}
		ts.forEachChild(node, walk);
	};
	walk(tree);
	return errors;
}

test("source import targets, shim exports, worker ownership, and process chokepoint", () => {
	const errors = files(app).flatMap((file) =>
		violations(file, readFileSync(file, "utf8")).map((error) => `${relative(app, file)}: ${error}`),
	);
	assert.deepEqual(errors, []);
});

test("boundary checker rejects representative bypasses", () => {
	for (const source of [
		'import { programStatuses } from "../../../../src/lib/programs/index.js";',
		'import { Worker as Thread } from "node:worker_threads";',
		'export * from "../pancode/adapters/programs.js";',
		"const module = await import(path);",
		'import cp from "child_process";',
		'import { request } from "node:https";',
		'import { createStdioTransport as spawnAcp } from "../pancode/http-shims.js";',
	])
		assert.ok(violations(resolve(app, "server/http/escape.ts"), source).length > 0, source);
	assert.ok(
		violations(resolve(app, "server/pancode/wire-runtime.ts"), 'export * from "../../../../src/acp/types.js";').length >
			0,
	);
	const model = resolve(app, "client/chat/escape-model.ts");
	for (const source of [
		'import { useState } from "react";',
		'import { useQuery } from "@tanstack/react-query";',
		'import "./escape.css";',
		'import { api } from "../api/client.js";',
	])
		assert.ok(violations(model, source).length > 0, source);
	const client = resolve(app, "client/chat/escape.ts");
	assert.deepEqual(
		violations(client, 'import { actionClassWords } from "../../../../src/core/views/approval-words.js";'),
		[],
	);
	assert.ok(
		violations(
			client,
			'import { classifyDecisionPresentation } from "../../../../src/domains/safety/decision-presentation.js";',
		).length > 0,
	);
});

test("the browser contract and the shared views reach no Node builtin through their value imports", () => {
	const seen = new Set<string>();
	const reached: string[] = [];
	const visit = (file: string) => {
		if (seen.has(file) || !existsSync(file)) return;
		seen.add(file);
		const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
		ts.forEachChild(tree, (node) => {
			if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) return;
			if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) return;
			if (ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly) return;
			const specifier = node.moduleSpecifier.text;
			if (/^node:|^(?:async_hooks|child_process|crypto|fs|http|https|net|os|path|tls|worker_threads)$/.test(specifier))
				reached.push(`${relative(root, file)} -> ${specifier}`);
			if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier).replace(/\.js$/, ".ts"));
		});
	};
	for (const file of [...files(resolve(app, "contracts")), ...files(resolve(root, sharedViews))]) visit(file);
	assert.deepEqual(reached, []);
});

test("the initial shell's static value graph excludes route and wire validators", () => {
	const seen = new Set<string>();
	const forbidden: string[] = [];
	const visit = (file: string) => {
		if (seen.has(file) || !existsSync(file)) return;
		seen.add(file);
		const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
		for (const node of tree.statements) {
			if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) continue;
			if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue;
			if (ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly) continue;
			const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
			if (
				bindings &&
				(ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) &&
				bindings.elements.every((element) => element.isTypeOnly)
			)
				continue;
			const specifier = node.moduleSpecifier.text;
			if (specifier === "typebox" || specifier.startsWith("typebox/"))
				forbidden.push(`${relative(root, file)} -> ${specifier}`);
			if (!specifier.startsWith(".") || !/\.js$/.test(specifier)) continue;
			const base = resolve(dirname(file), specifier).slice(0, -3);
			const target = [".ts", ".tsx"].map((extension) => base + extension).find(existsSync);
			if (target) visit(target);
		}
	};
	visit(resolve(app, "client/main.tsx"));
	assert.deepEqual(forbidden, []);
	assert.equal(seen.has(resolve(app, "contracts/routes.ts")), false);
	for (const path of acpWireTypes) assert.equal(seen.has(resolve(root, path)), false, path);
});

test("the client and server sum no telemetry quantity: no accumulation over tokens, cost, calls or missing-usage counts", () => {
	const sums: string[] = [];
	// The read model's quantity names; plain counters such as a tool tally or an attachment size are not these.
	const telemetry =
		/\b(?:tokens|totalTokens|tokenCount|input|output|cacheRead|cacheWrite|reasoning|usd|costUsd|knownUsd|unmeteredCalls|apiCalls)\b/;
	for (const file of [...files(resolve(app, "client")), ...files(resolve(app, "server"))]) {
		const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
		const walk = (node: ts.Node) => {
			if (
				ts.isBinaryExpression(node) &&
				(node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken ||
					node.operatorToken.kind === ts.SyntaxKind.PlusToken) &&
				!ts.isStringLiteral(node.left) &&
				!ts.isStringLiteral(node.right) &&
				(telemetry.test(node.left.getText(tree)) ||
					(node.operatorToken.kind === ts.SyntaxKind.PlusToken && telemetry.test(node.right.getText(tree))))
			)
				sums.push(`${relative(app, file)}: ${node.getText(tree)}`);
			if (
				ts.isCallExpression(node) &&
				ts.isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === "reduce" &&
				telemetry.test(node.arguments.map((argument) => argument.getText(tree)).join(" "))
			)
				sums.push(`${relative(app, file)}: ${node.expression.getText(tree)}(…)`);
			ts.forEachChild(node, walk);
		};
		walk(tree);
	}
	assert.deepEqual(sums, []);
});
