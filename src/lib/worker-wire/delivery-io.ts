// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The filesystem calls both ends of an SSH delivery write durable files with, replaceable one by one in fault tests. */
import {
	closeSync,
	constants as fsConstants,
	fsyncSync,
	mkdirSync,
	openSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { retryRefusedSync } from "../../core/safe-resource-write.js";

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export interface DeliveryIo {
	openSync(path: string, flags: number, mode?: number): number;
	writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
	fsyncFileSync(fd: number): void;
	closeSync(fd: number): void;
	renameSync(oldPath: string, newPath: string): void;
	fsyncDirSync(dirPath: string): void;
	unlinkSync(path: string): void;
	mkdirSync(dirPath: string, mode: number): void;
}

export function resolveDeliveryIo(overrides?: Partial<DeliveryIo>): DeliveryIo {
	return {
		openSync: overrides?.openSync ?? ((target, flags, mode) => openSync(target, flags, mode)),
		writeSync: overrides?.writeSync ?? ((fd, buffer, offset, length) => writeSync(fd, buffer, offset, length)),
		fsyncFileSync: overrides?.fsyncFileSync ?? ((fd) => fsyncSync(fd)),
		closeSync: overrides?.closeSync ?? ((fd) => closeSync(fd)),
		renameSync: overrides?.renameSync ?? ((oldPath, newPath) => retryRefusedSync(() => renameSync(oldPath, newPath))),
		fsyncDirSync:
			overrides?.fsyncDirSync ??
			((dirPath) => {
				const fd = openSync(dirPath, fsConstants.O_RDONLY | O_NOFOLLOW);
				try {
					fsyncSync(fd);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					// Windows has no directory flush and answers EPERM.
					if (code !== "EINVAL" && code !== "EROFS" && code !== "EPERM") throw error;
				} finally {
					closeSync(fd);
				}
			}),
		unlinkSync: overrides?.unlinkSync ?? ((target) => unlinkSync(target)),
		mkdirSync: overrides?.mkdirSync ?? ((dirPath, mode) => mkdirSync(dirPath, { mode })),
	};
}
