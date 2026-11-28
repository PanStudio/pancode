// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The shared state of one worker channel.
 *
 * attachWorkerChannel builds one scope per spawned worker and hands it to the
 * worker-channel modules. A module reads every value it does not own as
 * `scope.x` at the use site, so a read sees the same value at the same moment
 * the closure it came from did. State that more than one module reads or
 * writes lives here as plain fields; functions owned elsewhere are getters
 * over their owner's own bindings.
 */

import type { ChildProcess } from "node:child_process";
import type { WorkerAttestation } from "../../../lib/worker-wire/protocol.js";
import type { ApprovedWorkerIdentity, WorkerChannelFailure } from "../worker-protocol.js";
import type { WorkerProcessOptions } from "../worker-spawn.js";
import type { LineReader } from "./line-reader.js";

export interface WorkerChannelScope {
	readonly child: ChildProcess;
	readonly opts: WorkerProcessOptions | undefined;
	readonly approved: ApprovedWorkerIdentity;
	settled: boolean;
	abortStarted: boolean;
	closed: boolean;
	leaderExit: { code: number | null; signal: NodeJS.Signals | null } | null;
	finishing: boolean;
	// Bulk-lane pressure. `bulkHeld` pauses stdout and holds the line reader;
	// `bulkDiscarding` drains the pipe without retaining anything once the
	// trail can no longer be complete or nobody reads it.
	bulkHeld: boolean;
	bulkPauses: number;
	bulkDiscarding: boolean;
	bulkOverflowed: boolean;
	announceAccepted: boolean;
	announceFailed: boolean;
	attestation: WorkerAttestation | null;
	attestationGraceTimer: ReturnType<typeof setTimeout> | null;
	channelFailure: WorkerChannelFailure | null;
	isAlive(): boolean;
	appendStderr(chunk: Buffer | string): void;
	stampHeartbeat(): void;
	markEvidenceIncomplete(reason: string): void;
	forceOwnedKill(): void;
	readonly stdoutReader: LineReader;
	readonly abort: () => void;
}
