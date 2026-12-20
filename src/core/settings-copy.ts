// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The operator copy for settings, one entry per leaf path of `settings-schema.ts` (plus the few rows that are not a
 * path). It stays out of the schema module so this text never enters the worker or the `readSettings` closure; a
 * typo or a removed leaf here is a compile error.
 */

import type { SettingsLeafPath } from "./settings-schema.js";

/** Settings Center rows that are not a settings path but still carry copy. */
export type SettingsCopyRowId = "safetyNet" | "connections[].data";

export interface SettingCopy {
	label: string;
	description: string;
	/** Longer guidance shown beneath the description when there is room. */
	help?: string;
	/** Per-value meaning, surfaced for the current value of a choice. */
	values?: Readonly<Record<string, string>>;
	/** What the guided /settings row says where it fronts a raw collection with copy of its own. */
	row?: { label: string; description: string };
}

export const SETTINGS_COPY: Readonly<Partial<Record<SettingsLeafPath | SettingsCopyRowId, SettingCopy>>> = {
	connections: {
		label: "Configured connections",
		description: "Inference connections available for chat and workers. Add one with `pancode configure`.",
	},
	funding: {
		label: "Funding pools",
		description:
			"Optional user-owned fees, grants, payers and electricity facts for reports. Never grants spending authority.",
	},
	routes: {
		label: "Routes",
		description:
			'Map of roles and groups (main, side, memory, compaction, judge, triage, title, vision, decide, embed, agents, agents.fast, agents.balanced, agents.deep, agent ids, use, task.<job>) to targets "connection/model[:thinking]", target lists, "off", or { to, host, order }.',
	},
	routeSets: {
		label: "Route sets",
		description:
			"Named route tables activated via routes.use or --routes. Each set accepts an optional description but not use.",
	},
	"chat.modelPicker.cycleSet": {
		label: "Models in quick switch",
		description: "Models the quick-switch key cycles through.",
		help: "Choose connections or specific models. The model switch shortcut cycles through this list.",
	},
	"chat.modelPicker.favorites": {
		label: "Pinned favorites",
		description: "Connections and models pinned in the model picker.",
	},
	"chat.modelPicker.recentLimit": {
		label: "Recent models kept",
		description: "How many recently used models /model remembers.",
		values: { "*": "keep up to {value} recent models in /model" },
	},
	"chat.maxOutputTokens": {
		label: "Maximum answer length",
		description: "Limit how long one answer can be. Choose Model limit to let each model use its full answer length.",
		help:
			"Clamped down to each model's max-output cap and the remaining context window. Set 0 to use per-model caps only.",
		values: { "0": "let each model use its full reply length", "*": "cap each reply at {value} tokens" },
	},
	"chat.prewarm": {
		label: "Prompt pre-warm",
		description: "Send the next turn's known prefix ahead of time so a local server has already prefilled it.",
		help:
			"For a supported local connection, prepare the next prompt when a session starts, resumes, or finishes summarizing. It does not run during an active turn.",
		values: {
			true: "prepare the next prompt on supported local connections",
			false: "wait until you send the next message before preparing it",
		},
	},
	"chat.cacheKeepalive": {
		label: "Keep prompt cache warm",
		description:
			"While a turn waits on its own tools, such as an attached dispatch, refresh a hosted provider's prompt cache shortly before it expires when that is expected to save more than it costs. Applies to Anthropic, OpenAI and Codex routes.",
		values: {
			true: "refresh the prompt cache while waiting on tools",
			false: "do not refresh the prompt cache while waiting",
		},
	},
	"chat.loopsUntilStopped": {
		label: "Loops run until canceled",
		description:
			"A /loop or job created without --count or --for keeps running until you run /loop cancel, or its --until condition matches. The cost ceiling and loop guard still apply.",
		values: {
			true: "keep open-ended loops running until canceled or finished",
			false: "stop open-ended loops after 5 runs by default",
		},
	},
	"chat.replyLanguage": {
		label: "Reply language",
		description:
			"Choose the language for replies, or let PanCode match the language you write in. Code, commands and file names stay unchanged.",
		values: { "": "match the language you write in", "*": "reply in {value}; keep code and commands unchanged" },
	},
	"chat.retry.enabled": {
		label: "Retry transient errors",
		description: "Automatically retry a chat turn after a transient provider error.",
		values: {
			true: "retry transient provider errors automatically",
			false: "surface transient errors immediately without retrying",
		},
	},
	"chat.retry.maxRetries": {
		label: "Max retries",
		description: "Retry attempts after the initial failure.",
		values: {
			"0": "no automatic retries after an error",
			"1": "retry once after an error",
			"*": "retry up to {value} times after an error",
		},
	},
	"chat.retry.baseDelayMs": {
		label: "Wait before first retry",
		description: "Initial retry delay in milliseconds.",
		values: { "*": "wait {value} before retrying, doubling each try" },
	},
	"chat.retry.maxDelayMs": {
		label: "Longest retry wait",
		description: "Maximum retry delay in milliseconds.",
		values: { "*": "wait at most {value} between retries" },
	},
	"chat.retry.streamStallMs": {
		label: "Wait for a stalled reply",
		description: "How long PanCode waits when a model stops sending text mid-answer.",
		help:
			"The timer resets whenever text arrives. If it expires, PanCode can retry according to the retry settings above.",
		values: {
			"0": "never give up on a silent reply",
			"*": "give up on a reply that is silent for {value}, then retry",
		},
	},
	"chat.retry.firstTokenStallMs": {
		label: "Wait for reply to start",
		description: "How long PanCode waits for a model to start its answer.",
		help:
			"Time allowed before the first text arrives from a local or self-hosted endpoint, which may need to load a model first. Hosted services use the mid-stream wait. Choose 0 to wait indefinitely on every route.",
		values: { "0": "wait forever for a reply to start", "*": "wait up to {value} for a local reply to start" },
	},
	"chat.steering.triage.enabled": {
		label: "Steering triage",
		description:
			"Experimental. Once messages queued during a run settle, a side model reads them: an unrelated task waits for the end of the turn and a confident stop may interrupt the run. Off, every queued message lands where your key put it.",
		values: {
			true: "sort queued messages and detect stop requests automatically",
			false: "deliver queued messages in the order you sent them",
		},
	},
	"chat.steering.triage.minQueued": {
		label: "Steering triage queue size",
		description: "Queued messages that start a triage round. Fewer are delivered as queued without a round.",
		values: {
			"1": "sort queued messages as soon as 1 is waiting",
			"*": "sort queued messages once {value} are waiting",
		},
	},
	"chat.steering.triage.timeoutMs": {
		label: "Steering triage timeout",
		description: "Milliseconds a triage round may take before its answer is dropped and the queue stays as you left it.",
		values: { "*": "stop sorting queued messages after {value} and keep order" },
	},
	"chat.steering.triage.autoInterrupt": {
		label: "Steering triage may interrupt",
		description:
			"Let a confident stop reading cancel the run and deliver that message now. Off, it is only marked as urgent in the queue panel.",
		values: {
			true: "stop the current run when a message asks to stop",
			false: "mark stop messages as urgent without stopping the run",
		},
	},
	"fleet.rosters": {
		label: "Fleet rosters",
		description:
			"Named teams of worker routes used by council and fleet runs. Edit the JSON object; each roster names its members.",
	},
	"fleet.hosts": {
		label: "Remote worker hosts",
		description:
			"A host is a machine PanCode can run workers on. Edit the JSON list of host details; adding one does not change the default model.",
	},
	"fleet.permissions.mode": {
		label: "When a worker asks permission",
		description:
			"Choose whether the safety judge reviews a worker's blocked tool, or the worker skips it, stops, or asks you to approve it.",
		help:
			"Safety judge reviews the call against your own messages while PanCode runs at default; it runs on an allow and is denied on a block or when the judge gives no verdict. Deny the tool lets the worker continue without it. Stop the worker ends the run. Ask me waits for your answer, then uses the fallback choice if time runs out.",
		values: {
			deny: "skip the blocked tool and let the worker continue",
			fail: "stop the worker and report that permission was needed",
			escalate: "ask you, or use the fallback if time runs out",
			judge: "safety judge reviews it; a block, no verdict, or judge off denies it",
			main: "let the main chat decide in YOLO, else ask you",
		},
	},
	"fleet.permissions.escalation.timeoutMs": {
		label: "Time to answer a worker",
		description: "How long PanCode waits for your answer when a worker asks permission.",
		help:
			"Used only when workers ask you. A key on the card holds it for up to 15 minutes. In sessions with nobody available to answer, the fallback applies. Enter at least 1 millisecond.",
		values: { "*": "wait {value} for your answer, then use the fallback" },
	},
	"fleet.permissions.escalation.fallback": {
		label: "If you do not answer",
		description: "What the worker does if you do not answer in time.",
		help: "Deny the tool lets the worker continue without it. Stop the worker ends the run.",
		values: {
			deny: "the worker skips the blocked tool and continues",
			fail: "the worker stops and reports that permission was needed",
		},
	},
	"fleet.concurrency": {
		label: "Workers at once",
		description: "Maximum number of workers running at the same time.",
		help:
			"Automatic chooses a limit from available CPU and memory, up to eight workers. Choose a number to set a fixed limit.",
		values: {
			auto: "pick a limit from CPU and memory, up to 16",
			"1": "run 1 worker at a time",
			"*": "run up to {value} workers at once",
		},
	},
	"fleet.staggerSharedPrefix": {
		label: "Stagger shared-prefix workers",
		description:
			"On by default; workers that share a prompt prefix start after the leader streams (at most 15 s), so they reuse its cache.",
		values: {
			true: "stagger similar workers briefly so they share the cache",
			false: "start all workers right away without waiting",
		},
	},
	"fleet.keepPeerInstructionFiles": {
		label: "Peers that keep their own instruction files",
		description:
			"Runtime ids (codex-cli, pi-cli, opencode-cli) of delegated harnesses that read their own repository instruction files unchanged, with the rules PanCode compiled for the run beside them. Others read the compiled rules in place of their files; claude-code always reads its own beside them.",
	},
	"fleet.worktrees.root": {
		label: "Where task copies live",
		description:
			"Choose disk for the normal location, memory for temporary RAM storage, automatic to prefer memory when available, or enter an absolute directory you control.",
		values: {
			disk: "store task copies on disk inside the project",
			auto: "use memory for task copies when available, else disk",
			tmpfs: "store task copies in temporary memory instead of disk",
			"*": "store task copies in {value}",
		},
	},
	"fleet.retry.maxRetries": {
		label: "Fleet retries",
		description: "Automatic retries for a retryable worker outcome.",
		values: {
			"0": "do not retry failed workers automatically",
			"1": "retry a failed worker once",
			"*": "retry a failed worker up to {value} times",
		},
	},
	"fleet.retry.routeCooldownMs": {
		label: "Wait after a route fails",
		description: "How long a failing connection, runtime, and model route is skipped before it is tried again.",
		help:
			"After repeated failures, PanCode waits before trying the same connection and model again. A successful run clears the wait. Choose 0 to disable it.",
		values: { "0": "keep retrying a failing model with no pause", "*": "stop using a failing model for {value}" },
	},
	"fleet.retry.breakerThreshold": {
		label: "Failures before cooldown",
		description:
			"Consecutive route failures before PanCode temporarily stops sending work to that route. A healthy request clears the failure count.",
		values: { "1": "pause a model after 1 failure", "*": "pause a model after {value} failures in a row" },
	},
	"fleet.limits.toolCallsPerRun": {
		label: "Tools per worker run",
		description: "Maximum tool uses one worker may make during its run.",
		help: "Only tools that actually ran count. A worker's own smaller limit still applies. Whole number of at least 1.",
		values: { "*": "allow up to {value} tool calls per worker run" },
	},
	"fleet.limits.runTimeoutMs": {
		label: "Worker run time",
		description:
			"Milliseconds one dispatched worker run may take, time queued for a slot included. At 85% it is told to hand back its report; at the limit it stops as timed out. A recipe or a dispatch's timeout_ms can only lower it.",
		values: { "*": "stop a worker run after {value}" },
	},
	"fleet.limits.internalRunTimeoutMs": {
		label: "Maximum internal run time",
		description: "Maximum time for one internal worker run.",
		help:
			"Ends an internal worker run that never finishes, including the wiki writer and first project Scout. Enter at least 1 millisecond.",
		values: { "*": "stop an internal helper run after {value}" },
	},
	"fleet.history.maxRuns": {
		label: "Past runs to keep",
		description: "How many finished worker runs remain in local history.",
		help: "When history fills, the oldest run and its event log are removed. Whole number of at least 1.",
		values: { "*": "keep up to {value} finished worker runs in history" },
	},
	"fleet.history.journal": {
		label: "Run event journal",
		description: "Save worker activity so you can inspect finished runs later.",
		values: {
			true: "save full worker logs to inspect later",
			false: "keep only short summaries of finished worker runs",
		},
	},
	"context.toolResultMaxBytes": {
		label: "Maximum tool result size",
		description:
			"Maximum final model bytes for one tool result, including headers, notices and framing, through background shell collection and single gateway calls.",
		help:
			"At least 4 KB. Tighter per-tool, source, media or Tool output per turn limits still apply; oversize retained text spills to scratch when the tool offloads.",
		values: { "*": "cap each tool result's model payload at {value}" },
	},
	"context.workingSet.enabled": {
		label: "Clear old tool output",
		description: "Free space by setting aside stale tool output before summarizing the conversation.",
		help:
			"Old tool output is set aside without changing chat history. When off, PanCode waits until it needs to summarize the conversation.",
		values: {
			true: "set old tool output aside before summarizing the conversation",
			false: "keep tool output until the conversation needs a summary",
		},
	},
	"context.workingSet.policy": {
		label: "How old output is chosen",
		description: "Choose how PanCode finds old tool output to set aside.",
		help:
			"Current structure also protects output the model returned to twice. Classic structure uses the older selection rule. Age only clears the oldest eligible output first.",
		values: {
			"structural-v1": "choose output based on where it appears in the conversation",
			"structural-v2": "also keep output that the model returned to more than once",
			"age-horizon": "choose the oldest eligible output first",
		},
	},
	"context.workingSet.profile": {
		label: "What to keep in context",
		description: "Keep extra outputs that matter for the current kind of work.",
		help:
			"Data analysis keeps recent numeric command output. Web design keeps recently read stylesheets and components. Default adds no special protection.",
		values: {
			default: "keep only PanCode's essential context",
			"data-analysis": "also keep three recent command outputs with numbers",
			"web-design": "also keep recently read stylesheets and components",
		},
	},
	"context.workingSet.target": {
		label: "Context level after cleanup",
		description: "How full the context should be after PanCode clears old output.",
		help:
			"Choose a percentage below the summarize threshold. PanCode keeps clearing eligible output until context use falls to this level.",
		values: { "*": "clear old output until context drops to {value}" },
	},
	"context.workingSet.protectLastTurns": {
		label: "Recent turns to keep",
		description: "Keep tool output from this many recent user turns.",
		help: "Counted in user turns. Whole number of at least 1 · default: 6.",
		values: { "*": "keep tool output from the last {value} user turns" },
	},
	"context.workingSet.protectLastSteps": {
		label: "Recent steps to keep",
		description: "Keep tool output from this many recent assistant steps.",
		help:
			"Counted in assistant steps inside the turn window, so a long agentic turn stays evictable. Whole number of at least 1 · default: 8.",
		values: { "*": "keep tool output from the last {value} reply steps" },
	},
	"context.workingSet.minEvictableTokens": {
		label: "Smallest output to clear",
		description: "Results below this token estimate stay; the marker would cost more than it saves.",
		help: "Smaller outputs stay in context because replacing them saves little space. Choose 0 to allow every size.",
		values: { "0": "allow clearing tool output of any size", "*": "keep tool outputs smaller than {value} tokens" },
	},
	"context.workingSet.rearmFraction": {
		label: "Wait before clearing again",
		description: "Wait for context use to grow by this much before clearing old output again.",
		help:
			"PanCode waits for context use to grow by this percentage after clearing output. Choose 0 to allow another cleanup immediately.",
		values: {
			"0": "allow another cleanup right away",
			"*": "wait for context to grow {value} before cleaning again",
		},
	},
	"context.compaction.auto": {
		label: "Summarize automatically",
		description: "Summarize older context automatically before the conversation fills up.",
		values: {
			true: "compact automatically before a turn crosses the threshold",
			false: "context is only compacted when you run /context compact",
		},
	},
	"context.compaction.threshold": {
		label: "When to summarize",
		description: "How full the model's context can get before PanCode summarizes older content.",
		help:
			"Choose how full the model's context may get. A higher percentage keeps more history but leaves less room for the next answer.",
		values: { "*": "summarize older chat when context reaches {value}" },
	},
	"context.compaction.maxTokens": {
		label: "Context token ceiling",
		description: "Input token ceiling used to trigger context cleanup independently of the model's window.",
		help:
			"Whole number of at least 1 · default: 400000 tokens. A lower ceiling limits input cost by triggering cleanup sooner, even when the model has a larger context window.",
		values: { "*": "summarize older chat once input nears {value} tokens" },
	},
	"context.compaction.provider": {
		label: "Provider compaction",
		description:
			"Use private native checkpoints on compatible Codex routes. Off uses portable PanCode summaries; switching routes generates a portable summary from the retained history.",
		values: {
			off: "always use PanCode's own portable summaries",
			native: "use Codex checkpoints on Codex, PanCode summaries elsewhere",
		},
	},
	"context.compaction.systemPrompt": {
		label: "Compaction prompt",
		description: "Optional file with custom summarizing instructions. Leave blank for PanCode's built-in instructions.",
	},
	"context.memory.enabled": {
		label: "Proactive memory",
		description: "Allow PanCode to update task memory as work progresses.",
		values: {
			true: "update task memory and save lessons automatically",
			false: "turn off automatic memory updates and saved lessons",
		},
	},
	"context.memory.sideShare": {
		label: "Memory side share",
		description:
			"On pay-per-token routes, after three automatic memory calls a session skips more while its memory output tokens exceed this share of its main output. Subscription seats and local routes are not governed by sideShare, and calls you ask for, such as remember, are never skipped. 0 turns the governor off.",
		values: {
			"0": "no limit on automatic memory work",
			"*": "keep automatic memory under {value} of main reply size",
		},
	},
	"context.memory.surfaces.observe": {
		label: "On-demand session evidence",
		description:
			"Reuse identical successful tool exchanges during compaction and search this session's tool evidence on explicit recall. No background model calls.",
		values: {
			off: "do not reuse or search earlier tool results",
			on: "reuse matching tool results and search them on demand",
		},
	},
	"context.memory.surfaces.delivery": {
		label: "Lesson delivery",
		description:
			"Where kept lessons reach the model: off, the Memory section only, the section plus reminders at decision points (a failed command, a verification gap, a touched file, the turn's task), or those plus the first-change broadcast. Decision by default; memory_recall works in every mode.",
		values: {
			off: "never add saved lessons automatically; manual recall still works",
			section: "show saved lessons only in the Memory section",
			decision: "add Memory section plus reminders at key steps",
			broadcast: "add Memory section, key-step reminders and first-edit alerts",
		},
	},
	"context.memory.surfaces.lessons": {
		label: "Note authorship",
		description:
			"Cumulative note writers for later sessions: off writes nothing, rules pairs a failed command with its option-only fix, agent adds memory_note (with host-bound command or read evidence), and side (default) keeps both and adds one idle lesson step per armed completed task between turns.",
		values: {
			off: "do not save lessons for future sessions",
			rules: "save only automatic fixes for failed commands",
			agent: "save command fixes and let the model write notes",
			side: "save command fixes, model notes and post-task lessons",
		},
	},
	"context.memory.surfaces.correct": {
		label: "Correction tier",
		description:
			"Rules warns after a repeated failure with no model call. Model (default) also asks the memory model after two tool errors in a row or a loop-guard block.",
		values: {
			rules: "warn on repeated errors using rules only",
			model: "also ask the memory model after repeated errors",
		},
	},
	"context.memory.surfaces.bank": {
		label: "Task bank tier",
		description:
			"Rules records failures and operator statements in the task bank with no model call. Model (default) also asks the memory model to maintain the bank every cadence of tool calls once context is approaching a fold.",
		values: {
			rules: "record errors and user notes using rules only",
			model: "also update task notes with the memory model",
		},
	},
	"context.memory.surfaces.history": {
		label: "Look back",
		description:
			"Look back over earlier conversations while idle and propose grounded lessons. Reads only future operator-started conversations opted in and confirmed at close, skipping older, restricted, headless, and agent-launched sessions. Off by default; pancode memory consolidate tidies the store without a model call either way.",
		values: {
			off: "do not look back over earlier conversations while idle",
			on: "look back over opted-in closed conversations while idle",
		},
	},
	"context.memory.cadenceToolCalls": {
		label: "Tools between memory updates",
		description: "Maximum number of tool uses between memory updates.",
		values: { "*": "update task memory at most every {value} tool calls" },
	},
	"context.memory.trajectorySteps": {
		label: "Recent steps to remember",
		description: "How many recent steps PanCode considers when updating memory.",
		values: { "*": "review the last {value} steps when updating memory" },
	},
	"context.memory.maxOutputTokens": {
		label: "Memory note length",
		description: "Maximum length of one memory reminder, in tokens.",
		values: { "*": "cap each memory note at {value} tokens" },
	},
	"context.memory.timeoutMs": {
		label: "Memory response time",
		description: "How long PanCode waits for a memory model response.",
		values: { "*": "wait up to {value} for a memory update" },
	},
	"context.semantic.enabled": {
		label: "Semantic search",
		description: "Make the optional project search index available to PanCode after pinning a qualified embedding route.",
		values: {
			true: "enable semantic search once an embedding model is set",
			false: "keep semantic project search turned off",
		},
	},
	"context.semantic.assetIdentity": {
		label: "Embedding asset identity",
		description: "GGUF SHA-256 or a visible unverified operator label.",
	},
	"context.semantic.projectorIdentity": {
		label: "Embedding projector identity",
		description: "Projector SHA-256 or operator label when using image or audio inputs.",
	},
	"context.semantic.canaryFingerprint": {
		label: "Embedding canary fingerprint",
		description:
			"Fixed canary result from semantic configure --qualify; a changed fingerprint selects a new index space.",
	},
	"context.semantic.modalities": {
		label: "Indexed media types",
		description: "Select text, image, audio, or mixed after qualification.",
	},
	"context.semantic.background": {
		label: "Refresh semantic index in background",
		description: "Schedule bounded refresh at session start and after code map changes.",
		values: {
			true: "update the search index automatically in the background",
			false: "update the search index only when you ask",
		},
	},
	"context.semantic.inboxes": {
		label: "Artifact inboxes",
		description: "Registered source folders. Prefer semantic inbox preview/add/remove for guided changes.",
	},
	"context.wiki.autoUpdate": {
		label: "Auto-update project wiki",
		description: "Refresh out-of-date project wiki pages in bounded batches on the side route while the session is idle.",
		values: {
			true: "refresh out-of-date wiki pages automatically on the side route while idle",
			false: "update the project wiki only when you ask",
		},
	},
	"context.homeMap.enabled": {
		label: "Home map",
		description:
			"Know where my things are on this computer. Builds a bounded per-machine map of folders under home for prompt orientation, start-screen suggestions, and /cwd completion.",
		values: {
			true: "map folders under home and extra roots so PanCode resolves folder names without searching",
			false: "do not scan home or include a home map in prompts",
		},
	},
	"context.homeMap.ignore": {
		label: "Ignored folders",
		description: "Folder names or paths excluded from the home map scan, persisted map, and prompt.",
	},
	"context.homeMap.extraRoots": {
		label: "Extra roots",
		description:
			"Additional folders (such as a data disk or mount) scanned alongside home, each with its own entry budget and timeout.",
	},
	"safety.autonomy": {
		label: "Autonomy level",
		description: "Choose whether PanCode can pause and ask you to approve an action.",
		help:
			"Default edits the workspace, dispatches routine work, and runs your shell commands without asking inside an OS sandbox where the host has one (workspace and scratch roots writable, credentials hidden). Commands that leave the sandbox, outward actions and former hard blocks are first reviewed by the safety judge against your requests, larger dispatch plans ask you, and destructive workspace operations run after a snapshot /rewind can undo. YOLO shows no approval cards: it keeps default's sandbox and safety judge, and a call that would need your approval is refused back to PanCode instead. Both modes still ask you questions. Unconfined YOLO (safety.yoloConfinement, accepted once) skips approvals and the sandbox; only the YOLO floor and rules in an approved .pancode/safety.yaml block. YOLO's first activation asks you to accept it once, and it is refused as root outside a container.",
		values: {
			default: "Let routine work proceed. When an action needs your approval, PanCode pauses and asks.",
			yolo: "Skip approval prompts. In contained mode, actions that need your approval are refused instead.",
		},
	},
	"safety.meteredCalls": {
		label: "Metered API calls",
		description:
			"Control whether PanCode asks before using a metered pay-per-token connection in a session. User settings only.",
		values: {
			ask: "ask once per connection per session before sending metered calls",
			allow: "allow metered calls without asking, including unattended runs",
			deny: "refuse metered calls even if approved earlier in the session",
		},
	},
	"safety.limits.sessionCostUsd": {
		label: "Session cost limit",
		description:
			"Limit spending for this session on models that charge by usage. A project can lower your limit, not raise it. Subscription models are not capped.",
		values: { "0": "no spending limit", "*": "pause paid requests after {value} in this session" },
	},
	"safety.limits.chatToolCallsPerTurn": {
		label: "Tools per chat turn",
		description: "Maximum tool uses PanCode may make during one chat turn.",
		help: "PanCode stops using tools and summarizes the turn when it reaches this limit. Whole number of at least 1.",
		values: { "*": "allow up to {value} tool calls per turn" },
	},
	"safety.limits.readBytesPerCall": {
		label: "Maximum file read size",
		description: "Maximum text one file read may return to the model.",
		help: "Enter a number of bytes. PanCode reads at least 1 KB even if you choose a smaller value.",
		values: { "*": "read up to {value} from a file at once" },
	},
	"safety.limits.observationBytesPerTurn": {
		label: "Tool output per turn",
		description:
			"Combined observation tool output PanCode may read during one turn; PanCode grants at least one 1024-byte slice even if set lower.",
		help:
			"Shared by observation tools in the turn; dispatched workers use their own run pool first. At the default, the pool grows with the model's context window above 128K tokens, up to 1 MB. Any other value disables scaling down to the 1024-byte minimum grant (values below 1024 emit a warning). Enter a whole number of bytes, at least 1.",
		values: {
			"196608": "192 KB per turn, growing to 1 MB for wide contexts",
			"*": "keep up to {value} of tool output per turn",
		},
	},
	"safety.limits.templateToolCallsPerTurnMax": {
		label: "Template tool calls ceiling",
		description:
			"How many tool calls a prompt template's budget may give its turn when it asks for more than Tools per chat turn. Empty lets a template only lower that limit.",
		values: {
			"": "let templates only lower the turn tool limit",
			"*": "let templates raise the turn limit to {value} tools",
		},
	},
	"safety.limits.templateObservationBytesPerTurnMax": {
		label: "Template tool output ceiling",
		description:
			"How many bytes of tool output a prompt template's budget may give its turn when it asks for more than Tool output per turn. Empty lets a template only lower that limit. Any applicable template pool still has a 1024-byte minimum grant (values below 1024 emit a warning).",
		values: {
			"": "let templates only lower the tool output limit",
			"*": "let templates raise the turn output limit to {value}",
		},
	},
	"safety.limits.workerResponseTimeoutMs": {
		label: "Worker response time",
		description: "Milliseconds one native worker model response may run, including locked synthesis rounds.",
		values: { "*": "wait up to {value} for a worker reply" },
	},
	"safety.limits.autonomousToolCalls": {
		label: "YOLO stretch tool calls",
		description: "Tool calls one YOLO stretch runs before it pauses for you to resume; 0 turns this cap off.",
		values: { "0": "no limit", "*": "pause an unattended run after {value} tool calls" },
	},
	"safety.limits.autonomousMinutes": {
		label: "YOLO stretch minutes",
		description:
			"Minutes of active turn time one YOLO stretch runs before it pauses for you to resume; 0 turns this cap off.",
		values: { "0": "no limit", "*": "pause an unattended run after {value} of work" },
	},
	"safety.limits.autonomousTokens": {
		label: "YOLO stretch tokens",
		description: "Tokens one YOLO stretch spends before it pauses for you to resume; 0 turns this cap off.",
		values: { "0": "no limit", "*": "pause an unattended run after {value} tokens" },
	},
	"safety.limits.bashIdleTimeoutMs": {
		label: "Bash idle timeout",
		description:
			"Milliseconds a foreground or background bash command may run with no output and under 1% of one CPU core before it is stopped as idle; 0 turns this off.",
		values: { "0": "no limit", "*": "stop a silent command using no CPU after {value}" },
	},
	"safety.review.enabled": {
		label: "Review changed work",
		description: "After PanCode changes files, ask a read-only reviewer to check the work.",
		help:
			"The reviewer reads the files changed during the turn and reports blockers in the transcript. It runs in interactive sessions only.",
		values: {
			true: "check every turn that changes files with a reviewer",
			false: "finish turns without an automatic review",
		},
	},
	"safety.review.cadenceToolCalls": {
		label: "Tools between reviews",
		description: "Also review during a long turn after this many tool uses; leave blank for an end-of-turn review only.",
		help: "Set a tool count to check work during a long turn. Leave blank to review only when the turn ends.",
		values: {
			"": "review changed work only when the turn ends",
			"*": "also review changed work every {value} tool calls",
		},
	},
	"safety.sandbox": {
		label: "Command sandbox",
		description:
			"Run shell commands in an OS sandbox. At autonomy default and contained YOLO your session's commands may write the workspace, scratch roots and package caches, with network through PanCode's egress proxy and credentials hidden, and run without asking; dispatched workers' commands write only the run's writable roots and a private /tmp. auto uses it when available, required refuses worker commands without it, off never sandboxes. Unconfined YOLO runs unsandboxed whatever this says.",
		values: {
			auto: "sandbox commands whenever this computer supports it",
			required: "require a full sandbox; refuse workers without one",
			off: "run commands directly without a sandbox",
		},
	},
	"safety.egress.main.mode": {
		label: "Session shell network",
		description:
			"Network for your session's sandboxed commands. proxied gives them only PanCode's proxy: each host and port you have not allowed asks you once for this session, and headless runs deny it. A server a command starts listens only inside the sandbox, so your browser cannot reach it; run it from your own shell. off gives them no network; open leaves them on your network, unmonitored. A project layer may only lower it.",
		values: {
			proxied: "ask before a sandboxed command contacts a new host",
			off: "block all network access for sandboxed commands",
			open: "allow full network access for sandboxed commands",
		},
	},
	"safety.egress.main.allow": {
		label: "Session shell allowed hosts",
		description:
			"Exact host:port origins your session's proxied commands reach without asking, such as registry.npmjs.org:443. IPv6 in brackets; no wildcards. User settings only.",
	},
	"safety.egress.main.presets": {
		label: "Session shell host presets",
		description:
			"Named exact host lists your session's proxied commands reach without asking: npm, pypi, github, crates, go. User settings only.",
	},
	"safety.egress.workers.mode": {
		label: "Worker shell network",
		description:
			"Network for dispatched workers' sandboxed commands. off, the default, gives them none, whatever web tools a worker holds. proxied lets them reach only the hosts allowed below, with no asks. open leaves them on your network, unmonitored. A project layer may only lower it.",
		values: {
			off: "block all network access for worker commands",
			proxied: "allow only your pre-approved hosts for worker commands",
			open: "allow full network access for worker commands",
		},
	},
	"safety.egress.workers.allow": {
		label: "Worker shell allowed hosts",
		description:
			"Exact host:port origins workers' proxied commands may reach. IPv6 in brackets; no wildcards. User settings only.",
	},
	"safety.egress.workers.presets": {
		label: "Worker shell host presets",
		description:
			"Named exact host lists workers' proxied commands may reach: npm, pypi, github, crates, go. User settings only.",
	},
	"safety.egress.upstreamProxy": {
		label: "Upstream proxy",
		description:
			"An http:// or https:// proxy PanCode's egress proxy sends allowed traffic through, for a network that reaches the internet only through one. Never read from HTTP_PROXY or a project. Credentials in it are never shown. User settings only.",
	},
	"safety.resources.main.memoryMiB": {
		label: "Main command memory ceiling (MiB)",
		description:
			"Memory, without swap, all processes of one of the main session's commands may hold together; the kernel ends the command past it. Linux with a systemd user manager only; a host that cannot enforce it refuses the command. Empty is no ceiling.",
		values: { "": "no memory limit for session commands", "*": "limit each session command to {value} of memory" },
	},
	"safety.resources.main.tasks": {
		label: "Main command process ceiling",
		description:
			"Processes and threads one of the main session's commands may run at once; past it the command cannot start more. Linux with a systemd user manager only; a host that cannot enforce it refuses the command. Empty is no ceiling.",
		values: { "": "no process limit for session commands", "*": "limit each session command to {value} processes" },
	},
	"safety.resources.main.cpuPercent": {
		label: "Main command CPU ceiling (%)",
		description:
			"CPU one of the main session's commands may use, 100 being one core. Linux with a systemd user manager only; a host that cannot enforce it refuses the command. Empty is no ceiling.",
		values: {
			"": "no CPU limit for session commands",
			"*": "limit each session command to {value} of one CPU core",
		},
	},
	"safety.resources.workers.memoryMiB": {
		label: "Worker command memory ceiling (MiB)",
		description:
			"Memory, without swap, all processes of one of a dispatched worker's commands may hold together; the kernel ends the command past it. Linux with a systemd user manager only; a host that cannot enforce it refuses the command. Empty is no ceiling.",
		values: { "": "no memory limit for worker commands", "*": "limit each worker command to {value} of memory" },
	},
	"safety.resources.workers.tasks": {
		label: "Worker command process ceiling",
		description:
			"Processes and threads one of a dispatched worker's commands may run at once; past it the command cannot start more. Linux with a systemd user manager only; a host that cannot enforce it refuses the command. Empty is no ceiling.",
		values: { "": "no process limit for worker commands", "*": "limit each worker command to {value} processes" },
	},
	"safety.resources.workers.cpuPercent": {
		label: "Worker command CPU ceiling (%)",
		description:
			"CPU one of a dispatched worker's commands may use, 100 being one core. Linux with a systemd user manager only; a host that cannot enforce it refuses the command. Empty is no ceiling.",
		values: {
			"": "no CPU limit for worker commands",
			"*": "limit each worker command to {value} of one CPU core",
		},
	},
	"safety.scratchRoots": {
		label: "Scratch roots",
		description:
			"Absolute directories your sandboxed commands and file edits may write at autonomy default without asking, and where deletes run as they do in the workspace. TMPDIR, /tmp and /var/tmp always count. User settings only.",
	},
	"safety.sandboxPassEnv": {
		label: "Sandbox environment pass-through",
		description:
			"Environment variables your sandboxed commands keep although they look like credentials. Every other token, key, password and URL with a password is removed before a sandboxed command starts, because it can reach the network without asking. User settings only.",
	},
	"safety.liveCheckConnections": {
		label: "Live-check login connections",
		description:
			"Connection ids whose own login file your sandboxed commands may read, read-only, so a live check of a build can sign in (copilot-sdk connections: the official copilot login in $COPILOT_HOME/config.json). Dispatched workers keep it hidden. User settings only.",
	},
	"safety.sandboxUnixSockets": {
		label: "Sandbox unix sockets",
		description:
			"Block stops sandboxed commands from opening Unix sockets, because a socket they can reach (tmux, an X11 display, a daemon's control socket) can run commands outside the sandbox. Database sockets, Docker and other local IPC then fail inside it, and a command that needs one runs unsandboxed after review. Owned hides only the sockets you own (tmux, an X11 socket file, your agents) and leaves other users' reachable, such as the MUNGE and SSSD sockets cluster commands need; abstract sockets stay reachable. Allow leaves every socket reachable. User settings only.",
		values: {
			block: "block Unix sockets inside sandboxed commands",
			owned: "hide your own Unix sockets; leave system sockets reachable",
			allow: "leave all Unix sockets reachable in the sandbox",
		},
	},
	"safety.sandboxUnconfinedLocalWorkers": {
		label: "Unconfined local workers",
		description:
			"When this host has no usable OS sandbox, lets dispatched workers here run their shell and check commands with no sandbox, under your account with your files and network. Off refuses such a worker before it starts. safety.sandbox: required ignores it; fleet hosts keep their own allowUnsandboxed. User settings only.",
		values: {
			true: "let local workers run directly if no sandbox exists",
			false: "refuse local workers when no sandbox is available",
		},
	},
	"safety.workerIsolation": {
		label: "Worker isolation",
		description:
			"Children sandboxes the commands a dispatched worker runs and leaves the worker process itself on this host with your provider login. Process also sends the worker's model calls through a route on this host that adds the credential, so the worker never holds it; workers that cannot (Claude SDK, CLI and ACP agents, fleet hosts, local model servers, non-Linux hosts) are refused instead. User settings only.",
		values: {
			children: "sandbox only the commands a worker runs",
			process: "also sandbox the worker process and hide credentials",
		},
	},
	"safety.sandboxCacheMaxGiB": {
		label: "Sandbox cache cap (GiB)",
		description:
			"Size the sandbox's own tool cache (npm, pnpm, pip, uv and Playwright downloads of your sandboxed commands) may reach. Once a day at startup, and on pancode doctor --fix, the least recently used tool folders are removed until it fits, never while a running session may use them. 0 is no cap. User settings only.",
		values: { "0": "no limit on sandbox tool cache size", "*": "trim the tool cache when it passes {value}" },
	},
	"safety.confine": {
		label: "Confined integrations",
		description:
			"Host-launched integrations that run in PanCode's OS sandbox: mcp:<server id> (main-session MCP servers), extension:<extension id> (a pack's binaries and panes), hooks (project and extension command hooks), git (the typed git tool) and jobs (scheduled job commands). Any other runs on the host as before and is labelled unconfined in its result, doctor and approval card. A project may only add entries.",
	},
	"safety.homeReads.main": {
		label: "Session shell home reads",
		description:
			"What your session's sandboxed commands may read under your home. open reads it all, apart from the hidden credentials. listed hides your home, and on WSL2 the Windows drives, except the workspace, scratch roots, PanCode's own files and the roots and toolchains listed below. ~/.gitconfig stays hidden unless listed, so git has no identity unless the repository sets one; ~/.ssh stays hidden in every mode. A project layer may only set listed.",
		values: {
			open: "read home files except hidden passwords and keys",
			listed: "hide home files except the folders you list",
		},
	},
	"safety.homeReads.workers": {
		label: "Worker shell home reads",
		description:
			"What dispatched workers' sandboxed commands may read under the home of the host they run on. open reads it all, apart from the hidden credentials; listed shows only the run's own roots, PanCode's own files and the roots and toolchains listed below. A project layer may only set listed.",
		values: {
			open: "read home files except hidden passwords and keys",
			listed: "hide home files except the folders you list",
		},
	},
	"safety.homeReads.roots": {
		label: "Home read roots",
		description:
			"Absolute paths, or paths starting with ~/ in the running host's home, that listed home reads show back read-only, such as ~/src/myproject or ~/.gitconfig. Not your home itself or a directory above it. User settings only.",
	},
	"safety.homeReads.toolchains": {
		label: "Home read toolchains",
		description:
			"Toolchain installs in your home that listed home reads show back read-only, each a fixed set of paths: nvm (~/.nvm), pyenv (~/.pyenv), rustup (~/.rustup and the proxies in ~/.cargo), cargo (~/.cargo), go (~/go, ~/.config/go), uv (~/.local/share/uv, ~/.config/uv, ~/.local/bin/uv and uvx). User settings only.",
	},
	"safety.snapshots": {
		label: "Workspace snapshots",
		description:
			"Before PanCode first changes files in a turn, and before every destructive command, save the Git work tree as a private snapshot so /rewind can restore the files. Ignored files and untracked files over 16 MiB are left out. Your index, HEAD and branches are never touched. Off takes no snapshots.",
		values: {
			auto: "save a private backup before edits for /rewind",
			off: "do not save private backups before edits",
		},
	},
	"safety.validationWrappers": {
		label: "Validation wrappers",
		description:
			"Wrapper scripts that run a check with the words after them, such as a test-slot or CI launcher: a path matches that script, a bare name its basename. A command starting with one counts as the check it runs, so a finish after it is not assessed as unvalidated; the run still counts as a change, since the wrapper may write. A file writer, a shell, an interpreter, echo, cat, xargs and similar words are refused.",
	},
	"safety.unattendedAfterMs": {
		label: "Unattended timeout",
		description:
			"Milliseconds a permission card or ask_user question waits for you before PanCode resolves it and keeps working: the parked call is denied, each unanswered question closes with no answer and no option picked, and the session summary counts both. Any key on the card or question holds it. 0 waits forever, except that a YOLO question waits 300 s at most, and after one lapses with no key pressed since, later questions wait at most 30 s. User settings only.",
		values: {
			"0": "wait forever on prompts (YOLO still waits 5 minutes)",
			"*": "close unanswered prompts after {value} and continue",
		},
	},
	"safety.yoloAccepted": {
		label: "YOLO accepted",
		description:
			"Set when you accept the one-time card that turns YOLO on. Turn it off to see the card again. User settings only.",
	},
	"safety.yoloConfinement": {
		label: "YOLO confinement",
		description:
			"contained keeps default's sandbox, snapshots and safety judge, and refuses back to the agent what would wait for you, so nothing stops. unconfined is the skip-permissions YOLO: no sandbox, whatever safety.sandbox says, only the YOLO floor and your approved safety.yaml rules block, and it has its own one-time card. User settings only.",
		values: {
			contained: "keep the sandbox and safety judge; refuse risky actions",
			unconfined: "skip the sandbox and approvals once accepted",
		},
	},
	"safety.yoloUnconfinedAccepted": {
		label: "Unconfined YOLO accepted",
		description:
			"Set when you accept the separate card for unconfined YOLO; unconfined takes effect only when this is on, headless runs included. Turn it off to see that card again. User settings only.",
	},
	"safety.judge.enabled": {
		label: "Safety judge",
		description:
			"At autonomy default, a model reviews each call that would need your approval against your own messages, then runs it or refuses it back to PanCode with a reason. It asks you when it cannot decide, and after 3 refusals in a row or 20 in a session. User settings only.",
		values: {
			true: "have the safety judge review risky calls automatically",
			false: "ask you directly instead of using the safety judge",
		},
	},
	"safety.judge.environment": {
		label: "Safety judge environment",
		description:
			"Facts about your environment the judge reads, such as 'shared HPC cluster; /scratch/$USER is mine'. User settings only.",
	},
	"safety.judge.allow": {
		label: "Safety judge allow rules",
		description:
			"Extra kinds of call the judge may run without your explicit request, added to its default rules. User settings only.",
	},
	"safety.judge.deny": {
		label: "Safety judge block rules",
		description:
			"Extra kinds of call the judge refuses unless you ask for that action, added to its default rules. User settings only.",
	},
	"interface.exitSummary": {
		label: "Session summary on exit",
		description:
			"Print a summary of the session when PanCode exits. Output detail sizes it: compact a few rows, standard a fact table, detailed up to the terminal's height. Off prints only how to resume.",
		values: {
			on: "print the session summary on exit, sized by output detail",
			off: "print only the command that resumes the session",
		},
	},
	"interface.whatsNew": {
		label: "Show What's new after an upgrade",
		description: "Open the What's new page on the first interactive start after an upgrade; /whatsnew still opens it.",
		values: {
			true: "open the What's new page once after an upgrade",
			false: "skip the automatic What's new page after an upgrade",
		},
	},
	"interface.terminalProgress": {
		label: "Terminal progress indicator",
		description: "Show running-task progress in terminals that support tab or taskbar badges.",
		values: { true: "show progress in a supported terminal tab or taskbar", false: "no terminal progress badges" },
	},
	"interface.outputDetail": {
		label: "Output detail",
		description:
			"Choose how much you see while PanCode works: just the result, short previews, or the details of each step.",
		values: {
			compact: "Show the result, what is blocked, and what to do next.",
			standard: "Also show short previews of what PanCode did.",
			detailed: "Include identifiers and measurements for troubleshooting.",
		},
	},
	"interface.nextPromptSuggestions": {
		label: "Next prompt suggestions",
		description:
			"Show a dimmed follow-up prompt suggestion in the empty terminal composer after a completed turn. When eligible, PanCode sends recent turn context to a configured small model in the background, subject to connection data-class rules, and never uses your main model.",
		values: {
			true: "show a dimmed next-prompt suggestion in the empty composer when a small model is eligible",
			false: "never generate or show next-prompt suggestions",
		},
	},
	"interface.mode": {
		label: "Transcript layout",
		description: "Use regular terminal scrollback or a fullscreen transcript with a sticky composer and footer.",
		values: {
			regular: "preserve terminal scrollback and render the composer below the transcript",
			fullscreen: "use the alternate screen with an independently scrollable transcript and sticky composer/footer",
		},
	},
	"interface.frameRate": {
		label: "Frame rate",
		description: "Target frames per second for terminal updates (1 to 1000). Set to your display's refresh rate.",
		values: { "*": "update the screen at {value}" },
	},
	"interface.fullscreenScrollbar": {
		label: "Fullscreen scrollbar",
		description: "When the draggable transcript scrollbar is visible in fullscreen mode.",
		values: {
			hidden: "never draw the fullscreen transcript scrollbar",
			auto: "show the scrollbar while scrolling or dragging",
			always: "reserve the rightmost column for the scrollbar",
		},
	},
	"interface.smoothStreaming": {
		label: "Smooth streaming",
		description: "Presentation-only pacing for streamed assistant text and thinking.",
		values: {
			off: "show each chunk of text as soon as it is ready",
			auto: "smooth text when the terminal supports it",
			on: "smooth text as it appears, pausing if the terminal falls behind",
		},
	},
	"interface.desktopNotifications": {
		label: "Desktop notifications",
		description:
			"Get a desktop alert when work finishes or PanCode needs your approval. The alert never includes your conversation.",
		help:
			"Supported terminals show a brief desktop alert. Alerts never include your prompt, file paths, or model output.",
		values: { true: "Let me know when I can return to the terminal.", false: "Keep updates in the terminal." },
	},
	"interface.autoUpdate": {
		label: "Background updates",
		description:
			"A native install fetches and activates a newer release in the background; running sessions keep their version until restart, and upgrade --rollback undoes it. Off asks instead: the notice offers /upgrade, which shows its plan before installing. Package-manager installs only ever show their upgrade command.",
		values: {
			true: "download and install updates automatically in the background",
			false: "show update notices without installing them automatically",
		},
	},
	"interface.guiTurnCapacity": {
		label: "Graphical app turns at once",
		description:
			"How many tasks in the graphical app may run a turn at the same time, from 1 to 16. Further requests are recorded in their task and start in order as running turns finish. Open tasks are not limited. A change made in the app applies to its next turn; a change made elsewhere applies when the app's server restarts.",
		values: {
			"1": "run 1 app task at a time; others wait",
			"*": "run up to {value} app tasks at once; others wait",
		},
	},
	"interface.home": {
		label: "Home screen",
		description:
			"Show the home screen (recent projects, sessions to resume, start actions) when a new window opens or when PanCode starts in a home or system folder.",
		values: {
			auto: "show the home screen in new PanCode windows and when starting in a home or system folder",
			off: "skip the home screen and keep the startup folder confirmation prompt",
		},
	},
	"interface.keybindings": {
		label: "Keybinding overrides",
		description: "Custom key overrides layered on the defaults.",
		help:
			'Map of action id to key or key list, e.g. {"pancode.leader": "ctrl+\\\\"}. Use [] to disable an action; /help lists all action ids.',
	},
	"interface.optionAsAlt": {
		label: "Option key as Alt (macOS)",
		description: "Which macOS Option key runs PanCode shortcuts in the PanCode window and the graphical app.",
		values: {
			auto: "both Option keys on layouts like US; left only where right Option types characters such as @ or #",
			both: "either Option key runs shortcuts",
			left: "left Option runs shortcuts; right Option types the layout's characters",
		},
	},
	"interface.linkedFolders": {
		label: "Linked folders",
		description:
			"Folders outside your home folder that the side rail lists as workspace roots and the Start menu offers.",
		help: "Comma-separated absolute paths. The side rail's Link entry adds one.",
	},
	"interface.launchTarget": {
		label: "First tab of a new window",
		description: "What the first tab of a newly opened PanCode window shows: Home or the last project you worked in.",
		values: {
			home: "open the first tab on Home",
			"last-project": "open the first tab in the last project you worked in, or on Home when that folder is gone",
		},
	},
	"interface.windowStartState": {
		label: "New window size",
		description: "Whether a newly opened PanCode window opens at its remembered size and position or maximized.",
		values: {
			remembered: "open at the size and position the window last had",
			maximized: "open maximized; restoring it returns to the remembered size",
		},
	},
	"interface.openAtLogin": {
		label: "Open the window at sign-in",
		description:
			"Open the PanCode window when you sign in: minimized on Windows, hidden on macOS, as a normal window on Linux.",
		values: {
			true: "add a sign-in entry that opens the PanCode window",
			false: "remove the sign-in entry PanCode added",
		},
	},
	"interface.theme": {
		label: "Theme",
		description: "Color theme for the terminal interface and PanCode window.",
		values: {
			auto: "follow the terminal or system light and dark appearance",
			"pancode-dark": "PanCode's default dark palette",
			"pancode-light": "PanCode's default light palette",
			"pancode-dark-soft": "lower-contrast dark palette with a softer background",
			"pancode-light-soft": "warm light palette with a softer background",
			"high-contrast-dark": "pure black background with WCAG AAA contrast",
			"high-contrast-light": "pure white background with WCAG AAA contrast",
		},
	},
	"interface.contrast": {
		label: "Contrast",
		description: "Minimum contrast target for text, accents, and borders.",
		values: {
			normal: "standard WCAG AA contrast (4.5:1 text, 3:1 UI)",
			high: "elevated WCAG AAA contrast (7:1 text, 4.5:1 UI)",
		},
	},
	"interface.fontFamily": {
		label: "Window font family",
		description: "Font family name used by the PanCode window.",
		help:
			"Leave empty to use the embedded JetBrainsMono Nerd Font Mono. Up to 80 characters without quotes, backslashes, or control characters.",
	},
	"interface.fontSize": {
		label: "Window font size",
		description: "Font size in logical pixels used by the PanCode window.",
		help: "Whole number from 8 to 36 logical pixels (default 15).",
		values: { "*": "use {value} px font size in the PanCode window" },
	},
	"integrations.externalAgents.entries": {
		label: "Custom agent definitions",
		description:
			"Add an external coding agent with its launch command and options as JSON. The command runs when you connect, so choose agents you trust. Use Available agents for guided setup.",
		row: { label: "Available agents", description: "Other coding agents you can call through /run." },
	},
	"integrations.externalAgents.defaults.connectTimeoutMs": {
		label: "Time for agent to connect",
		description: "How long to wait for a delegated agent to connect.",
		values: { "*": "wait up to {value} for an external agent to connect" },
	},
	"integrations.externalAgents.defaults.turnTimeoutMs": {
		label: "Maximum agent turn time",
		description: "How long a single delegated turn may run.",
		values: { "0": "no time limit for an external agent turn", "*": "stop an external agent turn after {value}" },
	},
	"integrations.externalAgents.defaults.permissionTimeoutMs": {
		label: "Time for agent permission",
		description: "How long PanCode waits for your answer to an external agent's permission request.",
		values: { "*": "wait up to {value} for your answer to an agent" },
	},
	"integrations.externalAgents.defaults.toolGovernance": {
		label: "External agent permissions",
		description: "Tool policy for delegated external agents.",
		help:
			"PanCode permissions check external agent tools. Agent permissions let that agent decide. Deny all tools blocks every tool request.",
		values: {
			"pancode-policy": "PanCode's safety policy gates the delegated agent's tools",
			"agent-managed": "the external agent governs its own tools",
			"deny-all": "block every tool the delegated agent requests",
		},
	},
	"integrations.providerPackages": {
		label: "Provider packages",
		description:
			"Additional provider runtime packages loaded when PanCode starts. Install and enable only packages you trust.",
		help: "Comma-separated package names, loaded at startup. Restart PanCode after changing.",
	},
	"integrations.hub.catalog": {
		label: "Hub catalog path",
		description: "Path to the private resource catalog; blank uses the one in your config directory.",
		help:
			"Absolute path, or blank for the catalog in your config directory. The catalog is the index `pancode hub` reads; installed resources land in the usual skill and resource roots either way. Default: blank.",
	},
	"integrations.hub.remote": {
		label: "Hub remote",
		description: "Git remote the catalog syncs with; blank keeps the hub entirely local.",
		help:
			"Enter a Git remote URL, or leave blank to keep the hub local. Confirm the remote and turn on syncing before PanCode uses it.",
	},
	"integrations.hub.confirmedRemote": {
		label: "Confirmed hub remote",
		description: "The remote you approved. Syncing waits until it matches the current hub remote.",
		help:
			"PanCode records this after you confirm the hub remote. It must match the selected remote before syncing is allowed.",
	},
	"integrations.hub.sync": {
		label: "Hub remote sync",
		description: "Whether `pancode hub sync` and `push` may talk to the remote at all.",
		help: "When off, hub sync and push stop before contacting the remote, even if one is configured.",
		values: {
			true: "allow `pancode hub sync` and `push` to reach the confirmed remote",
			false: "refuse every hub network operation",
		},
	},
	"integrations.hub.index": {
		label: "Hub signed index",
		description: "Where PanCode fetches the signed hub index; blank turns remote refresh off.",
		help:
			"Base URL holding signing.json, index.envelope.json, index.mldsa65.json and index.yaml. PanCode offers the remote rows only after both Ed25519 and ML-DSA-65 chains verify against the compiled root keys. Blank keeps the bundled index only.",
	},
	"integrations.hub.trustProjectImports": {
		label: "Trust project imports",
		description: "Allow explicitly imported foreign skills and prompts to run.",
		help:
			"Applies to foreign packages explicitly imported into PanCode, at user or project scope. Loose skills/prompts in other agents' folders stay discovery-only; this setting never imports them.",
		values: {
			true: "allow explicitly imported foreign skills and prompts",
			false: "keep imported foreign skills and prompts inactive",
		},
	},
	"integrations.git.commitAttribution": {
		label: "Credit in Git commits",
		description:
			"Add evidence-backed assistance, testing, review, and contributor trailers to commits created through PanCode.",
		help:
			"Role trailers are added only when PanCode has trusted evidence for that role. Disabling leaves subsequent commit messages entirely unchanged.",
		values: {
			enabled: "add only the PanCode role trailers justified by trusted evidence",
			disabled: "leave every subsequent commit message byte-for-byte unchanged",
		},
	},
	"integrations.git.commitAuthor": {
		label: "Author of autonomous commits",
		description:
			"Who authors commits PanCode makes on its own: dispatched workers and their landing, headless runs, and scheduled jobs.",
		help:
			"Automatic makes PanCode the author of autonomous commits, with you as committer and a Co-authored-by trailer naming you. Interactive sessions always keep you as the author. Needs commit credit on and a configured user.name and user.email; an author you or the command chose always wins.",
		values: {
			auto: "PanCode authors autonomous commits and credits you as co-author",
			human: "you author every commit; PanCode is credited only by trailers",
		},
	},
	"telemetry.mode": {
		label: "Telemetry mode",
		description:
			"Standard keeps call accounting and operational records without prompts, replies or other content. Research adds the capture switches below for this machine's sessions. Accountability records are kept in both modes. A project file can only lower it.",
		values: {
			standard: "record usage and timings only, never prompts or replies",
			research: "also capture the extra research data turned on below",
		},
	},
	"telemetry.research.content": {
		label: "Research: capture content",
		description:
			"In research mode, also keep content in the session's telemetry objects with secrets removed: the text of each distinct system prompt PanCode compiles, the body of each provider request (only its first 1 MiB when larger), and the prompts, replies and facts of background memory and compaction steps. Takes effect only in a workspace you consented for with pancode telemetry consent.",
		values: {
			true: "save redacted prompts and requests in consented projects",
			false: "never save prompts, replies, or request content",
		},
	},
	"telemetry.research.deltas": {
		label: "Research: token timing",
		description:
			"In research mode, record each provider call's streaming timing: how many deltas it produced, a histogram of the gaps between them, the longest gap and the first-to-last span. No streamed text is kept.",
		values: {
			true: "record reply timing gaps without saving streamed text",
			false: "do not record streaming timing data",
		},
	},
	"telemetry.research.providerHeaders": {
		label: "Research: provider headers",
		description:
			"In research mode, record each provider call's response status and its allow-listed response headers: rate-limit and quota windows, request ids and server timing, each value cut to 256 characters. Cookies, auth echoes and every other header are never kept.",
		values: {
			true: "record response status and safe rate-limit headers",
			false: "do not record provider response headers",
		},
	},
	"telemetry.research.busTrace": {
		label: "Research: bus trace",
		description:
			"In research mode, journal the name of every live event the telemetry hub delivers as a bus.traced record.",
		values: {
			true: "log internal event names while research mode is on",
			false: "do not log internal event trace records",
		},
	},
	"report.offers": {
		label: "Suggest reports",
		description:
			"When PanCode itself fails, such as an internal error or a crash, it may suggest /report: at most once a session and once a week, and never again for a problem you declined. Off never suggests. Nothing is sent without your keypress.",
		values: { ask: "offer /report when PanCode itself hits an error", off: "never suggest /report automatically" },
	},
	"prompts.profile": {
		label: "Prompt profile",
		description:
			"Main-agent system prompt text: v1 is the current text, v2 the D-02 rewrite under evaluation. Applies from the next turn, which rereads the whole prompt once.",
		values: { v1: "use the standard system prompt", v2: "use the experimental rewritten system prompt" },
	},
	models: {
		label: "Model tiers",
		description:
			'Map a model id to its tier (small, standard or frontier) for hooks and prompt template variants, as JSON such as {"qwen3-32b": {"tier": "small"}}. Unlisted models get a tier from their context window, size and catalog entry.',
	},
	"store.projectId": {
		label: "Store project id",
		description:
			"The name that keys this project's store instead of its checkout path, so hosts sharing a store root reach one store. Set only in the project's tracked .pancode/settings.yaml; 1 to 64 of a-z, 0-9, '.', '_' and '-'.",
	},
	"store.backend": {
		label: "Store backend",
		description:
			"Where the store keeps tags, user settings only: local keeps them in directories on this host (store.roots), shared in the folder store.shared names that several hosts mount, s3 in the S3-compatible bucket store.s3 names. Applies on the next start.",
		values: {
			local: "keep stored files in folders on this computer",
			shared: "keep stored files in a shared mounted folder",
			s3: "keep stored files in an S3-compatible bucket",
		},
	},
	"store.shared": {
		label: "Shared store folder",
		description:
			"The folder a shared store lives in, user settings only. Edit the JSON object { root }: an absolute directory that every host sharing the store mounts (the mount path may differ per host).",
	},
	"store.s3": {
		label: "S3 store bucket",
		description:
			"The bucket an s3 store lives in, user settings only. Edit the JSON object { endpoint, region, bucket, prefix, accessKeyId, pathStyle }; the secret key is stored by pancode store login.",
	},
	"store.roots": {
		label: "Store roots",
		description:
			"Directories the store keeps tags in, user settings only. Edit the JSON list of { name, path, durable, purge }; the first holds records and must be durable. Empty keeps the one store under the data directory.",
	},
	"store.placement.byTag": {
		label: "Store placement by tag",
		description:
			"The root a new tag is created on, by tag name. Edit the JSON object of tag to root name; an existing tag never moves.",
	},
	"store.placement.byClass": {
		label: "Store placement by class",
		description:
			"The root a new tag is created on, by tag class (input, output, cache, archive). Edit the JSON object of class to root name.",
	},
	"session.attach": {
		label: "Attach at session start",
		description:
			"Open the owner-only local attach socket automatically when each interactive session starts (Unix only), user settings only. An explicit --attach flag overrides this value, and /attach off closes it for that session.",
		values: {
			off: "do not open the attach socket automatically",
			observe: "open for observers to watch the transcript and read status briefs",
			approve: "also allow attached clients to answer approvals, ask_user prompts and pages",
			pair: "also allow attached clients to send messages, steers and interrupts",
		},
	},
	"window.restoreOnLaunch": {
		label: "Reopen previous sessions on launch",
		description:
			"Automatically reopen and resume the previous window's saved tabs, sessions and fleet host tabs when the PanCode window starts, user settings only.",
		values: {
			true: "reopen and resume saved tabs, sessions and fleet host tabs automatically when the window starts",
			false: "keep saved tabs inactive until you choose to resume them",
		},
	},
	safetyNet: { label: "Safety net", description: "Always-on rails; tuned in .pancode/safety.yaml." },
	"connections[].data": {
		label: "Connection data class",
		description:
			"Where conversation bytes sent to this connection go: yours, no-retention, hosted, or a map of model id to one of those. Read live by background admission.",
	},
};
