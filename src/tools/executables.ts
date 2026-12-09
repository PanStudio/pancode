// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { findExecutableOnPath } from "../lib/programs/resolve.js";

export function resolveFdBinary(): string | null {
	return findExecutableOnPath("fd") ?? findExecutableOnPath("fdfind");
}

export function resolveRgBinary(): string | null {
	return findExecutableOnPath("rg");
}
