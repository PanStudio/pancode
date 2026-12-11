// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Runtime ids the image sidecar (`src/tools/vision-sidecar.ts`) can call:
 * OpenAI-compatible `/v1/chat/completions` servers whose URL is the connection
 * URL and whose auth is an optional bearer key from the connection.
 */
export const VISION_SIDECAR_RUNTIME_IDS: ReadonlySet<string> = new Set([
	"llamacpp",
	"litellm",
	"openai-compat",
	"lmstudio",
	"vllm",
	"sglang",
	"lemonade",
]);

/** Whether a connection runtime can serve the `vision` sidecar role. */
export function supportsVisionSidecarRuntime(runtimeId: string): boolean {
	return VISION_SIDECAR_RUNTIME_IDS.has(runtimeId);
}

/** Shared refusal explaining why an incompatible connection cannot serve the `vision` role. */
export function visionSidecarRuntimeRefusal(connectionId: string, runtimeId: string): string {
	return `connection ${connectionId} (${runtimeId}) cannot take images: the vision sidecar needs an OpenAI-compatible connection`;
}

/** One conservative image-input decision for routed capabilities and model transport metadata. */
export function acceptsImageInput(input: {
	vision?: boolean | undefined;
	modelInput?: ReadonlyArray<"text" | "image"> | undefined;
	runtimeId?: string | undefined;
}): boolean {
	// These runtimes receive a text work order through a CLI/SDK bridge. Their
	// underlying model may have vision, but the bridge has no image-block path.
	if (
		input.runtimeId === "claude-code" ||
		input.runtimeId === "claude-sdk" ||
		input.runtimeId === "codex-cli" ||
		input.runtimeId === "pi-cli" ||
		input.runtimeId === "opencode-cli"
	) {
		return false;
	}
	if (input.vision !== undefined) return input.vision === true;
	return input.modelInput?.includes("image") === true;
}
