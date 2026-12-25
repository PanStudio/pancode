// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * `compute` of a tool list, worked out again only for a list that declares other tools. One tool step asks for the size
 * and the signature of the same list a dozen times, and each serializes every schema. A schema is replaced, never
 * edited, so its identity stands for it.
 */
export function onceForTools<T, R>(compute: (tools: ReadonlyArray<T>) => R): (tools: ReadonlyArray<T>) => R {
	let last: { declared: unknown[]; result: R } | undefined;
	return (tools) => {
		const declared = tools.flatMap((tool) => {
			const { name, description, parameters, constrainedSampling } = (tool ?? {}) as Record<string, unknown>;
			return [name, description, parameters, constrainedSampling];
		});
		if (last?.declared.length !== declared.length || !declared.every((part, index) => part === last?.declared[index]))
			last = { declared, result: compute(tools) };
		return last.result;
	};
}
