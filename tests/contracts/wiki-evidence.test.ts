// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { sha256Hex } from "../../src/core/hash.js";
import { inspectWikiPageEvidence, validateWikiPageEvidence } from "../../src/domains/context/wiki/evidence.js";
import { quoteWikiCitations } from "../../src/domains/context/wiki/markdown.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

async function workspace(t: TestContext) {
	const isolated = await isolatePancodeEnv("pancode-wiki-evidence-");
	t.after(isolated.restore);
	const sourceRoot = join(isolated.dir, "repo");
	const outputDir = join(isolated.dir, "wiki");
	mkdirSync(join(sourceRoot, "src"), { recursive: true });
	mkdirSync(outputDir);
	writeFileSync(join(sourceRoot, "src/config.ts"), "export const port = 8080;\n");
	writeFileSync(join(sourceRoot, "src/service.ts"), 'import { port } from "./config.js";\nlisten(port);\n');
	return { sourceRoot, outputDir, pagePath: "service.md" };
}

const header = "---\nsources: [src/config.ts]\n---\n";
const grounded = "The service listens on the configured port in `src/service.ts:2`.";

test("URI examples are not source citations, but a real inline path and line add a dependency", async (t) => {
	const input = await workspace(t);
	const examples = [
		"OLLAMA_API_BASE=http://192.168.1.10:11434",
		"https://example.com/api",
		"SERVICE_URL=https://example.com/config.json",
	];
	const content = `${header}${grounded}\n${examples.map((value) => `Example: \`${value}\`.`).join("\n")}`;
	const evidence = validateWikiPageEvidence({ ...input, content });
	assert.equal(evidence.ok, true, evidence.reasons.join("\n"));
	assert.deepEqual(evidence.dependencies, ["src/config.ts", "src/service.ts"]);
	assert.equal(evidence.invalidInlineCitations, undefined);
});

test("only malformed and unresolved inline citations are quoted after repair, then revalidated on disk", async (t) => {
	const input = await workspace(t);
	const file = join(input.outputDir, input.pagePath);
	const missing = "src/missing_[old].ts:1";
	const malformed = "src/service.ts:2-";
	const invalid = new Set([missing, malformed]);
	const fence = `\n\n\`\`\`text\n\`${missing}\` and \`${malformed}\`\n\`\`\`\n\n`;
	const body = `${grounded}${fence}Try \`${missing}\`, \`${malformed}\` or \`\` ${missing} \`\`.\n`;
	const escaped = '"src/missing\\_\\[old\\].ts:1"';
	const quoted = `${grounded}${fence}Try ${escaped}, "src/service.ts:2-" or ${escaped}.\n`;
	assert.equal(quoteWikiCitations(body, invalid), quoted);

	const content = header + body;
	const before = validateWikiPageEvidence({ ...input, content });
	assert.equal(before.ok, false);
	assert.deepEqual(before.invalidInlineCitations, invalid);
	assert.deepEqual(before.resolvedDependencies, ["src/config.ts", "src/service.ts"]);
	writeFileSync(file, content);
	const draft = inspectWikiPageEvidence(input);
	assert.equal(draft.ok, false);
	assert.deepEqual(draft.invalidInlineCitations, invalid);
	assert.equal(readFileSync(file, "utf8"), content);

	const repaired = inspectWikiPageEvidence({ ...input, quoteInvalidInline: true });
	assert.equal(repaired.ok, true, repaired.reasons.join("\n"));
	assert.equal(readFileSync(file, "utf8"), header + quoted);
	assert.equal(repaired.draftHash, sha256Hex(header + quoted));
	assert.deepEqual(repaired.dependencies, ["src/config.ts", "src/service.ts"]);
	assert.deepEqual(inspectWikiPageEvidence(input), repaired);
});

test("quoting literal examples does not introduce Markdown links, HTML, formatting or table cells", () => {
	const value = 'src/<a&b>|[x]*_~"\\.ts:1';
	const expected = String.raw`See "src/\<a\&b\>\|\[x\]\*\_\~\"\\.ts:1".`;
	assert.equal(quoteWikiCitations(`See \`${value}\`.`, new Set([value])), expected);
});

test("declared evidence, containment failures and out-of-range lines are never demoted to examples", async (t) => {
	const input = await workspace(t);
	const file = join(input.outputDir, input.pagePath);
	for (const content of [
		`---\nsources: [src/missing.ts]\n---\n${grounded} See \`src/missing.ts\`.`,
		`---\ntests: [tests/missing.ts]\n---\n${grounded} See \`tests/missing.ts\`.`,
		`${header}${grounded} See \`/src/missing.ts:1\`.`,
		`${header}${grounded} See \`../src/missing.ts:1\`.`,
		`${header}${grounded} See \`src/service.ts:3\`.`,
	]) {
		writeFileSync(file, content);
		const evidence = inspectWikiPageEvidence({ ...input, quoteInvalidInline: true });
		assert.equal(evidence.ok, false, content);
		assert.equal(evidence.invalidInlineCitations, undefined, content);
		assert.equal(readFileSync(file, "utf8"), content);
	}
});

test("a non-citation failure prevents even otherwise repairable examples from being rewritten", async (t) => {
	const input = await workspace(t);
	const file = join(input.outputDir, input.pagePath);
	const example = "See `src/missing.ts:1`.";
	for (const content of [
		`---\nsources: [src/config.ts]\ncoverage_gaps: [Unchecked startup]\n---\n${grounded} ${example}`,
		`---\nsources: src/config.ts\n---\n${grounded} ${example}`,
		// Without frontmatter or any valid inline source, quoting would leave no evidence at all.
		example,
	]) {
		writeFileSync(file, content);
		const evidence = inspectWikiPageEvidence({ ...input, quoteInvalidInline: true });
		assert.equal(evidence.ok, false, content);
		assert.equal(evidence.allReasons?.length, 2, content);
		assert.ok(evidence.allReasons?.some((reason) => reason.includes("src/missing.ts:1")));
		assert.equal(evidence.invalidInlineCitations, undefined);
		assert.equal(readFileSync(file, "utf8"), content);
	}
});
