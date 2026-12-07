// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Re-export of the pure, zero-I/O startup workspace classifier kept at the CLI path so
 * plain project launches classify a directory without loading `select.js`, `chalk`, or `node:readline`.
 */
export { type WorkspaceConcern, workspaceConcern } from "../core/workspace-concern.js";
