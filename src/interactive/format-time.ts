// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The formatters live in src/core/format-time.ts so the /views artifact
// providers in src/session-control/view-artifacts/ render the same local
// times for the terminal and for ACP clients (ACP ask 03).
export * from "../core/format-time.js";
