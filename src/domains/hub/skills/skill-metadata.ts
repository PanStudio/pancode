// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * PanCode's own fields in a SKILL.md. The Agent Skills specification
 * (https://agentskills.io/specification) defines six frontmatter fields and
 * gives a client the `metadata` map, string keys to string values, for
 * anything else. PanCode keeps every field of its own there under a
 * `pancode-` key, so one SKILL.md loads unchanged in every agent that reads
 * skills. `hub/_authoring/templates/skill/README.md` is the authored contract.
 */

/** The frontmatter fields the Agent Skills specification defines; nothing else is spec-pure. */
export const AGENT_SKILL_FIELDS: ReadonlySet<string> = new Set([
	"name",
	"description",
	"license",
	"compatibility",
	"metadata",
	"allowed-tools",
]);

/** Install records and the audit stamp: the pinned hash ignores them, so a copy compares on content. */
export const SKILL_UNHASHED_METADATA_KEYS: ReadonlySet<string> = new Set([
	"pancode-source-url",
	"pancode-audit",
	"pancode-installed-at",
	"pancode-updated-at",
	"pancode-installed-hash",
	"pancode-installed-by",
]);

/** Every `metadata` key PanCode reads; any other `pancode-` key is a misspelling. */
export const PANCODE_SKILL_METADATA_KEYS: ReadonlySet<string> = new Set([
	...SKILL_UNHASHED_METADATA_KEYS,
	"pancode-triggers",
	"pancode-requires",
	"pancode-disable-model-invocation",
	"pancode-disallowed-tools",
	"pancode-model-size",
	"pancode-agents",
	"pancode-provisional",
	"pancode-verified-at",
	"pancode-registry-id",
	"pancode-registry-url",
]);

/** Trigger phrases hold spaces, so one `pancode-triggers` string separates them with this. */
const SKILL_TRIGGER_SEPARATOR = ";";

/**
 * The frontmatter's `metadata` map as strings. The specification maps strings
 * to strings; a number or boolean a YAML parser typed reads back as its text,
 * and a nested value is no metadata at all.
 */
export function skillMetadata(frontmatter: Record<string, unknown>): Record<string, string> {
	const raw = frontmatter.metadata;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
	const metadata: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof value === "string") metadata[key] = value;
		else if (typeof value === "number" || typeof value === "boolean") metadata[key] = String(value);
	}
	return metadata;
}

/** A `pancode-` value, trimmed, or undefined when absent or blank. */
export function metadataField(metadata: Readonly<Record<string, string>>, key: string): string | undefined {
	const value = metadata[key]?.trim();
	return value ? value : undefined;
}

/** A space-separated `pancode-` value as its entries. */
export function metadataWords(metadata: Readonly<Record<string, string>>, key: string): string[] {
	return metadataField(metadata, key)?.split(/\s+/u) ?? [];
}

/** The skill's trigger phrases, in authored order without repeats. */
export function skillTriggers(metadata: Readonly<Record<string, string>>): string[] {
	const phrases = (metadata["pancode-triggers"] ?? "")
		.split(SKILL_TRIGGER_SEPARATOR)
		.map((phrase) => phrase.trim())
		.filter((phrase) => phrase.length > 0);
	return [...new Set(phrases)];
}

/**
 * Whether only the operator may load the skill. A top-level
 * `disable-model-invocation: true` is Claude Code's and Copilot CLI's own field,
 * read so their skills keep it here; a spec-pure skill says it in metadata.
 */
export function skillDisablesModelInvocation(
	frontmatter: Record<string, unknown>,
	metadata: Readonly<Record<string, string>>,
): boolean {
	return (
		frontmatter["disable-model-invocation"] === true ||
		metadataField(metadata, "pancode-disable-model-invocation") === "true"
	);
}
