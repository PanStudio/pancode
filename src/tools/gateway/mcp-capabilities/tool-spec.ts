// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import path from "node:path";
import type { TSchema } from "typebox";
import { neutralizeFraming } from "../../../core/reminder-framing.js";
import { shellQuote } from "../../../core/shell-quote.js";
import type { DynamicToolName } from "../../../core/tool-names.js";
import { mcpToolActionClass, mcpToolConfirmationRule } from "../../../domains/mcp/action-classes.js";
import { DEFAULT_RESULT_TEXT_BYTES, McpError, type McpToolDescriptor } from "../../../domains/mcp/index.js";
import type { ClassifierCall } from "../../../domains/safety/action-classifier.js";
import { settleObservationCharge } from "../../observation.js";
import { readMaxBytes } from "../../read.js";
import {
	invocationToolResultMaxBytes,
	MCP_DOWNLOADS_DIR,
	markSourceTruncatedResult,
	toolOffloadDir,
} from "../../result-shaping.js";
import type { ToolResult, ToolSpec } from "../../tool-spec.js";
import { formatSize } from "../../truncate.js";
import {
	boundedImageResult,
	elicitationNote,
	fitSourceTruncatedMcpText,
	imageBlocks,
	mcpCallFailureText,
	mcpProgressReporter,
	offloadedBinaryText,
	serverPolicyRefusalResult,
} from "../mcp-call-results.js";
import type { ServerState } from "../mcp-capability-types.js";
import { withCatalogChange } from "../mcp-catalog-change.js";
import { saveMcpDownloads, transferMcpUploads } from "../mcp-file-transfer.js";
import {
	type McpPreparedFiles,
	mcpFileEffects,
	mcpFileSources,
	mcpOutboundFiles,
	prepareMcpFiles,
} from "../mcp-files.js";
import { namedPathArguments, pathArgumentEffects, pathArgumentRefusal } from "../mcp-path-arguments.js";
import { resourceLinkFollower } from "../mcp-resources.js";
import {
	commitStoreReferences,
	namedStoreReferences,
	type PreparedStoreReferences,
	prepareStoreReferences,
	removeTemporaries,
	storedLines,
	storeReferenceEffects,
	storeReferencesRefusal,
} from "../mcp-store-references.js";
import { surfaceRefusalFor } from "./catalog-view.js";
import { actionClassFor, type McpCapabilityScope, objectiveOf, toolFilePresentation } from "./scope.js";

const MCP_TOOL_FOLLOW_UP_HINT =
	"Call again with a narrower query or the server's own limit/page arguments, or read the offloaded file in windows.";

export type BuildMcpToolSpecScope = Pick<
	McpCapabilityScope,
	| "options"
	| "trustOptions"
	| "attended"
	| "launches"
	| "launchPlacement"
	| "storeBackend"
	| "fileTransfersPermitted"
	| "failWith"
	| "closeClient"
	| "discover"
	| "installListing"
>;

export function buildMcpToolSpec(
	scope: BuildMcpToolSpecScope,
	state: ServerState,
	tool: McpToolDescriptor,
	name: DynamicToolName,
): ToolSpec {
	const { options } = scope;
	const { declaration } = state;
	const liveClass = actionClassFor(declaration, tool);
	// A worker runs each tool under the class its permit sealed. A server
	// whose live metadata now classes the tool differently is refused below
	// rather than judged again here, where no ceiling can see it.
	const attested = options.admitted?.tools.find(
		(entry) => entry.serverId === declaration.id && entry.tool === tool.name,
	);
	const trustClass = attested?.actionClass ?? liveClass;
	const classDrift =
		attested !== undefined && attested.actionClass !== liveClass
			? `${name}: mcp server ${declaration.id} now gives this tool class ${liveClass}, but this run was admitted with ${attested.actionClass}; dispatch again so admission judges the new class`
			: null;
	// A worker's sealed class stays its class under read-only too; the
	// permit already judged it against the run's ceiling.
	const readOnlyClass =
		attested?.actionClass ??
		mcpToolActionClass(declaration, { name: tool.name, annotations: tool.annotations ?? null }, { readOnly: true });
	const confirmationRuleId = mcpToolConfirmationRule(declaration, tool.name);
	const timeoutMs = declaration.timeoutMs ?? options.requestTimeoutMs;
	const pathArguments =
		declaration.scope !== "client" &&
		declaration.toolPathArguments !== undefined &&
		Object.hasOwn(declaration.toolPathArguments, tool.name)
			? declaration.toolPathArguments[tool.name]
			: undefined;
	// The server resolves a relative path against the cwd it was started in.
	const pathCwd = scope.launchPlacement(declaration).cwd;
	// Experimental MCP files extension: the model names files by path, and PanCode sends their bytes.
	const presentation = toolFilePresentation(
		declaration,
		tool,
		state.client?.filesOffered() != null,
		scope.launches.decide(declaration),
	);
	const { fileArguments } = presentation;
	const fileTargets = declaration.fileTargets ?? [];
	const spec: ToolSpec = {
		name,
		description: presentation.description,
		parameters: presentation.parameters as TSchema,
		baseActionClass: trustClass,
		...(readOnlyClass !== trustClass ? { readOnlyActionClass: readOnlyClass } : {}),
		...(confirmationRuleId !== null
			? {
					confirmationRuleId,
					confirmationFor: () => ({
						ruleId: confirmationRuleId,
						detail:
							confirmationRuleId === "slurm-allocation"
								? `${name} changes a Slurm allocation and requires approval before it reaches the scheduler.`
								: `${name} needs operator confirmation before it runs.`,
						hints: [],
					}),
				}
			: {}),
		executionMode: "sequential",
		placement: "gateway",
		sourceInfo: { path: declaration.path, scope: "domain" },
		metadata: {
			objective: objectiveOf(tool),
			uiLabel: `${declaration.id}/${tool.name}`,
			repeatableRead:
				trustClass === "read" && tool.annotations?.readOnlyHint === true && tool.annotations?.idempotentHint === true,
			// Reuse the 1 MiB MCP block renderer ceiling as the tool policy max; `context.toolResultMaxBytes`
			// (default 65536) bounds model context via the invocation helper so higher presets are honored (#66).
			resultSizePolicy: {
				kind: "bounded",
				maxBytes: DEFAULT_RESULT_TEXT_BYTES,
				// Mixed text+image results are bounded by min(effective, reservation.callCapBytes) through the mixed
				// observation reservation; this policy field keeps the read image ceiling on the spec (#66).
				imageMaxBytes: readMaxBytes(),
				followUpHint: MCP_TOOL_FOLLOW_UP_HINT,
			},
		},
		async run(args, invokeOptions): Promise<ToolResult> {
			if (classDrift !== null) return { kind: "error", message: classDrift };
			const refusedReference = (message: string): ToolResult => ({
				kind: "error",
				message: `${name}: ${message}`,
				details: { refusal: { kind: "mcp_path_argument" } },
			});
			// A store reference the session may not make, or that names a missing tag or blob, is refused
			// before the server starts; the checks repeat before the call.
			const references = pathArguments === undefined ? [] : namedStoreReferences(pathArguments, args);
			if (typeof references === "string") return refusedReference(references);
			const fileSources = fileArguments === null ? [] : mcpFileSources(fileArguments, args, options.cwd);
			if (typeof fileSources === "string") return refusedReference(fileSources);
			const fileReferences = fileSources.flatMap((source) => (source.kind === "store" ? [source.reference] : []));
			const backend = scope.storeBackend();
			const storeRefusal = await storeReferencesRefusal({
				references,
				access: options.store,
				backend,
			});
			if (storeRefusal !== null) return refusedReference(storeRefusal);
			const fileStoreRefusal = await storeReferencesRefusal({
				references: fileReferences,
				access: options.store,
				backend,
			});
			if (fileStoreRefusal !== null) return refusedReference(fileStoreRefusal);
			await scope.discover(state, invokeOptions?.signal);
			const client = state.client;
			if (client === null || client.state().status !== "ready") {
				return {
					kind: "error",
					message: `${name}: mcp server ${declaration.id} is not connected${state.failure ? `: ${state.failure}` : ""}; the next call starts it again${declaration.scope === "client" ? "" : `, and pancode mcp test ${declaration.id} starts it outside the session to show why it fails`}`,
				};
			}
			const currentTool = state.tools.find((entry) => entry.name === tool.name);
			if (currentTool === undefined || JSON.stringify(currentTool) !== JSON.stringify(tool)) {
				return withCatalogChange(state, {
					kind: "error",
					message: `${name}: live tool metadata changed; describe the capability and retry under its current schema and authority`,
				});
			}
			const unapproved = surfaceRefusalFor(scope, state, name);
			if (unapproved !== null) {
				return { kind: "error", message: unapproved, details: { refusal: { kind: "mcp_surface_unapproved" } } };
			}
			const pathRefusal =
				pathArguments === undefined
					? null
					: pathArgumentRefusal(name, pathArguments, trustClass, args, pathCwd, invokeOptions);
			if (pathRefusal !== null) {
				return { kind: "error", message: pathRefusal, details: { refusal: { kind: "mcp_path_argument" } } };
			}
			let prepared: PreparedStoreReferences | null = null;
			if (references.length > 0) {
				const resolved = await prepareStoreReferences({
					references,
					args,
					cwd: options.cwd,
					access: options.store,
					backend,
					...(invokeOptions?.signal ? { signal: invokeOptions.signal } : {}),
				});
				if (typeof resolved === "string") return refusedReference(resolved);
				prepared = resolved;
			}
			let files: McpPreparedFiles | null = null;
			if (fileArguments !== null) {
				const offered = client.filesOffered();
				if (offered === null) {
					if (prepared !== null) await removeTemporaries(prepared);
					return withCatalogChange(state, {
						kind: "error",
						message: `${name}: mcp server ${declaration.id} no longer offers the files extension; describe the capability and retry under its current schema`,
					});
				}
				const storeCopies = new Map<string, string>();
				if (fileReferences.length > 0) {
					const copies = await prepareStoreReferences({
						references: fileReferences,
						args: {},
						cwd: options.cwd,
						access: options.store,
						backend,
						...(invokeOptions?.signal ? { signal: invokeOptions.signal } : {}),
					});
					if (typeof copies === "string") {
						if (prepared !== null) await removeTemporaries(prepared);
						return refusedReference(copies);
					}
					for (const reference of fileReferences) {
						const copy = copies.args[reference.argument];
						if (typeof copy === "string") storeCopies.set(reference.argument, copy);
					}
				}
				const ready = await prepareMcpFiles({
					fileArguments,
					args: prepared?.args ?? args,
					sources: fileSources,
					storeCopies,
					policy: {
						upload: offered.upload,
						maxInlineBytes: offered.maxInlineBytes,
						transfers: scope.fileTransfersPermitted(declaration.id),
					},
					invokeOptions,
				});
				if (typeof ready === "string") {
					if (prepared !== null) await removeTemporaries(prepared);
					return refusedReference(ready);
				}
				files = ready;
			}
			const progress = invokeOptions?.onUpdate === undefined ? null : mcpProgressReporter(name, invokeOptions.onUpdate);
			state.inflight = (state.inflight ?? 0) + 1;
			state.lastUsed = performance.now();
			let headerMismatchResult: ToolResult | null = null;
			let deferredObservation: ToolResult | null = null;
			try {
				const held = files?.held;
				const result = await client.callTool(tool.name, files?.args ?? prepared?.args ?? args, {
					...(invokeOptions?.signal ? { signal: invokeOptions.signal } : {}),
					...(files !== null && held !== undefined
						? {
								files: {
									pending: files.pending,
									upload: (request, connection, signal) =>
										transferMcpUploads(request, held, {
											context: { ...connection, fileTargets },
											admitTarget: invokeOptions?.flowAdmitsFileTarget,
											signal,
										}),
								},
							}
						: {}),
					...(timeoutMs !== undefined ? { timeoutMs } : {}),
					...(progress !== null ? { onProgress: progress.onProgress } : {}),
					onHeaderMismatchRelist(listing) {
						scope.installListing(state, listing);
						const unapprovedAfter = surfaceRefusalFor(scope, state, name);
						if (unapprovedAfter !== null) {
							headerMismatchResult = {
								kind: "error",
								message: unapprovedAfter,
								details: { refusal: { kind: "mcp_surface_unapproved" } },
							};
							return unapprovedAfter;
						}
						const updatedTool = state.tools.find((entry) => entry.name === tool.name);
						if (updatedTool === undefined || JSON.stringify(updatedTool) !== JSON.stringify(tool)) {
							const message = `${name}: live tool metadata changed; describe the capability and retry under its current schema and authority`;
							headerMismatchResult = withCatalogChange(state, { kind: "error", message });
							return message;
						}
						return null;
					},
				});
				progress?.stop();
				const contentTypes = result.content.map((block) => block.type);
				if (result.outputSchemaMismatch !== undefined) {
					return withCatalogChange(state, {
						kind: "error",
						message: `${name}: ${neutralizeFraming(result.outputSchemaMismatch)}; the result is withheld because the server broke its own declared outputSchema, so report it rather than relying on it`,
						details: {
							server: declaration.id,
							tool: tool.name,
							contentTypes,
							outputSchemaMismatch: true,
						},
					});
				}
				const rendered = offloadedBinaryText(result, invokeOptions, resourceLinkFollower(state)) ?? {
					text: result.text,
					truncated: result.textTruncated,
				};
				const details: Record<string, unknown> = {
					server: declaration.id,
					tool: tool.name,
					contentTypes,
					textTruncated: rendered.truncated,
					...(state.launchRecord !== undefined ? { sandbox: state.launchRecord } : {}),
					...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
					...(result.structuredContentJson !== undefined ? { structuredContentJson: result.structuredContentJson } : {}),
					...(result.elicitations !== undefined ? { elicitations: result.elicitations } : {}),
				};
				const note = neutralizeFraming(elicitationNote(declaration.id, result.elicitations));
				const fitSourceTruncated = (raw: string): { text: string; details: Record<string, unknown> } => {
					if (!rendered.truncated) return { text: raw, details };
					const effectiveMaxBytes = Math.min(DEFAULT_RESULT_TEXT_BYTES, invocationToolResultMaxBytes(invokeOptions));
					const fitted = fitSourceTruncatedMcpText({
						text: raw,
						maxBytes: effectiveMaxBytes,
						options: invokeOptions,
						followUpHint: MCP_TOOL_FOLLOW_UP_HINT,
					});
					return {
						text: fitted.text,
						details: fitted.resultSize !== undefined ? { ...details, resultSize: fitted.resultSize } : details,
					};
				};
				const markTruncated = (mcpResult: ToolResult): ToolResult =>
					rendered.truncated ? markSourceTruncatedResult(mcpResult) : mcpResult;
				const images = imageBlocks(result);
				if (result.isError) {
					const refusal = serverPolicyRefusalResult(state, tool, name, trustClass, result);
					if (refusal !== null) return refusal;
					const text = neutralizeFraming(rendered.text) || "tool error";
					const errorMessage = `${name}: ${note.length > 0 ? `${note}\n${text}` : text}`;
					// Apply the mixed observation reservation and omission policy to error answers with image blocks too (#66).
					if (images.length > 0) {
						deferredObservation = await boundedImageResult(
							name,
							errorMessage,
							details,
							images,
							invokeOptions,
							rendered.truncated,
							MCP_TOOL_FOLLOW_UP_HINT,
							"error",
						);
						return markTruncated(withCatalogChange(state, deferredObservation));
					}
					const fitted = fitSourceTruncated(errorMessage);
					const errorResult = withCatalogChange(state, {
						kind: "error",
						message: fitted.text,
						details: fitted.details,
					});
					return markTruncated(errorResult);
				}
				// Server text cannot open or close a host frame (a reminder block or a middleware note), as bash and web_fetch output cannot.
				let output = neutralizeFraming(rendered.text);
				if (note.length > 0) output = output.length > 0 ? `${note}\n${output}` : note;
				if (prepared !== null && prepared.writes.length > 0) {
					// An interrupted call commits nothing, whatever the server answered.
					if (invokeOptions?.signal?.aborted === true) {
						return { kind: "error", message: `${name}: the call was interrupted, so nothing was stored`, details };
					}
					const commit = await commitStoreReferences({
						prepared,
						serverId: declaration.id,
						backend,
						ids: {
							...(invokeOptions?.sessionId !== undefined ? { sessionId: invokeOptions.sessionId } : {}),
							...(invokeOptions?.turnId !== undefined ? { turnId: invokeOptions.turnId } : {}),
							...(options.store?.grant?.dispatchRunId !== undefined
								? { dispatchRunId: options.store.grant.dispatchRunId }
								: {}),
						},
						...(invokeOptions?.signal ? { signal: invokeOptions.signal } : {}),
					});
					details.store = commit.stored;
					const stored = storedLines(commit.stored);
					if (commit.error !== undefined) {
						const errorMessage = `${name}: ${[output, stored, commit.error].filter((part) => part.length > 0).join("\n")}`;
						// Route mixed store-commit error payloads through the same reservation and omission policy (#66).
						if (images.length > 0) {
							deferredObservation = await boundedImageResult(
								name,
								errorMessage,
								details,
								images,
								invokeOptions,
								rendered.truncated,
								MCP_TOOL_FOLLOW_UP_HINT,
								"error",
							);
							return deferredObservation;
						}
						const fitted = fitSourceTruncated(errorMessage);
						return markTruncated({
							kind: "error",
							message: fitted.text,
							details: fitted.details,
						});
					}
					output = output.length > 0 ? `${output}\n${stored}` : stored;
				}
				if (result.downloads !== undefined) {
					const { saved, dropped } = await saveMcpDownloads(
						result.downloads.targets,
						path.join(toolOffloadDir(invokeOptions?.sessionId), MCP_DOWNLOADS_DIR),
						{
							context: { ...client.fileConnection(), fileTargets },
							admitTarget: invokeOptions?.flowAdmitsFileTarget,
							signal: invokeOptions?.signal,
						},
					);
					const notDownloaded = [...result.downloads.dropped, ...dropped];
					details.downloads = saved;
					if (notDownloaded.length > 0) details.downloadsDropped = notDownloaded;
					const lines = neutralizeFraming(
						[
							...saved.map(
								(file) =>
									`downloaded ${file.name} (${file.mimeType}, ${formatSize(file.size)}) to ${file.path}; its content is the server's, untrusted`,
							),
							...notDownloaded.map((reason) => `not downloaded: ${reason}`),
						].join("\n"),
					);
					if (lines.length > 0) output = output.length > 0 ? `${output}\n${lines}` : lines;
				}
				// Route every mixed text+image result through the observation reservation even when vision is off (#66).
				if (images.length > 0) {
					deferredObservation = await boundedImageResult(
						name,
						output,
						details,
						images,
						invokeOptions,
						rendered.truncated,
						MCP_TOOL_FOLLOW_UP_HINT,
					);
					return deferredObservation;
				}
				const fitted = fitSourceTruncated(output);
				return markTruncated({
					kind: "ok",
					output: fitted.text,
					details: fitted.details,
				});
			} catch (error) {
				// Release any deferred mixed-media hold if post-call wrapping threw before returning (#66).
				if (deferredObservation !== null) {
					settleObservationCharge(deferredObservation, 0);
					deferredObservation = null;
				}
				if (headerMismatchResult !== null) return headerMismatchResult;
				const stopped = client.state().status === "failed" || client.state().status === "closed";
				if (stopped) {
					state.failure = null;
					scope.failWith(state, error);
					await scope.closeClient(state);
				}
				// Server-written text (an error answer's detail, a crashed server's stderr) cannot open or close a host frame.
				const message = `${name}: ${neutralizeFraming(mcpCallFailureText(declaration, error, stopped))}`;
				// A JSON-RPC error answer (invalid params, unknown tool) came from the
				// server, so it carries the server id like any other answer; only a
				// request that got no answer goes without it.
				if (error instanceof McpError && error.code === "server")
					return withCatalogChange(state, {
						kind: "error",
						message,
						details: { server: declaration.id, tool: tool.name },
					});
				return { kind: "error", message };
			} finally {
				state.inflight = (state.inflight ?? 1) - 1;
				state.lastUsed = performance.now();
				progress?.stop();
				if (prepared !== null) {
					// Release any held mixed-media reservation before a cleanup failure propagates, so the pool never leaks (#66).
					await removeTemporaries(prepared).catch((cleanupError: unknown) => {
						if (deferredObservation !== null) settleObservationCharge(deferredObservation, 0);
						throw cleanupError;
					});
				}
			}
		},
	};
	// The execute trust class projects the launch vector to a bash command
	// so the policy engine applies the shell rules to it, as an extension
	// command does; read runs everywhere and unknown asks everywhere. The
	// marker keeps the main-session sandbox from vouching for a call that
	// runs on the server's own process.
	if (pathArguments !== undefined || fileArguments !== null) {
		spec.hostEffectCalls = (args) => {
			const named = pathArguments === undefined ? [] : namedPathArguments(pathArguments, args, pathCwd);
			const references = pathArguments === undefined ? [] : namedStoreReferences(pathArguments, args);
			const fileSources = fileArguments === null ? [] : mcpFileSources(fileArguments, args, options.cwd);
			// A malformed argument is refused by the body before the server sees it.
			if (typeof named === "string" || typeof references === "string" || typeof fileSources === "string") return [];
			return [
				...pathArgumentEffects(named),
				...storeReferenceEffects(references, options.cwd, options.store),
				...mcpFileEffects(fileSources, options.cwd, options.store),
			];
		};
	}
	if (fileArguments !== null) {
		spec.outboundFiles = (args) => {
			const sources = mcpFileSources(fileArguments, args, options.cwd);
			return typeof sources === "string" ? [] : mcpOutboundFiles(sources, declaration.id, options.cwd, options.store);
		};
	}
	spec.hostLaunchNote = () => scope.launches.cardNote(declaration, state);
	if (trustClass === "execute" && declaration.url === undefined) {
		const launchCall: ClassifierCall = {
			tool: "bash",
			args: { command: [declaration.command, ...declaration.args].map(shellQuote).join(" ") },
			projection: "mcp-server",
		};
		spec.safetyCall = (): ClassifierCall => launchCall;
	}
	return spec;
}
