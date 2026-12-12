// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export declare const MAX_BODY_BYTES = 1024;
export declare const MIN_PUBLISHED_COUNT = 20;

export interface CollectorOptions {
	dbPath?: string;
	now?: () => Date | number;
}

export interface CollectorRequest {
	method: string;
	url: string;
	headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
	body?: string | Uint8Array;
}

export interface CollectorResponse {
	status: number;
	headers: Readonly<Record<string, string>>;
	body: string;
}

export interface DailyStatsCounts {
	install?: number;
	upgrade?: number;
	active?: number;
}

export interface DailyActiveBreakdowns {
	version?: Record<string, number>;
	platform?: Record<string, number>;
	arch?: Record<string, number>;
}

export interface DailyStatsSnapshot {
	v: 1;
	day: string;
	counts: DailyStatsCounts;
	activeBy: DailyActiveBreakdowns;
}

export interface Collector {
	handleRequest(request: CollectorRequest): CollectorResponse;
	close(): void;
}

export declare function createCollector(options?: CollectorOptions): Collector;
