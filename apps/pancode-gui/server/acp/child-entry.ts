// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static } from "typebox";
import type { AcpJob, AcpReadoutsNotification } from "../../contracts/wire.js";
import type { ChildRow } from "./children-file.js";
import type { AcpClient } from "./client.js";
import type { Elicitations } from "./elicitations.js";
import type { Interviews } from "./interviews.js";
import type { Permissions } from "./permissions.js";
import type { SessionWorkers } from "./session-overview.js";
import type { SessionWork } from "./supervisor/occupancy.js";
import type { TurnLife } from "./supervisor/turn-life.js";

export type Entry = {
	id: string;
	cwd: string;
	client: AcpClient;
	row: ChildRow;
	/** What this session's turn is doing. Only `nextTurn` makes a new value. */
	turn: TurnLife;
	/** The admitted turn whose control grant is still being asked for, so its agent has not heard of it. */
	unsent?: string;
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
	/** What holds the session between turns. `occupant` reads it for every operation that needs the session free. */
	work?: SessionWork;
	/** A configuration change is in flight. The agent takes one beside `work`, so it is held apart. */
	configuring?: boolean;
	/** When a request, a turn or a window last touched this child, on the monotonic clock. */
	activeAt: number;
	/** Unknown ownership is not safe to park; reads must not replace a newer queue push. */
	queueEmpty: boolean | null;
	queueVersion: number;
	/** A resume loads a transcript the kept snapshot already holds, so its replay is not projected again. */
	resuming?: boolean;
	/** Retired for idleness: the snapshot stays and reads `parked` once the child is gone. */
	parking?: boolean;
	/** Nobody holds input control. A message that waits keeps waiting until somebody does. */
	unheld?: boolean;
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
