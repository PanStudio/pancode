// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Host-connection and host-resource facts recorded by fleet preflight.
 *
 * Truth here has three states, not two: `false` is a proven negative, `true` a
 * proven positive, and `unknown` an absence of evidence.
 */

/** Explicit tri-state. Unknown is never coerced toward either verdict. */
export type FactState = "true" | "false" | "unknown";

/** Facts one host observed about one connection endpoint. */
export interface HostConnectionFact {
	hostId: string;
	connectionId: string;
	/** The endpoint answered from this host. */
	reachable: FactState;
	/** Successful listing access is distinct from a server answering HTTP. */
	authentication?: FactState;
	httpStatus?: number | null;
	/** The host's runtime can speak this connection's API family. */
	runtimeCompatible: FactState;
	/** The requested wire model is servable by this endpoint. */
	modelAvailable: FactState;
	/** The requested wire model is already resident, so no cold load is needed. */
	modelResident: FactState;
	/** Hash of the probed endpoint; no raw URL enters a durable fact. */
	endpointIdentityHash: string;
	wireModelId: string | null;
	probedAt: string;
	probeDurationMs: number;
}

/** Bounded resource facts a host attested, in the same tri-state discipline. */
export interface HostResourceFact {
	hostId: string;
	labels: ReadonlyArray<string>;
	cpuCount: number | null;
	totalMemoryBytes: number | null;
	gpuCount: number | null;
	vramBytes: number | null;
	observedAt: string;
}
