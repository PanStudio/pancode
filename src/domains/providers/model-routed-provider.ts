// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Model routers that route every model to its own backend deployment. Behind one of
 * these the scheduler that owns a request's slot is that model's backend, not
 * the router URL: live, the main agent streaming one model on one backend through the
 * same `litellm` connection marked memory's model on another backend busy and dropped 12 of
 * its steps per run. A generic protocol endpoint (`openai-compat`) is often a
 * single local server that answers any model name, so it keeps one key.
 *
 * A router's URL also cannot establish the selected model's locality, even on
 * a private network (#429).
 */
const MODEL_ROUTED_RUNTIMES: ReadonlySet<string> = new Set(["litellm", "openrouter"]);

export function isModelRoutedRuntime(runtimeId: string): boolean {
	return MODEL_ROUTED_RUNTIMES.has(runtimeId);
}
