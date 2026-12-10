// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Runtime id the image sidecar supports (`src/tools/vision-sidecar.ts`). */
export const VISION_SIDECAR_RUNTIME_ID = "llamacpp";

/** Whether a connection runtime can serve the `vision` sidecar role. */
export function supportsVisionSidecarRuntime(runtimeId: string): boolean {
	return runtimeId === VISION_SIDECAR_RUNTIME_ID;
}

/** Shared refusal explaining why a non-llama.cpp connection cannot serve the `vision` role. */
export function visionSidecarRuntimeRefusal(connectionId: string, runtimeId: string): string {
	return `connection ${connectionId} (${runtimeId}) cannot take images: the vision sidecar needs a llama.cpp connection`;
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
