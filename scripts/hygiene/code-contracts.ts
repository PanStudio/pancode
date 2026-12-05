// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { collectFiles, fail, root, tierScanFiles, typescriptSources } from "./context.js";

// macOS and Windows default to case-insensitive filesystems. Two tracked paths
// that differ only by case clobber each other on checkout, and two modules whose
// stems differ only by case make an extensionless import such as `./Approval.js`
// resolve `approval.ts` before `Approval.tsx` (#397). Linux CI never sees either.
const MODULE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/u;

export function checkCasePortablePaths(): void {
	const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 10 * 1024 * 1024,
	})
		.split("\0")
		.filter((file) => file.length > 0 && existsSync(join(root, file)));
	const variants = new Map<string, Set<string>>();
	const record = (kind: string, path: string): void => {
		const key = `${kind}\0${path.toLowerCase()}`;
		const seen = variants.get(key) ?? new Set<string>();
		seen.add(path);
		variants.set(key, seen);
	};
	for (const file of new Set(files)) {
		const segments = file.split("/");
		for (let depth = 1; depth <= segments.length; depth++) record("path", segments.slice(0, depth).join("/"));
		if (MODULE_EXTENSION.test(file)) record("module", file.replace(MODULE_EXTENSION, ""));
	}
	for (const [key, paths] of variants) {
		if (paths.size < 2) continue;
		const listed = [...paths].sort().join(", ");
		if (key.startsWith("path\0")) {
			fail("case-portable-paths", `${listed}: paths differ only by case and collide on case-insensitive filesystems`);
		} else {
			fail(
				"case-portable-paths",
				`${listed}: module stems differ only by case, so imports resolve to the wrong file on case-insensitive filesystems`,
			);
		}
	}
}

const IDENTIFIER = /[A-Za-z0-9_]+/g;
const EXPORTED_FUNCTION = /^export (?:async )?function ([A-Za-z0-9_]+)/gm;

export function checkExportHygiene(): void {
	const usageFiles = collectFiles(
		[join(root, "src"), join(root, "tests"), join(root, "apps"), join(root, "scripts")],
		[".ts", ".mjs"],
	);
	const tokensByFile = usageFiles.map((file) => new Set(readFileSync(file, "utf8").match(IDENTIFIER) ?? []));

	const sweptAreas = ["src/entry", "src/cli", "src/core", "src/engine", "src/tools", "src/interactive", "src/domains"];
	for (const area of sweptAreas) {
		const areaFiles = collectFiles([join(root, area)], [".ts"]);
		const symbols = new Set<string>();
		for (const file of areaFiles) {
			for (const match of readFileSync(file, "utf8").matchAll(EXPORTED_FUNCTION)) symbols.add(match[1] as string);
		}
		const dead: string[] = [];
		for (const symbol of symbols) {
			let hits = 0;
			for (const tokens of tokensByFile) {
				if (tokens.has(symbol)) {
					hits++;
					if (hits > 1) break;
				}
			}
			if (hits === 1) dead.push(symbol);
		}
		if (dead.length > 0) {
			fail("export-hygiene", `unnecessary export keyword in ${area}: ${dead.sort().join(", ")}`);
		}
	}
}

export function checkBoundaries(): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		const worker = new Worker(new URL("../../tests/boundaries/check-boundaries-worker.ts", import.meta.url), {
			workerData: root,
		});
		let violations: string[] | undefined;
		worker.once("message", (message: string[]) => {
			violations = message;
		});
		worker.once("error", reject);
		worker.once("exit", (code) => {
			if (violations === undefined) return reject(new Error(`boundary check worker exited ${code} without a result`));
			if (violations.length > 0) fail("boundaries", `violations across src/:\n  ${violations.join("\n  ")}`);
			resolvePromise();
		});
	});
}

function collectInteractiveSources(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "theme") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...collectInteractiveSources(full));
			continue;
		}
		if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
	}
	return files;
}

const ESC = String.fromCharCode(27);
const SGR_ESCAPE = new RegExp(`(?:${ESC}|\\\\x1b|\\\\u001b)\\[[0-9;]*m`);
const SGR_COLOR_FRAGMENT = /38;2;|48;2;|38;5;|48;5;/;
const HEX_COLOR = /#[0-9a-fA-F]{6}\b/;

export function checkThemeDiscipline(): void {
	const interactiveRoot = join(root, "src/interactive");
	const sources = collectInteractiveSources(interactiveRoot)
		.sort()
		.map((path) => ({
			path: relative(interactiveRoot, path),
			text: readFileSync(path, "utf8"),
		}));

	if (sources.length === 0) {
		fail("theme-discipline", "expected to find interactive source files to scan");
		return;
	}
	const sgrOffenders = sources.filter((file) => SGR_ESCAPE.test(file.text)).map((file) => file.path);
	if (sgrOffenders.length > 0) {
		fail("theme-discipline", `raw SGR escape sequences found outside theme/ in: ${sgrOffenders.join(", ")}`);
	}
	const fragmentOffenders = sources.filter((file) => SGR_COLOR_FRAGMENT.test(file.text)).map((file) => file.path);
	if (fragmentOffenders.length > 0) {
		fail(
			"theme-discipline",
			`SGR color fragments (38;2;/48;2;/38;5;/48;5;) found outside theme/ in: ${fragmentOffenders.join(", ")}`,
		);
	}
	const hexOffenders = sources.filter((file) => HEX_COLOR.test(file.text)).map((file) => file.path);
	if (hexOffenders.length > 0) {
		fail("theme-discipline", `hex colors found outside theme/ in: ${hexOffenders.join(", ")}`);
	}
}

const TIER_NAMES = new Set(["compact", "standard", "detailed"]);
const EQUALITY = new Set([
	ts.SyntaxKind.EqualsEqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsEqualsToken,
	ts.SyntaxKind.EqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsToken,
]);

export function checkTierDiscipline(): void {
	const files = tierScanFiles();
	const config = ts.getParsedCommandLineOfConfigFile(
		join(root, "tsconfig.json"),
		{},
		{
			...ts.sys,
			onUnRecoverableConfigFileDiagnostic: () => {},
		},
	);
	if (config === undefined) {
		fail("tier-discipline", "could not read tsconfig.json");
		return;
	}
	const program = ts.createProgram(files, { ...config.options, noEmit: true });
	const checker = program.getTypeChecker();
	const coversTiers = (type: ts.Type): boolean => {
		if (type.aliasSymbol?.name === "OutputStyle") return true;
		const names = new Set<string>();
		for (const part of type.isUnion() ? type.types : [type]) {
			if (part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) continue;
			if (!part.isStringLiteral() || !TIER_NAMES.has(part.value)) return false;
			names.add(part.value);
		}
		return names.size === TIER_NAMES.size;
	};
	const isTierOperand = (node: ts.Expression): boolean => {
		let expression = node;
		while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
		if (ts.isIdentifier(expression) || ts.isPropertyAccessExpression(expression)) {
			const named = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expression) ? expression.name : expression);
			if (named !== undefined) {
				const symbol = named.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(named) : named;
				if (symbol.name === "outputDetail" || coversTiers(checker.getTypeOfSymbol(symbol))) return true;
			}
		}
		return coversTiers(checker.getTypeAtLocation(expression));
	};
	const tierLiteral = (node: ts.Node): boolean => ts.isStringLiteralLike(node) && TIER_NAMES.has(node.text);
	const offenders: string[] = [];
	for (const file of files) {
		const source = program.getSourceFile(file);
		if (source === undefined) continue;
		const at = (node: ts.Node) =>
			`${relative(root, file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
		const visit = (node: ts.Node): void => {
			if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
				if ((tierLiteral(node.right) && isTierOperand(node.left)) || (tierLiteral(node.left) && isTierOperand(node.right)))
					offenders.push(at(node));
			} else if (ts.isCaseClause(node) && tierLiteral(node.expression) && isTierOperand(node.parent.parent.expression)) {
				offenders.push(at(node));
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	if (offenders.length > 0)
		fail(
			"tier-discipline",
			`the presentation tier is compared to a literal; read a budget from tierPolicy() instead:\n  ${offenders.join("\n  ")}`,
		);
}

const RECURSIVE_MKDIR_HOMES = new Set([
	"src/core/make-directory.ts",
	"packages/store/src/make-directory.ts",
	"packages/scidata/src/make-directory.ts",
]);
const MKDIR_NAMES = new Set(["mkdir", "mkdirSync"]);

function isRecursiveMkdirOption(argument: ts.Expression): boolean {
	if (!ts.isObjectLiteralExpression(argument)) return false;
	return argument.properties.some((property) => {
		if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) return false;
		const key = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : undefined;
		if (key !== "recursive") return false;
		return !(ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.FalseKeyword);
	});
}

export function checkRecursiveMkdir(): void {
	const packageSources = readdirSync(join(root, "packages"), { withFileTypes: true }).flatMap((entry) => {
		const src = join(root, "packages", entry.name, "src");
		return entry.isDirectory() && existsSync(src) ? typescriptSources(src) : [];
	});
	const files = [
		...typescriptSources(join(root, "src")),
		...typescriptSources(join(root, "apps/pancode-gui/server")),
		...packageSources,
	];
	const offenders: string[] = [];
	for (const file of files) {
		const path = relative(root, file);
		if (RECURSIVE_MKDIR_HOMES.has(path)) continue;
		const text = readFileSync(file, "utf8");
		if (!text.includes("mkdir") || !text.includes("recursive")) continue;
		const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node)) {
				const callee = node.expression;
				const name = ts.isIdentifier(callee)
					? callee.text
					: ts.isPropertyAccessExpression(callee)
						? callee.name.text
						: undefined;
				if (name !== undefined && MKDIR_NAMES.has(name) && node.arguments.some(isRecursiveMkdirOption))
					offenders.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	if (offenders.length > 0)
		fail(
			"recursive-mkdir",
			`a recursive mkdir can spin forever below a dead directory on Node < 26.12; call makeDirectorySync or makeDirectory:\n  ${offenders.join("\n  ")}`,
		);
}

export function checkGlyphDiscipline(): void {
	const glyphPath = join(root, "src/core/glyphs.ts");
	const source = ts.createSourceFile(glyphPath, readFileSync(glyphPath, "utf8"), ts.ScriptTarget.Latest, true);
	let table: ts.ObjectLiteralExpression | undefined;
	const find = (node: ts.Node): void => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === "ASCII_GLYPHS" &&
			node.initializer !== undefined &&
			ts.isObjectLiteralExpression(node.initializer)
		)
			table = node.initializer;
		ts.forEachChild(node, find);
	};
	find(source);
	if (table === undefined) {
		fail("glyph-discipline", "ASCII_GLYPHS object literal not found in src/core/glyphs.ts");
		return;
	}
	const nonAscii = /[\u0080-\u{10ffff}]/u;
	for (const property of table.properties) {
		if (!ts.isPropertyAssignment(property)) {
			fail("glyph-discipline", `ASCII_GLYPHS entry ${property.getText(source)} is not written out as a literal`);
			continue;
		}
		const value = property.initializer;
		if (!ts.isStringLiteralLike(value)) {
			fail("glyph-discipline", `ASCII_GLYPHS.${property.name.getText(source)} is not a string literal`);
		} else if (nonAscii.test(value.text)) {
			fail("glyph-discipline", `ASCII_GLYPHS.${property.name.getText(source)} is not ASCII: ${value.text}`);
		}
	}
	let literals = 0;
	for (const file of tierScanFiles()) {
		if (relative(root, file).startsWith("src/interactive/theme/")) continue;
		const scanned = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false);
		const count = (node: ts.Node): void => {
			if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && nonAscii.test(node.text)) literals += 1;
			ts.forEachChild(node, count);
		};
		count(scanned);
	}
	process.stdout.write(`check-hygiene: glyph-discipline: ${literals} non-ASCII chrome literals outside theme/\n`);
}
