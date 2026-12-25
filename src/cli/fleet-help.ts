// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { leafUsage } from "./lib/help.js";
import { leaves as fleetLeaves } from "./specs/fleet.js";

function subUsage(path: string): string {
	const usage = leafUsage(fleetLeaves, path);
	return usage.startsWith("fleet ") ? usage.slice("fleet ".length) : usage;
}

export const FLEET_HELP = `pancode fleet <subcommand>

Run repo-owned playbooks on the fleet, and inspect the dispatch status surface.
Author and check playbooks with pancode playbook.

Subcommands:
  ${subUsage("fleet hosts")}
                                manage SSH worker hosts and project verification
  ${subUsage("fleet capacity")}
                                say from cached observations whether a workload would fit; starts nothing
  ${subUsage("fleet land")}        list, preview or land task branches finished runs kept
  ${subUsage("fleet transfer")} copy a file or directory between this machine and a host, or host to
                                host directly with rsync over SSH (<host>:<path>; a bare path is local)
  run <playbook> [task] [--var k=v ...]
                                preflight and execute a playbook; a task argument fills its {{task}}
       [--resume <runId>]        replay a completed prefix from a prior run of the same plan
       [--output-format text|json|stream-json]
                                json prints one fleet_end result document; stream-json prints
                                fleet_started, step_dispatched, step_settled and fleet_end lines
       [--cwd <dir>]             run as if started in <dir>
       [--timeout <duration>]    stop the fleet when the deadline passes and exit 124 (bare number: seconds)
       [--max-cost-usd <usd>]    stop the fleet once settled steps spend this much and exit 4; the cap
                                is the lower of this and the playbook's budgetUsd
       [--route <role=target>]   repeatable: use this route for this run instead of the saved one, for
                                agents, main and helper roles alike; a step's own route wins. --resume
                                does not remember it, so repeat it for the steps that still run
       [--detach]               start the fleet in the background and return once its root is recorded;
                                json prints one fleet_accepted line
  ${subUsage("fleet status")}       show running, retrying, and total dispatch state, and the run ids
                                the totals count
  ${subUsage("fleet list")}
                                list this project's fleet roots, newest first, with each one's state
                                (sealed, ended, running, orphaned) and sealed outcome
  ${subUsage("fleet decisions")}      emit a bounded window of sealed review and compete gate verdicts
  view <runId> [--follow | --json] [--all]
                                read one run's ledger entry, event journal, and run record
  view <fleetRootId> [--json] [--all]
                                list a fleet run's steps and the run id to view for each
  view <ledgerId> --collective [<collectiveId>] [--follow | --json] [--all]
                                read an agentives ledger's collectives, seats and board
  ${subUsage("fleet code-steps")}  list the deterministic code steps one fleet root ran, from the
                                code_step.settled records in the root's run journal
  ${subUsage("fleet events")}
                                print a fleet run's live event journal of hash-chained, unsigned
                                lines; each settled step names the manifest bytes written at that
                                moment, and --follow exits after fleet_sealed
  ${subUsage("fleet verify")}
                                re-verify one run's sealed scope now and print its trust state; a
                                fleet root checks its journal chain, sealed record and step runs;
                                --exit-code exits 0 verified, 1 failed or unavailable, 75 pending
  ${subUsage("fleet admission")}
                                show the dispatch admission gate, deny new execution starts for up
                                to one hour (drain), or reopen it (open)
  ${subUsage("fleet stop")}
                                stop a fleet root: no further step starts and its running steps are canceled,
                                leaving the root resumable with fleet run --resume; a root that already
                                sealed exits 0 with its recorded outcome
  ${subUsage("fleet cancel")}
                                cancel one running worker run, or a whole fleet root as fleet stop does
  ${subUsage("fleet wait")}
                                wait for a fleet root to seal and print its fleet result; exits with the
                                root's exit code, 1 when its owner died unsealed, 75 when --timeout expires

Notes:
  Inspection defaults to this project. Pass --all to inspect machine-wide state.
  status reads the durable run ledger. Rows started by another process show
  heartbeat liveness from the recorded worker pid; per-token live meters are
  only available inside the process that owns the run.
  view is read-only and shares no memory with the orchestrator, so it follows a
  run from a second terminal or over SSH. Its transcript comes from the run
  event journal, written when fleet.history.journal is on (the default). Handed the
  fleet-<hex> root id that run prints, it lists that run's steps instead.
  admission drain preserves running work. Repeat it to renew the one-hour
  expiry; admission open clears it early. The expiry keeps an abandoned drain
  from wedging PanCode.
  cancel asks the process that owns the worker run to abort it and waits up to
  15s for the run to seal canceled; it exits 75 while the request is still
  pending. When the owning process is gone it terminates the orphaned worker's
  process group and settles the ledger row itself.
  stop asks a fleet root's owning process to stop admitting new steps and cancel
  its running steps so the root seals stopped and stays resumable with
  fleet run --resume; it exits 75 while the request is still pending.
  fleet run exits 0 when every required step succeeded and every loop converged,
  1 otherwise, and the signal's code when interrupted. With --output-format it
  exits 141 once the fleet has sealed if stdout's reader went away; the fleet is
  never canceled for that.
`;

/**
 * Leaves whose `--help` answers with their own usage instead of the group help. The other leaves either own their help
 * in their module (view, events, hosts, capacity, land, transfer) or still answer with the group help.
 */
const FLEET_LEAF_HELP: Readonly<Record<string, string>> = {
	admission: `pancode ${leafUsage(fleetLeaves, "fleet admission")}

Show the dispatch admission gate (status, the default), deny new execution starts
for up to one hour (drain), or reopen it (open). drain preserves running work;
repeat it to renew the one-hour expiry.

  --json    print the admission document
`,
	wait: `pancode ${leafUsage(fleetLeaves, "fleet wait")}

Wait for a fleet root to seal and print the fleet result its owner persisted.

  --timeout <duration>  give up after this long (bare number: seconds)
  --json                print the fleet result document

Exit codes: the root's own exit code once it seals, 1 when its owner died
unsealed, 2 usage, 75 when --timeout expires with the fleet still live.
`,
	stop: `pancode ${leafUsage(fleetLeaves, "fleet stop")}

Stop a fleet root so no further step starts and its running steps are canceled.
The stopped root stays resumable with pancode fleet run --resume <fleetRootId>.

  --json           print the stop report
  --reason <text>  record why the fleet root was stopped

A root that already sealed reports its recorded outcome. To cancel one worker
run instead, use pancode fleet cancel <runId>.

Exit codes: 0 sealed (now or already), 75 stop accepted but still settling,
1 the stop failed or nothing matched, 2 usage.
`,
	cancel: `pancode ${leafUsage(fleetLeaves, "fleet cancel")}

Cancel one running worker run, or a whole fleet root, from any terminal.

  --json           print the cancel report
  --reason <text>  record why the run was canceled

A run's owning process aborts it and the command waits up to 15s for it to seal
canceled. When the owner is gone it terminates the orphaned worker's process
group and settles the run itself. A run that already sealed reports its
recorded outcome. Given a fleet root id it does what pancode fleet stop does: no
further step starts and the running steps are canceled.

Exit codes: 0 sealed (now or already), 75 cancel accepted but still settling,
1 the cancel failed or nothing matched, 2 usage.
`,
};

/**
 * Answer the fleet group's own help without loading src/cli/fleet.ts and its domain graph, the way run-help.ts
 * answers `run --help`. src/cli/index.ts asks it before loading fleet.ts: `view` and `events` own their help, so
 * they return null; `admission`, `wait` and `cancel` print their own usage on stdout (exit 0); otherwise `help` or
 * `--help`/`-h` anywhere prints the group help on stdout (exit 0), and no verb prints it on stderr (exit 2). Returns
 * null when the arguments ask for a fleet verb.
 */
export function answerFleetHelp(args: ReadonlyArray<string>): number | null {
	const sub = args[0];
	const asksHelp = args.includes("--help") || args.includes("-h");
	if ((sub === "view" || sub === "events") && asksHelp) return null;
	const leafHelp = sub !== undefined && Object.hasOwn(FLEET_LEAF_HELP, sub) ? FLEET_LEAF_HELP[sub] : undefined;
	if (leafHelp !== undefined && asksHelp) {
		process.stdout.write(leafHelp);
		return 0;
	}
	if (sub === "help" || asksHelp) {
		process.stdout.write(FLEET_HELP);
		return 0;
	}
	if (sub === undefined) {
		process.stderr.write(FLEET_HELP);
		return 2;
	}
	return null;
}
