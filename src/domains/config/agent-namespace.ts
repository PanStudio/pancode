// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { RESERVED_ROUTE_NAMES } from "../../core/routes.js";

/** Native recipes and ACP delegation agents share the operator-facing id namespace and may not take reserved route names. */
export function assertAgentIdNamespace(
	nativeRecipes: ReadonlyArray<{ id: string }>,
	acpDelegates: ReadonlyArray<{ id: string }>,
): void {
	const reservedNative = nativeRecipes.find((recipe) => RESERVED_ROUTE_NAMES.has(recipe.id));
	if (reservedNative !== undefined) {
		throw new Error(`agent id '${reservedNative.id}' is a reserved route name`);
	}
	const reservedDelegate = acpDelegates.find((delegate) => RESERVED_ROUTE_NAMES.has(delegate.id));
	if (reservedDelegate !== undefined) {
		throw new Error(`agent id '${reservedDelegate.id}' is a reserved route name`);
	}
	const native = new Set(nativeRecipes.map((recipe) => recipe.id));
	const collision = acpDelegates.find((delegate) => native.has(delegate.id));
	if (collision !== undefined) {
		throw new Error(
			`agent id collision: native recipe '${collision.id}' and ACP delegation agent '${collision.id}' share one namespace`,
		);
	}
}
