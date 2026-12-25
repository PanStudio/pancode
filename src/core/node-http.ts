// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `node:http` for the modules a start loads. An `import` of it reads every export to build the module's namespace, and
 * three of them (`WebSocket`, `CloseEvent`, `MessageEvent`) load the whole of Node's undici: 12 ms before the first
 * frame, for a client the session first needs when it sends a request.
 */
export const { createServer, get, request } = process.getBuiltinModule("node:http");
