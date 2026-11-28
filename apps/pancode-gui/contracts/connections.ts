// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { AcpTarget } from "./wire.js";

export { AcpTargetProbe as ConnectionProbe } from "./wire.js";

export const SessionConnections = Type.Object(
	{
		connections: Type.Array(Type.Pick(AcpTarget, ["id", "runtime", "models", "thinkingLevels", "isOrchestrator"]), {
			maxItems: 64,
		}),
		truncated: Type.Boolean(),
	},
	{ additionalProperties: false },
);
