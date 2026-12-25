// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static } from "typebox";
import type { CommandResult } from "../../contracts/steering.js";
import type { AcpJob, AcpReadoutsNotification } from "../../contracts/wire.js";
import type { ChildRow } from "./children-file.js";
import type { AcpClient } from "./client.js";
import type { Elicitations } from "./elicitations.js";
import type { Interviews } from "./interviews.js";
import type { Permissions } from "./permissions.js";
import type { SessionWorkers } from "./session-overview.js";
import type { TurnLife } from "./supervisor/turn-life.js";

export type Entry = {
	id: string;
	cwd: string;
	client: AcpClient;
	row: ChildRow;
	/** What this session's turn is doing. Only `nextTurn` makes a new value. */
	turn: TurnLife;
	closing: boolean;
	bound: boolean;
	permissions?: Permissions;
	interviews?: Interviews;
	elicitations?: Elicitations;
	eventSequence: number;
	/** The newest readouts frame applied. The sequence is per connection, and each child gets a new entry. */
	readoutsSequence?: number;
	/** A readouts frame that came before the session's id was bound, applied once it is. */
	readoutsEarly?: Static<typeof AcpReadoutsNotification>;
	prompt?: Promise<void>;
	retired?: Promise<void>;
	/**
	 * A branch change in flight. Its replay arrives before its response: a fork's
	 * or a handoff's under the new session's id, which moves this child to that
	 * id, and a switch's under the same id, after the old transcript is cleared.
	 */
	rebase?: { mode: "move"; moved: boolean } | { mode: "switch"; reset: boolean };
	/** A handoff document is being drawn up; a request now would make it describe a moving session. */
	drafting?: boolean;
	/** Context commands run outside the conversation; they still own its context while pending. */
	contextCommand?: Promise<Static<typeof CommandResult>>;
	/** When a request, a turn or a window last touched this child, on the monotonic clock. */
	activeAt: number;
	/** Unknown ownership is not safe to park; reads must not replace a newer queue push. */
	queueEmpty: boolean | null;
	queueVersion: number;
	/** A resume loads a transcript the kept snapshot already holds, so its replay is not projected again. */
	resuming?: boolean;
	/** Retired for idleness: the snapshot stays and reads `parked` once the child is gone. */
	parking?: boolean;
	/** Job changes held back because they only moved a counter or a clock, newest per job, and when each job last published. */
	jobPending?: Map<string, AcpJob>;
	jobPublished?: Map<string, number>;
	jobTimer?: ReturnType<typeof setTimeout>;
	workers?: SessionWorkers;
	/** Frames dropped in the running turn, and the fault classes already reported to the task. */
	droppedFrames?: number;
	frameFaults?: Set<string>;
	/** The newest child stderr, kept only in memory for the crash notice. */
	stderrTail?: string;
	/** The child's transport closed without this server asking. */
	crashed?: boolean;
};
