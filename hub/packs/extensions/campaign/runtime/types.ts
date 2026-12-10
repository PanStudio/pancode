import type { ExtensionRunDigest } from "pancode/sdk/extension";

/**
 * 2: entries repeat (`repetition`), and each carries the run's `completion` and `verification` from its run_end.
 * 3: each entry carries its hidden `grade` (`--grader`), the `context` facts folded from its session journals, and the
 * campaign's `arm`.
 */
export const CAMPAIGN_SCHEMA_VERSION = 3;

/** One roster entry: the connection, model and thinking level one run uses, and the label naming its row and directory. */
export interface RosterEntry {
	connection: string;
	model: string;
	thinking: string | null;
	/** Optional route set forwarded as `--routes <set>`; overrides the campaign's `--routes` for this entry. */
	routeSet?: string;
	label: string;
}

export interface CampaignProbe {
	extension: string;
	command: string;
}

export type CampaignAutonomy = "default" | "yolo";

/**
 * How an entry's run ended: `completed` exited 0, `unscripted` stopped on a question the answers file did not
 * script, `timed-out` hit `--timeout`, `failed` exited otherwise, `canceled` was stopped by the operator or never
 * started, and `error` could not be set up or launched.
 */
export type CampaignEntryStatus = "completed" | "unscripted" | "timed-out" | "failed" | "canceled" | "error";

export interface CampaignProbeResult {
	extension: string;
	command: string;
	exitCode: number | null;
	/** The command's text result, clipped. */
	text: string | null;
	data: unknown;
	error: string | null;
}

/** The completion the run's host sealed (its run_end `completion`): the agent's `finish` claim and the assessment. */
export interface CampaignEntryCompletion {
	/** Null when the agent declared nothing through `finish`. */
	claimed: "done" | "partly_done" | "not_done" | null;
	assessed: "done" | "partly_done" | "not_done" | "unknown";
	/** The open obligations that lowered the claim, such as `failed_check` or `unvalidated_mutation`. */
	facts: string[];
}

/** The host's verdict on the run from its run_end: outcome, cause codes and the `--verify` checks' states. */
export interface CampaignEntryVerification {
	outcome: string;
	outcomeDetail: string | null;
	causes: string[];
	checks: Array<{ command: string; status: string }>;
}

/** One hidden check's verdict, as the verify service judged it in the entry's project copy after the run. */
export interface CampaignGradeCheck {
	id: string;
	/** `succeeded` when the check ran to a verdict; `failed`, `timed-out`, `unavailable` and the like when it did not. */
	execution: string;
	/** `passed` or `failed` for a check with its own verdict, `exit-code` when its exit code decides; null when none. */
	validation: string | null;
	exitCode: number | null;
	durationMs: number;
	/** The verdict: `validation` is `passed`, or it is `exit-code` and the check exited 0. */
	passed: boolean;
}

/** The `--grader` verdict: every check its catalog declares, run after the agent finished, and how many passed. */
export interface CampaignGrade {
	checks: CampaignGradeCheck[];
	passed: number;
	total: number;
	/** Why grading could not run (an unreadable catalog, a copy that failed); the checks then are empty. */
	error: string | null;
}

/** Per prune stage: how often it ran, the tokens it removed and its triggers (`auto`, `overflow`, ...). */
export interface CampaignPruneFacts {
	count: number;
	tokensRemoved: number;
	triggers: Record<string, number>;
}

/** What the context engine did across every session journal an entry's run wrote (main session and workers). */
export interface CampaignContextFacts {
	sessions: number;
	/** Model calls settled. */
	calls: number;
	/** The last effective window a context snapshot reported; null when none did. */
	window: number | null;
	/** The largest estimated context a snapshot reported. */
	peakContextTokens: number | null;
	/** The largest prompt a provider measured: a call's total less its output. */
	peakPromptTokens: number | null;
	folds: { count: number; byCheckpoint: Record<string, number>; tokensRemoved: number };
	pruned: Record<string, CampaignPruneFacts>;
	/** Compaction outcomes (`committed`, `failed`, ...) and their counts. */
	compactions: Record<string, number>;
	cache: {
		verdicts: Record<string, number>;
		coldReasons: Record<string, number>;
		cacheReadTokens: number;
		rePrefilledTokens: number;
	};
}

export interface CampaignUnscriptedQuestion {
	/** Question kind: `extension-interview` when a checkpoint id was named, else `ask-user`. */
	kind: "extension-interview" | "ask-user";
	header?: string;
	checkpoint?: string;
	question?: string;
	reason: string;
}

export interface CampaignScriptedAnswer {
	rule: string;
	header?: string;
	question?: string;
	answer?: string;
	file?: string;
	unused?: true;
}

export interface CampaignEntryResult {
	schemaVersion: number;
	/** The campaign's `--arm`; null without one. */
	arm: string | null;
	/** The entry's roster position, from 0. */
	index: number;
	/** Which pass over the roster this run is, from 0. */
	repetition: number;
	label: string;
	connection: string;
	model: string;
	thinking: string | null;
	/** The `--routes` name this entry ran with; absent when none was given. */
	routeSet?: string;
	status: CampaignEntryStatus;
	exitCode: number | null;
	startedAt: string | null;
	/** Wall time of the run, from its start to its end; reported, never a pass criterion. */
	wallMs: number | null;
	dir: string;
	metrics: ExtensionRunDigest;
	/** Null when the run wrote no run_end, or one without a completion. */
	completion: CampaignEntryCompletion | null;
	/** Null when the run wrote no run_end. */
	verification: CampaignEntryVerification | null;
	/** Null without `--grader`, or when the run never started. */
	grade: CampaignGrade | null;
	/** Null when the run's home holds no session journal. */
	context: CampaignContextFacts | null;
	desk: CampaignProbeResult | null;
	/** Details of the question that ended an `unscripted` entry; absent otherwise. */
	unscripted?: CampaignUnscriptedQuestion;
	scriptedAnswers?: CampaignScriptedAnswer[];
	error: string | null;
}

export interface CampaignResult {
	schemaVersion: number;
	fixture: string;
	answers: string;
	prompt: string;
	out: string;
	/** Each entry's run timeout: `--timeout`, else the longest the runs service allows. */
	timeoutSeconds: number;
	repeat: number;
	autonomy: CampaignAutonomy;
	/** The `--grader` directory; null without one. */
	grader: string | null;
	/** The `--arm` label naming the configuration this campaign ran under; null without one. */
	arm: string | null;
	/** The campaign-level `--routes` name; absent when none was given. */
	routeSet?: string;
	startedAt: string;
	completedAt: string;
	canceled: boolean;
	entries: CampaignEntryResult[];
}

/** What `campaign run` runs, its inputs checked and read. */
export interface CampaignInput {
	/** The seeded project every entry starts from; it is copied, never written. */
	fixture: string;
	roster: ReadonlyArray<RosterEntry>;
	/** The `run --answers` file, by name, as the document reports it. */
	answersFile: string;
	/** Its text, already checked by the runs service. */
	answers: string;
	prompt: string;
	/** Absent or empty; every entry's project copy, home, logs and entry.json land under it. */
	out: string;
	repeat: number;
	timeoutSeconds: number;
	autonomy: CampaignAutonomy;
	probe: CampaignProbe | null;
	/** Hidden files and a `.pancode/verifiers.yaml`, copied over each entry's project after its run and judged there. */
	grader: string | null;
	/**
	 * A label for the configuration the whole campaign ran under (an ablation arm), echoed into every entry and the
	 * summary; the arm itself lives in the settings of the home the campaign was started from.
	 */
	arm: string | null;
	/** Optional route set forwarded as `--routes <set>` to every entry unless the roster entry overrides it. */
	routeSet?: string;
}

/** A digest with nothing in it: an entry whose run never started, or whose digest could not be read. */
export function emptyDigest(): ExtensionRunDigest {
	return {
		sessionId: null,
		gates: { reached: [], interviews: 0, answered: 0, unscripted: 0, unanswered: 0 },
		refusals: { hookBlocks: 0, toolRefusals: 0 },
		loopGuardBlocks: 0,
		tokens: null,
	};
}
