// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { Tool } from "@earendil-works/pi-ai";
import {
	createInitialSystemMessage,
	getCurrentTools,
	getToolStateChanges,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import type { AgentMessage, AgentTool } from "./types.js";

interface DeclaredForm {
	source: Pick<Tool, "name" | "description" | "parameters" | "constrainedSampling">;
	declaration: Tool;
	json: string;
}

const declaredForms = new WeakMap<Tool, DeclaredForm>();

/**
 * A tool's declaration, made once. Pi's `toToolDeclaration` round-trips the schema through JSON, and one tool step asks
 * for every tool's declaration half a dozen times. A schema is replaced, never edited, so its identity stands for it.
 */
function declaredForm(tool: Tool): DeclaredForm {
	const { name, description, parameters, constrainedSampling } = tool;
	const known = declaredForms.get(tool);
	if (
		known?.source.name === name &&
		known.source.description === description &&
		known.source.parameters === parameters &&
		known.source.constrainedSampling === constrainedSampling
	)
		return known;
	const declaration = toToolDeclaration(tool);
	const form = {
		source: { name, description, parameters, constrainedSampling } as Tool,
		declaration,
		json: JSON.stringify(declaration),
	};
	declaredForms.set(tool, form);
	declaredForms.set(declaration, { ...form, source: { ...declaration } });
	return form;
}

/** The tool without what only PanCode runs or shows; the same object for the same tool. */
export function toolDeclaration(tool: Tool): Tool {
	return declaredForm(tool).declaration;
}

/** Pi's tool diff, which compares every schema's JSON only when the two sets do not declare the same tools in order. */
export function toolStateChanges(
	previous: ReadonlyArray<Tool>,
	current: ReadonlyArray<Tool>,
): ReturnType<typeof getToolStateChanges> {
	const same = (tool: Tool, index: number) => declaredForm(tool).json === declaredForm(current[index] as Tool).json;
	if (previous.length === current.length && previous.every(same)) return { toolsAdded: [], toolsRemoved: [] };
	return getToolStateChanges([...previous], current.map(toolDeclaration));
}

/**
 * `messages` as the agent's next request would carry them: the initial system message when the list has none, and
 * the declaration diff Pi appends before a request when the live tool set moved. Executable tools are never cloned.
 */
export function withLiveToolDeclarations(
	messages: AgentMessage[],
	systemPrompt: string,
	tools: ReadonlyArray<AgentTool>,
): AgentMessage[] {
	if (messages[0]?.role !== "system") {
		const initial = createInitialSystemMessage(systemPrompt, tools.map(toolDeclaration));
		if (initial) messages.unshift(initial);
	}
	const changes = toolStateChanges(getCurrentTools(messages), tools);
	if (changes.toolsAdded.length || changes.toolsRemoved.length) {
		messages.push({
			role: "system",
			content: "",
			timestamp: Date.now(),
			...(changes.toolsAdded.length ? { toolsAdded: changes.toolsAdded } : {}),
			...(changes.toolsRemoved.length ? { toolsRemoved: changes.toolsRemoved } : {}),
		});
	}
	return messages;
}
