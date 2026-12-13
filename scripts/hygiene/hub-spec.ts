// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Every hub `SKILL.md` meets the Agent Skills specification and every hub
 * `plugin.json` the Agent Plugins 1.0.0 manifest schema, so a hub pack loads
 * unchanged in any agent that reads them. The skill rules port `skills-ref
 * validate` (github.com/agentskills/agentskills, skills-ref), whose strictyaml
 * parser refuses flow collections, anchors, aliases and tags; the manifest
 * rules port https://agent-plugins.org/schemas/1.0.0/plugin.schema.json.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { isAlias, isCollection, isMap, isScalar, type Node, parseDocument, Scalar, visit } from "yaml";
import { ALL_TOOL_NAMES, isMcpToolName } from "../../src/core/tool-names.js";
import { splitToolList } from "../../src/domains/hub/common-loader.js";
import {
	ALLOWED_SKILL_FRONTMATTER_FIELDS,
	PANCODE_SKILL_METADATA_KEYS,
} from "../../src/domains/hub/skills/skill-metadata.js";
import { PLUGIN_SCHEMA } from "../../src/domains/plugins/discovery.js";
import { collectFiles, fail, root } from "./context.js";

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PLUGIN_NAME = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const PLUGIN_FIELDS = new Set([
	"$schema",
	"name",
	"version",
	"description",
	"author",
	"homepage",
	"repository",
	"license",
	"keywords",
	"extensions",
]);
/** The specification recommends a SKILL.md body under 500 lines; past it is a warning, not a failure. */
const SKILL_BODY_LINE_RECOMMENDATION = 500;
/** A template's directory names its kind; the copy an author makes is named for the skill. */
const TEMPLATE_KIND_DIRECTORIES = new Set(["hub/_authoring/templates/skill"]);
const PANCODE_TOOL_NAMES = new Set<string>(ALL_TOOL_NAMES);

/**
 * Catalog `allowed-tools` and `metadata.pancode-disallowed-tools` must name
 * PanCode tools in canonical lowercase spelling.
 *
 * Not style enforcement. Claude Code reads `allowed-tools` with the opposite
 * meaning: it merges the listed names into `alwaysAllowRules.command`, so a
 * declaration there *grants* pre-approval instead of narrowing, and its rule
 * matching is exact string equality with no case folding. PanCode's lowercase
 * names therefore match no Claude tool and stay inert when a catalog skill is
 * dropped into `.claude/skills`. Spelling one of them `Bash` would silently
 * auto-approve Bash in Claude Code for anyone who installed the skill. See
 * hub/packs/skills/README.md, "Claude Code interop".
 */
export function toolSurfaceErrors(fm: Record<string, unknown>, metadata: Record<string, string>): string[] {
	const errors: string[] = [];
	const surfaces: Array<[string, unknown]> = [
		["allowed-tools", fm["allowed-tools"]],
		["pancode-disallowed-tools", metadata["pancode-disallowed-tools"]],
	];
	for (const [key, value] of surfaces) {
		if (value === undefined) continue;
		if (typeof value !== "string" || value.trim().length === 0 || value.includes(",")) {
			errors.push(`${key} must be one space-separated string`);
			continue;
		}
		for (const entry of splitToolList(value)) {
			// A full MCP capability name (`mcp_<id>__<tool>`) is PanCode's own spelling;
			// Claude Code names MCP tools `mcp__<server>__<tool>`, so it stays inert there.
			if (PANCODE_TOOL_NAMES.has(entry) || isMcpToolName(entry)) continue;
			const canonical = ALL_TOOL_NAMES.find((tool) => tool === entry.toLowerCase());
			errors.push(
				canonical
					? `${key} entry "${entry}" must be spelled "${canonical}"; a capitalized name grants tool approval in Claude Code instead of narrowing`
					: `${key} entry "${entry}" is not a PanCode tool name`,
			);
		}
	}
	return errors;
}

function strictYamlProblems(node: Node): string[] {
	const problems = new Set<string>();
	visit(node, {
		Node(_key, item) {
			if (isAlias(item) || ("anchor" in item && item.anchor)) problems.add("uses a YAML anchor or alias");
			if (isCollection(item) && item.flow)
				problems.add("uses a flow collection ([...] or {...}); write it in block style");
			if ("tag" in item && item.tag) problems.add(`uses an explicit YAML tag (${item.tag})`);
		},
	});
	return [...problems];
}

function stringScalar(node: unknown): node is Scalar<string> {
	return isScalar(node) && typeof node.value === "string";
}

function quotedString(node: unknown): boolean {
	return (
		stringScalar(node) &&
		(node.type === Scalar.QUOTE_DOUBLE ||
			node.type === Scalar.QUOTE_SINGLE ||
			node.type === Scalar.BLOCK_FOLDED ||
			node.type === Scalar.BLOCK_LITERAL)
	);
}

function skillProblems(file: string, warnings: string[]): string[] {
	const raw = readFileSync(file, "utf8");
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw);
	if (!match) return ["must start with YAML frontmatter closed by ---"];
	const text = match[1] ?? "";
	// skills-ref splits the file on the first two `---`, so one inside the frontmatter cuts it short.
	if (text.includes("---")) return ["frontmatter contains ---, which skills-ref reads as its end"];
	const document = parseDocument(text, { uniqueKeys: true });
	if (document.errors.length > 0) return [`invalid YAML: ${document.errors[0]?.message.split("\n")[0]}`];
	const contents = document.contents;
	if (!isMap(contents)) return ["frontmatter must be a YAML mapping"];
	const problems = strictYamlProblems(contents);
	const fields = new Map<string, unknown>();
	for (const pair of contents.items) {
		const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
		fields.set(key, pair.value);
	}
	const unexpected = [...fields.keys()].filter((key) => !ALLOWED_SKILL_FRONTMATTER_FIELDS.has(key));
	if (unexpected.length > 0)
		problems.push(
			`fields ${unexpected.join(", ")} are not Agent Skills fields; PanCode's own go under metadata as pancode-<field> (except top-level disable-model-invocation)`,
		);
	const disableModelInvocation = fields.get("disable-model-invocation");
	if (
		fields.has("disable-model-invocation") &&
		(!isScalar(disableModelInvocation) || typeof disableModelInvocation.value !== "boolean")
	)
		problems.push("disable-model-invocation must be a boolean (true or false)");

	const name = fields.get("name");
	if (!stringScalar(name) || name.value.trim().length === 0) problems.push("name must be a non-empty string");
	else {
		const value = name.value.trim().normalize("NFKC");
		if (value.length > 64) problems.push(`name is ${value.length} characters, over 64`);
		if (!SKILL_NAME.test(value))
			problems.push(`name ${value} must be a-z, 0-9 and single hyphens, neither first nor last`);
		const directory = dirname(relative(root, file));
		if (value !== basename(directory) && !TEMPLATE_KIND_DIRECTORIES.has(directory))
			problems.push(`name ${value} must equal its directory name ${basename(directory)}`);
	}
	const description = fields.get("description");
	if (!stringScalar(description) || description.value.trim().length === 0)
		problems.push("description must be a non-empty string");
	else if (description.value.length > 1024)
		problems.push(`description is ${description.value.length} characters, over 1024`);
	if (
		fields.has("license") &&
		!(stringScalar(fields.get("license")) && String((fields.get("license") as Scalar).value).trim())
	)
		problems.push("license must be a non-empty string");
	const compatibility = fields.get("compatibility");
	if (
		fields.has("compatibility") &&
		(!stringScalar(compatibility) || compatibility.value.trim().length === 0 || compatibility.value.length > 500)
	)
		problems.push("compatibility must be a string of 1 to 500 characters");
	const allowedTools = fields.get("allowed-tools");
	const allowedToolsFm: Record<string, unknown> = fields.has("allowed-tools")
		? { "allowed-tools": stringScalar(allowedTools) ? allowedTools.value : null }
		: {};
	const metadata = fields.get("metadata");
	const metadataValues: Record<string, string> = {};
	if (fields.has("metadata")) {
		if (!isMap(metadata)) problems.push("metadata must be a mapping of string keys to string values");
		else
			for (const pair of metadata.items) {
				if (!stringScalar(pair.key) || pair.key.value.trim().length === 0) {
					problems.push("metadata keys must be non-empty strings");
					continue;
				}
				const key = pair.key.value;
				// Quoted, so every YAML parser reads a string: a plain yes, 1.0 or 2026-12-09 is another type in some.
				if (!quotedString(pair.value)) problems.push(`metadata ${key} must be a quoted string`);
				if (stringScalar(pair.value)) metadataValues[key] = pair.value.value;
				if (key.startsWith("pancode-") && !PANCODE_SKILL_METADATA_KEYS.has(key))
					problems.push(`metadata ${key} is not a key PanCode reads`);
			}
	}
	problems.push(...toolSurfaceErrors(allowedToolsFm, metadataValues));
	const bodyLines = raw.slice(match[0].length).trim().split(/\r?\n/u).length;
	if (bodyLines > SKILL_BODY_LINE_RECOMMENDATION)
		warnings.push(
			`${relative(root, file)}: body is ${bodyLines} lines; the Agent Skills specification recommends under ${SKILL_BODY_LINE_RECOMMENDATION}, with detail in references/`,
		);
	return problems;
}

function pluginProblems(file: string): string[] {
	let manifest: unknown;
	try {
		manifest = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		return [`invalid JSON: ${error instanceof Error ? error.message : String(error)}`];
	}
	if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return ["must be a JSON object"];
	const value = manifest as Record<string, unknown>;
	const problems: string[] = [];
	const unexpected = Object.keys(value).filter((key) => !PLUGIN_FIELDS.has(key));
	if (unexpected.length > 0)
		problems.push(`fields ${unexpected.join(", ")} are not in the Agent Plugins manifest; use extensions["dev.pancode"]`);
	if (value.$schema !== PLUGIN_SCHEMA) problems.push(`$schema must be ${PLUGIN_SCHEMA}`);
	if (typeof value.name !== "string" || value.name.length < 1 || value.name.length > 64 || !PLUGIN_NAME.test(value.name))
		problems.push("name must be 1 to 64 characters of a-z, 0-9, - and ., alphanumeric at both ends, no -- or ..");
	for (const field of ["version", "description", "homepage", "repository", "license"])
		if (value[field] !== undefined && typeof value[field] !== "string") problems.push(`${field} must be a string`);
	const author = value.author;
	if (author !== undefined) {
		if (author === null || typeof author !== "object" || Array.isArray(author)) problems.push("author must be an object");
		else if (
			Object.entries(author).some(([key, field]) => !["name", "email", "url"].includes(key) || typeof field !== "string")
		)
			problems.push("author holds only name, email and url strings");
	}
	if (
		value.keywords !== undefined &&
		(!Array.isArray(value.keywords) || value.keywords.some((word) => typeof word !== "string"))
	)
		problems.push("keywords must be an array of strings");
	const extensions = value.extensions;
	if (
		extensions !== undefined &&
		(extensions === null ||
			typeof extensions !== "object" ||
			Array.isArray(extensions) ||
			Object.values(extensions).some((entry) => entry === null || typeof entry !== "object" || Array.isArray(entry)))
	)
		problems.push("extensions must map each namespace to an object");
	return problems;
}

export function checkHubSpec(): void {
	const hub = join(root, "hub");
	const skip = new Set(["node_modules", ".git"]);
	const warnings: string[] = [];
	for (const file of collectFiles([hub], ["SKILL.md"], skip)
		.filter((path) => basename(path) === "SKILL.md")
		.sort())
		for (const problem of skillProblems(file, warnings)) fail("hub-spec", `${relative(root, file)}: ${problem}`);
	for (const file of collectFiles([hub], ["plugin.json"], skip)
		.filter((path) => basename(path) === "plugin.json")
		.sort())
		for (const problem of pluginProblems(file)) fail("hub-spec", `${relative(root, file)}: ${problem}`);
	for (const warning of warnings) process.stderr.write(`hub-spec warning: ${warning}\n`);
}
