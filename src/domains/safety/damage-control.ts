// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Rule-driven hard-block interceptor. Rules are loaded from
 * `damage-control-rules.yaml` by rule-pack-loader and compiled once at load;
 * this module holds the rule and match data shapes.
 */

export interface DamageControlRule {
	id: string;
	description: string;
	pattern: RegExp;
	class: string;
	block: boolean;
	ask?: boolean;
}

export interface DamageControlRuleset {
	version: number;
	rules: ReadonlyArray<DamageControlRule>;
}

export interface DamageControlMatch {
	ruleId: string;
	reason: string;
	actionClass: string;
	block: boolean;
	ask?: boolean;
}
