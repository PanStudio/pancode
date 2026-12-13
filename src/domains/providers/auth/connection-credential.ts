// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ConnectionDescriptor } from "../types/connection-descriptor.js";
import { envKeyCopyRef } from "./api-key.js";
import { connectionCredentialKey, connectionRequiresAuth, type RuntimeAuthMetadata } from "./storage.js";

/** What removing a connection does to the credential it read. */
type ConnectionCredentialPlan =
	| { action: "remove"; key: string }
	| { action: "keep"; key: string; owner: { runtime: string } | { connections: ReadonlyArray<string> } };

function credentialKeyOf(
	connection: ConnectionDescriptor,
	runtimes: ReadonlyArray<RuntimeAuthMetadata>,
): string | null {
	const runtime = runtimes.find((entry) => entry.id === connection.runtime);
	if (runtime) return connectionRequiresAuth(connection, runtime) ? connectionCredentialKey(connection, runtime) : null;
	return connection.auth?.oauthProfile?.trim() || connection.auth?.apiKeyRef?.trim() || null;
}

function ownKeyPlan(
	removed: ConnectionDescriptor,
	remaining: ReadonlyArray<ConnectionDescriptor>,
	runtimes: ReadonlyArray<RuntimeAuthMetadata>,
): ConnectionCredentialPlan | null {
	const key = credentialKeyOf(removed, runtimes);
	if (key === null) return null;
	const runtime = runtimes.find((entry) => (entry.oauthProviderId ?? entry.id) === key || entry.id === key);
	if (runtime) return { action: "keep", key, owner: { runtime: runtime.id } };
	const connections = remaining
		.filter((connection) => connection.id !== removed.id && credentialKeyOf(connection, runtimes) === key)
		.map((connection) => connection.id);
	if (connections.length > 0) return { action: "keep", key, owner: { connections } };
	return { action: "remove", key };
}

function keyVariableOf(connection: ConnectionDescriptor): string | null {
	return connection.auth?.apiKeyEnvVar?.trim() || null;
}

/** The desktop app's stored copy of the key variable the connection names (`env:<VAR>`), while no other connection names it. */
function envCopyPlan(
	removed: ConnectionDescriptor,
	remaining: ReadonlyArray<ConnectionDescriptor>,
): ConnectionCredentialPlan | null {
	const variable = keyVariableOf(removed);
	if (variable === null) return null;
	const key = envKeyCopyRef(variable);
	const connections = remaining
		.filter((connection) => connection.id !== removed.id && keyVariableOf(connection) === variable)
		.map((connection) => connection.id);
	if (connections.length > 0) return { action: "keep", key, owner: { connections } };
	return { action: "remove", key };
}

/**
 * The credentials a removed connection owned go with it: the entry under its own
 * key ref or profile, and the stored copy of the key variable it names. A
 * runtime's own entry, or one another connection still reads, stays, so removing
 * one connection never signs out the runtime or a sibling.
 */
export function planConnectionCredentialRemoval(
	removed: ConnectionDescriptor,
	remaining: ReadonlyArray<ConnectionDescriptor>,
	runtimes: ReadonlyArray<RuntimeAuthMetadata>,
): ConnectionCredentialPlan[] {
	return [ownKeyPlan(removed, remaining, runtimes), envCopyPlan(removed, remaining)].filter(
		(plan): plan is ConnectionCredentialPlan => plan !== null,
	);
}

interface ConnectionCredentialStore {
	isStored(key: string): boolean;
	remove(key: string): void;
	/** Why the last write did not land, or null. */
	damageReason(): string | null;
}

/**
 * Carry out the plans and say what happened to each stored credential, or null
 * when nothing was stored under any key, so the removal line names only real keys.
 */
export function applyConnectionCredentialPlan(
	plans: ReadonlyArray<ConnectionCredentialPlan>,
	store: ConnectionCredentialStore,
): string | null {
	const lines = plans.map((plan) => applyOne(plan, store)).filter((line): line is string => line !== null);
	return lines.length > 0 ? lines.join("; ") : null;
}

function applyOne(plan: ConnectionCredentialPlan, store: ConnectionCredentialStore): string | null {
	if (!store.isStored(plan.key)) return null;
	if (plan.action === "keep") {
		const owner =
			"runtime" in plan.owner
				? `it is the ${plan.owner.runtime} runtime's own key`
				: `${plan.owner.connections.join(", ")} still ${plan.owner.connections.length === 1 ? "uses" : "use"} it`;
		return `kept the stored key ${plan.key}: ${owner}`;
	}
	store.remove(plan.key);
	const damage = store.damageReason();
	if (damage !== null || store.isStored(plan.key)) {
		return `could not remove the stored key ${plan.key}${damage ? `: ${damage}` : ""}`;
	}
	return `removed its stored key ${plan.key}`;
}
