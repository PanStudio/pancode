// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { AcpConnection } from "./wire.js";

export { AcpConnectionProbe as ConnectionProbe, AcpModelsListResult as SessionModels } from "./wire.js";

export const SessionConnections = Type.Object(
	{
		connections: Type.Array(Type.Pick(AcpConnection, ["id", "runtime", "models", "thinkingLevels", "isOrchestrator"]), {
			maxItems: 64,
		}),
		truncated: Type.Boolean(),
	},
	{ additionalProperties: false },
);
