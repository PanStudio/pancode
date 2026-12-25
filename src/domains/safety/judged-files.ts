// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import * as fs from "node:fs";
import { isOutOfSight } from "../../core/path-canonical.js";

/**
 * The file calls of a judgement. They answer for a path on another computer without asking that computer (`judgeByText`):
 * it cannot be read, or it is not there where the caller wants no error.
 */
function inSight<T>(ask: T): T {
	const call = ask as (target: string, options?: unknown, ...rest: unknown[]) => unknown;
	return ((target: string, options?: { throwIfNoEntry?: boolean }, ...rest: unknown[]) => {
		if (!isOutOfSight(target)) return call(target, options, ...rest);
		if (options?.throwIfNoEntry === false) return undefined;
		throw Object.assign(new Error(`'${target}' is on another computer and was not looked at`), { code: "EHOSTUNREACH" });
	}) as T;
}

export const accessSync = inSight(fs.accessSync);
export const lstatSync = inSight(fs.lstatSync);
export const openSync = inSight(fs.openSync);
export const readdirSync = inSight(fs.readdirSync);
export const readFileSync = inSight(fs.readFileSync);
export const statSync = inSight(fs.statSync);
export const existsSync = (target: string): boolean => !isOutOfSight(target) && fs.existsSync(target);
export const globSync = (pattern: string, options: { cwd: string }): string[] =>
	isOutOfSight(pattern) || isOutOfSight(options.cwd) ? [] : fs.globSync(pattern, options);
