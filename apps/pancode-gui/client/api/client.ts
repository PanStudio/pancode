// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Problem } from "../../contracts/common.js";
import type { machinePrefix } from "../../contracts/pages.js";
import { type Input, type Output, type Route, routes } from "../../contracts/runtime-routes.js";
import { tokenRejected } from "./auth-state.js";
import { clock } from "./clock.js";
import { CredentialProblem, type Credentials, createCredentials, unauthorizedProblem } from "./credentials.js";
import type { LaunchSecret } from "./token.js";

export class ApiProblem extends Error {
	constructor(readonly problem: Problem) {
		super(problem.detail);
	}
}
/** The server's problem code, or undefined for any other failure. */
export function problemCode(error: unknown): string | undefined {
	return error instanceof ApiProblem ? error.problem.code : undefined;
}
/** A readable message from an API problem or any other thrown value. */
export function problemText(error: unknown): string {
	return error instanceof ApiProblem
		? error.problem.detail || error.problem.title
		: error instanceof Error
			? error.message
			: String(error);
}
/**
 * The document's machine selection pins both API calls and event streams through `/m/<id>`;
 * this machine's own app needs no prefix or endpoint. `credentials` is the
 * document's one holder, shared with the unprefixed client, because this app issues every credential
 * and ticket the browser holds, whichever server the call reaches.
 */
export function createClient(
	launch: LaunchSecret = {},
	fetcher: typeof fetch = fetch,
	machine: ReturnType<typeof machinePrefix> = null,
	credentials: Credentials = createCredentials(launch, fetcher),
) {
	const prefix = machine ? `/m/${machine.id}` : "";
	const boundQuery = (query = new URLSearchParams()) => {
		if (machine) {
			if (!machine.endpoint) throw new Error("Select the remote host again from Hosts.");
			query.set("pancodeEndpoint", machine.endpoint);
		}
		return query;
	};
	let epoch: string | undefined;
	let grantReader: ((sessionId: string) => string | undefined) | null = null;
	const mintStreamTicket = async (): Promise<string> => {
		try {
			return await credentials.ticket();
		} catch (error) {
			throw error instanceof CredentialProblem ? new ApiProblem(error.problem) : error;
		}
	};
	return {
		/** Whether this document opened with anything that can open a client. */
		signedIn: credentials.available(),
		prefix,
		credentials,
		/** The registered host this client addresses, or null for this machine. */
		machine: machine?.id ?? null,
		currentEpoch: () => epoch ?? null,
		/** The event stream establishes which server may answer reads in this document (GUI-03). */
		adoptEpoch(value: string) {
			epoch = value;
		},
		/** Reads the currently observed host grant for a session once synchronously at action initiation. */
		bindGrantReader(reader: ((sessionId: string) => string | undefined) | null) {
			grantReader = reader;
		},
		/** The event stream's address: a ticket from this app opens it, never a bearer in the URL. */
		async eventsUrl(after?: string) {
			const query = boundQuery();
			query.set("ticket", await mintStreamTicket());
			if (after !== undefined) query.set("after", after);
			return `${prefix}${routes.events.path}?${query}`;
		},
		/** Observer stream for a live session held by another process (defaults to passive observer), authenticated by single-use ticket. */
		async observeSessionUrl(workspaceId: string, sessionId: string, role?: "observer" | "approver" | "pair") {
			const query = boundQuery();
			query.set("ticket", await mintStreamTicket());
			if (role !== undefined && role !== "observer") query.set("role", role);
			const path = routes.observeSession.path
				.replace(":id", encodeURIComponent(workspaceId))
				.replace(":sessionId", encodeURIComponent(sessionId));
			return `${prefix}${path}?${query}`;
		},
		/** `signal` cancels the request itself; a cancelled call rejects with the abort, never as "server unavailable". */
		async call<R extends Route>(
			route: R,
			input: Input<R>,
			key?: string,
			signal?: AbortSignal,
			expectedEpoch?: string,
			grantId?: string | null,
		): Promise<Output<R>> {
			// A refused link only recovers through a fresh one, so nothing else is read in this document.
			if (tokenRejected()) throw new ApiProblem(unauthorizedProblem());
			// Retained requests pin their original preflight epoch. The server checks it before
			// admitting a write, including a restart that raced the preflight response.
			const commandEpoch = expectedEpoch ?? epoch;
			const sessionParam =
				route.method !== "GET" && route.path.startsWith("/api/sessions/:id") && route.path !== "/api/sessions/:id/control"
					? (input.params as Record<string, unknown>).id
					: undefined;
			// Explicit `null` means the originating action had no grant: never fall back to a fresh cached grant.
			const commandGrant =
				grantId !== undefined
					? (grantId ?? undefined)
					: typeof sessionParam === "string"
						? grantReader?.(sessionParam)
						: undefined;
			const path = route.path.replace(/:([A-Za-z0-9]+)/g, (_, name: string) =>
				encodeURIComponent(String((input.params as Record<string, unknown>)[name])),
			);
			const query = new URLSearchParams();
			const idempotency = crypto.randomUUID();
			for (const [name, value] of Object.entries(input.query as Record<string, unknown>)) {
				if (value !== undefined) query.set(name, String(value));
			}
			boundQuery(query);
			let response: Response | undefined;
			// A 401 means the server refused the credential before handling the request, so a retry with a
			// fresh one cannot run it twice. A second refusal, or the exchange's own, settles it.
			for (let attempt = 0; attempt < 2; attempt += 1) {
				let bearer: string;
				try {
					bearer = await credentials.bearer();
				} catch (error) {
					throw error instanceof CredentialProblem ? new ApiProblem(error.problem) : error;
				}
				try {
					response = await fetcher(`${prefix}${path}${query.size ? `?${query}` : ""}`, {
						method: route.method,
						mode: "same-origin",
						redirect: "error",
						headers: {
							Authorization: `Bearer ${bearer}`,
							...(route.method !== "GET" ? { "Content-Type": "application/json", "Idempotency-Key": key ?? idempotency } : {}),
							...(route.method !== "GET" && commandEpoch !== undefined ? { "X-Pancode-Epoch": commandEpoch } : {}),
							...(route.method !== "GET" && commandGrant !== undefined ? { "X-Pancode-Grant-Id": commandGrant } : {}),
						},
						...(route.method !== "GET" ? { body: JSON.stringify(input.body) } : {}),
						...(signal ? { signal } : {}),
					});
				} catch (error) {
					if (signal?.aborted) throw signal.reason ?? error;
					throw new ApiProblem({
						type: "urn:pancode:problem:unavailable",
						title: "Server unavailable",
						status: 503,
						code: "unavailable",
						detail: "Cannot reach PanCode. Check that the server is running.",
						instance: "browser",
					});
				}
				clock.adopt(response.headers.get("date"));
				// 421 (wrong host) is also "unauthorized" but says nothing about the credential.
				if (response.status !== 401) break;
				credentials.refused(bearer);
				if (attempt === 0) await response.body?.cancel().catch(() => {});
			}
			if (!response) throw new ApiProblem(unauthorizedProblem());
			if (!response.ok) throw new ApiProblem((await response.json()) as Problem);
			const value = (await response.json()) as Output<R>;
			if (signal?.aborted) throw signal.reason;
			const responseEpoch = response.headers.get("X-Pancode-Epoch");
			if (epoch !== undefined && responseEpoch !== null && responseEpoch !== epoch)
				throw new ApiProblem({
					type: "urn:pancode:problem:unavailable",
					title: "Server changed",
					status: 503,
					code: "unavailable",
					detail: "PanCode restarted while this request was in flight. Refresh the session before continuing.",
					instance: "browser",
				});
			return value;
		},
	};
}
export type Client = ReturnType<typeof createClient>;
export const emptyInput = { params: {}, query: {}, body: {} };
