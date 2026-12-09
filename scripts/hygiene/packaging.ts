// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { fail, gitIgnored, readRoot, root, typescriptSources } from "./context.js";

interface ReleaseManifest {
	requiredFiles: string[];
	requiredPrefixes: string[];
}

function shippedBy(packageFiles: string[], path: string): boolean {
	const matches = (pattern: string): boolean => {
		if (!pattern.includes("*")) return path === pattern || path.startsWith(`${pattern}/`);
		let source = "^";
		for (let index = 0; index < pattern.length; index += 1) {
			const char = pattern[index] ?? "";
			if (char !== "*") {
				source += /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char;
				continue;
			}
			if (pattern[index + 1] !== "*") {
				source += "[^/]*";
				continue;
			}
			index += 1;
			if (pattern[index + 1] === "/") {
				source += "(?:[^/]+/)*";
				index += 1;
			} else {
				source += ".*";
			}
		}
		return new RegExp(`${source}$`, "u").test(path);
	};
	let shipped = false;
	for (const pattern of packageFiles) {
		const excluded = pattern.startsWith("!");
		const candidate = excluded ? pattern.slice(1) : pattern;
		if (matches(candidate)) shipped = !excluded;
	}
	return shipped;
}

function shipsUnder(packageFiles: string[], dir: string): boolean {
	if (shippedBy(packageFiles, `${dir}/probe`)) return true;
	return packageFiles.some((pattern) => !pattern.startsWith("!") && pattern.startsWith(`${dir}/`));
}

const NPM_IMPLICIT_FILES = new Set(["package.json"]);
const ROOT_ONLY_RESOLVERS = new Set([
	"src/core/running-build.ts",
	"src/domains/install/install-method.ts",
	"src/core/source-pack.ts",
	"src/core/sandbox/home-reads.ts",
	// The side rail's Delete refuses any folder holding the running PanCode package.
	"src/interactive/folder-rail-ops.ts",
]);
const PATH_JOINERS = new Set(["join", "resolve"]);

interface PackageRootUse {
	file: string;
	line: number;
	path: string | null;
}

function isPathJoiner(expression: ts.Expression): boolean {
	if (ts.isIdentifier(expression)) return PATH_JOINERS.has(expression.text);
	if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name)) {
		return PATH_JOINERS.has(expression.name.text);
	}
	return false;
}

function isPackageRootCall(node: ts.Node): node is ts.CallExpression {
	return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "resolvePackageRoot";
}

function packageRootUses(absolute: string): { joined: PackageRootUse[]; rootOnly: boolean } {
	const text = readFileSync(absolute, "utf8");
	const source = ts.createSourceFile(absolute, text, ts.ScriptTarget.ESNext, true);
	const file = relative(root, absolute).replaceAll("\\", "/");

	const stringConstants = new Map<string, string>();
	for (const statement of source.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		for (const declaration of statement.declarationList.declarations) {
			if (ts.isIdentifier(declaration.name) && declaration.initializer && ts.isStringLiteral(declaration.initializer)) {
				stringConstants.set(declaration.name.text, declaration.initializer.text);
			}
		}
	}

	const aliases = new Set<string>();
	const collectAliases = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
			if (isPackageRootCall(node.initializer)) aliases.add(node.name.text);
		}
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isIdentifier(node.left) &&
			isPackageRootCall(node.right)
		) {
			aliases.add(node.left.text);
		}
		ts.forEachChild(node, collectAliases);
	};
	collectAliases(source);

	const isRootExpression = (expression: ts.Expression): boolean =>
		isPackageRootCall(expression) || (ts.isIdentifier(expression) && aliases.has(expression.text));

	const joined: PackageRootUse[] = [];
	let rootOnly = false;
	const collectUses = (node: ts.Node): void => {
		if (isPackageRootCall(node)) {
			const parent = node.parent;
			const joinedHere =
				(ts.isCallExpression(parent) && isPathJoiner(parent.expression) && parent.arguments[0] === node) ||
				ts.isVariableDeclaration(parent) ||
				ts.isBinaryExpression(parent);
			if (!joinedHere) rootOnly = true;
		}
		if (
			ts.isCallExpression(node) &&
			isPathJoiner(node.expression) &&
			node.arguments.length > 0 &&
			isRootExpression(node.arguments[0] as ts.Expression)
		) {
			const segments: string[] = [];
			for (const argument of node.arguments.slice(1)) {
				if (ts.isStringLiteral(argument)) segments.push(argument.text);
				else if (ts.isIdentifier(argument) && stringConstants.has(argument.text)) {
					segments.push(stringConstants.get(argument.text) as string);
				} else break;
			}
			joined.push({
				file,
				line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
				path: segments.length > 0 ? segments.join("/").replaceAll(/\/+/g, "/") : null,
			});
		}
		ts.forEachChild(node, collectUses);
	};
	collectUses(source);
	return { joined, rootOnly };
}

export function checkPackaging(): void {
	const manifest = JSON.parse(readRoot("scripts/release/release-manifest.json")) as ReleaseManifest;
	const packageFiles = (JSON.parse(readRoot("package.json")) as { files: string[] }).files;
	for (const prefix of ["patches", "scripts", "tests"]) {
		if (shippedBy(packageFiles, `${prefix}/probe.ts`)) fail("packaging", `${prefix}/ is checkout-only`);
	}

	for (const entry of readdirSync(join(root, "packages"), { withFileTypes: true })) {
		const manifestPath = join(root, "packages", entry.name, "package.json");
		if (!entry.isDirectory() || !existsSync(manifestPath)) continue;
		const workspace = JSON.parse(readFileSync(manifestPath, "utf8")) as { private?: boolean; publishConfig?: unknown };
		if (workspace.private !== true || workspace.publishConfig !== undefined)
			fail("packaging", `packages/${entry.name} must be private with no publishConfig: only pancode is published`);
	}

	const missingFiles = manifest.requiredFiles.filter((file) => !shippedBy(packageFiles, file));
	if (missingFiles.length > 0) {
		fail("packaging", `release gate requires files the package.json allowlist does not ship: ${missingFiles.join(", ")}`);
	}

	const missingPrefixes = manifest.requiredPrefixes.filter((prefix) => !shippedBy(packageFiles, `${prefix}probe`));
	if (missingPrefixes.length > 0) {
		fail(
			"packaging",
			`release gate requires trees the package.json allowlist does not ship: ${missingPrefixes.join(", ")}`,
		);
	}

	const candidates = [...new Set([...manifest.requiredFiles, ...packageFiles.filter((f) => !f.startsWith("!"))])];
	const ignored = gitIgnored(candidates.filter((path) => !path.includes("*")));
	const offenders = [...ignored].filter((path) => path !== "dist" && !path.startsWith("dist/"));
	if (offenders.length > 0) {
		fail("packaging", `gitignored generated state on the publish path: ${offenders.join(", ")}`);
	}

	const absent = manifest.requiredFiles
		.filter((file) => !file.startsWith("dist/"))
		.filter((file) => !existsSync(join(root, file)));
	if (absent.length > 0) {
		fail("packaging", `release gate requires files absent from the checkout: ${absent.join(", ")}`);
	}

	const unshipped: string[] = [];
	const unclassified: string[] = [];
	for (const absolute of typescriptSources(join(root, "src"))) {
		const text = readFileSync(absolute, "utf8");
		if (!text.includes("resolvePackageRoot")) continue;
		const { joined, rootOnly } = packageRootUses(absolute);
		const file = relative(root, absolute).replaceAll("\\", "/");
		if (rootOnly && !ROOT_ONLY_RESOLVERS.has(file)) unclassified.push(file);
		for (const use of joined) {
			if (use.path === null) continue;
			if (NPM_IMPLICIT_FILES.has(use.path)) continue;
			const looksLikeFile = /\.[A-Za-z0-9]+$/.test(use.path);
			const shipped = looksLikeFile ? shippedBy(packageFiles, use.path) : shipsUnder(packageFiles, use.path);
			if (!shipped) {
				unshipped.push(`${use.file}:${use.line} resolves ${use.path}`);
			}
		}
	}
	if (unshipped.length > 0) {
		fail(
			"packaging",
			`src/ resolves paths from the package root that the package.json allowlist does not ship: ${unshipped.join("; ")}`,
		);
	}
	if (unclassified.length > 0) {
		fail(
			"packaging",
			`resolvePackageRoot() used as a bare directory outside ROOT_ONLY_RESOLVERS; resolve a literal path or record why the root itself is the resource: ${unclassified.join(
				", ",
			)}`,
		);
	}

	const scannedFiles = typescriptSources(join(root, "src")).filter((absolute) =>
		readFileSync(absolute, "utf8").includes("resolvePackageRoot("),
	);
	if (scannedFiles.length < 10) {
		fail("packaging", `expected the package-root scanner to reach the known call sites, saw ${scannedFiles.length}`);
	}
	const resolved = scannedFiles.flatMap((absolute) =>
		packageRootUses(absolute).joined.filter((use) => use.path !== null),
	);
	if (resolved.length < 10) {
		fail("packaging", `expected literal package-root paths to resolve, saw ${resolved.length}`);
	}

	if (!readRoot("scripts/release/check-release.mjs").includes("release-manifest.json")) {
		fail(
			"packaging",
			"scripts/release/check-release.mjs must read the shared release-manifest.json rather than its own copy",
		);
	}
}
