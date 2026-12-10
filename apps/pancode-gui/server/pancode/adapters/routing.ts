// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Offline routing view fallback: resolved roles, active route set, and explanation lines from layered settings. */
import { buildRouteTableSnapshot } from "../../../../../src/core/route-rows.js";
import { readLayeredSettings } from "../../../../../src/core/settings-layers.js";
import { createMeasuredRouteOrderer } from "../../../../../src/domains/dispatch/index.js";
import type { AcpRoutesGetResult } from "../../../contracts/wire.js";

export function readRouting(cwd: string | null): AcpRoutesGetResult {
	return buildRouteTableSnapshot(readLayeredSettings(cwd).settings, {
		orderMeasured: createMeasuredRouteOrderer(),
	});
}
