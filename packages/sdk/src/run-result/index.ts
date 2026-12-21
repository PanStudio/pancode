// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Consumer predicate for `pancode run --output-format json|stream-json` result envelopes (schema v3).
 *
 * `answerDelivery` reports terminal text answer delivery only, separate from `completion` (declared through
 * `finish`) and `verify` (settled checks). A plain no-tools reply delivers text (`answerDelivery: "delivered"`)
 * while leaving `completion` undeclared (`state: "unknown"`).
 */

/** Terminal text answer delivery reported on a schema v3 main-agent `run_end` envelope. */
export type RunAnswerDelivery = "delivered" | "truncated" | "none";

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === null || proto === Object.prototype;
}

/**
 * True iff `value` is a schema v3 main-agent `run_end` envelope whose terminal text answer was delivered cleanly:
 * plain object with `type === "run_end"`, `schemaVersion === 3`, `mode === "main"`, `answerDelivery === "delivered"`,
 * `outcome === "succeeded"`, `exitCode === 0`, and an object `result` with nonblank string `result.text`.
 * Returns `false` otherwise, including when `answerDelivery` is absent.
 */
export function isAnswerDelivered(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	if (
		value.type !== "run_end" ||
		value.schemaVersion !== 3 ||
		value.mode !== "main" ||
		value.answerDelivery !== "delivered" ||
		value.outcome !== "succeeded" ||
		value.exitCode !== 0
	) {
		return false;
	}
	if (!isPlainObject(value.result)) return false;
	return typeof value.result.text === "string" && value.result.text.trim().length > 0;
}
