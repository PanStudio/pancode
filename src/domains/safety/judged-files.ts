// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import fs from "node:fs";
import { isOutOfSight } from "../../core/path-canonical.js";

/**
 * The file calls of a judgement. They answer for a path on another computer without asking that computer (`judgeByText`):
 * it cannot be read, or it is not there where the caller wants no error.
 */
function inSight<K extends "accessSync" | "lstatSync" | "openSync" | "readdirSync" | "readFileSync" | "statSync">(
	name: K,
): (typeof fs)[K] {
	return ((target: string, options?: { throwIfNoEntry?: boolean }, ...rest: unknown[]) => {
		// Taken at the call, so that a function unread-links.ts replaced is the one that answers.
		const call = fs[name] as (target: string, options?: unknown, ...rest: unknown[]) => unknown;
		if (!isOutOfSight(target)) return call(target, options, ...rest);
		if (options?.throwIfNoEntry === false) return undefined;
		throw Object.assign(new Error(`'${target}' is on another computer and was not looked at`), { code: "EHOSTUNREACH" });
	}) as (typeof fs)[K];
}

export const accessSync = inSight("accessSync");
export const lstatSync = inSight("lstatSync");
export const openSync = inSight("openSync");
export const readdirSync = inSight("readdirSync");
export const readFileSync = inSight("readFileSync");
export const statSync = inSight("statSync");
export const existsSync = (target: string): boolean => !isOutOfSight(target) && fs.existsSync(target);
export const globSync = (pattern: string, options: { cwd: string }): string[] =>
	isOutOfSight(pattern) || isOutOfSight(options.cwd) ? [] : fs.globSync(pattern, options);
