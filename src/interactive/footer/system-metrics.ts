// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Read-only local OS counters. No subprocesses, server probes, or renderer I/O. */
import { readdir, readFile } from "node:fs/promises";
import { cpus, freemem, platform, release, totalmem } from "node:os";

export interface LocalMachineMetrics {
	scope: string;
	sampledAt: number;
	cpuPercent: number | null;
	processRssBytes: number;
	hostFreeBytes: number;
	hostTotalBytes: number;
	network: { name: string; receivedPerSecond: number; sentPerSecond: number } | null;
	disk: { name: string; readPerSecond: number; writtenPerSecond: number } | null;
	gpu: {
		name: string;
		busyPercent: number | null;
		usedBytes: number | null;
		totalBytes: number | null;
		loadNote?: string;
	} | null;
	gpuAbsent?: boolean;
}
type Pair = { first: number; second: number };
function counterRate(current: number, previous: number, elapsedMs: number): number | null {
	return elapsedMs > 0 && current >= previous && Number.isFinite(current) && Number.isFinite(previous)
		? ((current - previous) * 1000) / elapsedMs
		: null;
}
function networkCounters(text: string): Map<string, Pair> {
	const result = new Map<string, Pair>();
	for (const line of text.split("\n")) {
		const [raw, values] = line.split(":");
		const name = raw?.trim();
		if (!name || name === "lo" || !values) continue;
		const fields = values.trim().split(/\s+/).map(Number);
		if (fields.length >= 16 && Number.isFinite(fields[0]) && Number.isFinite(fields[8]))
			result.set(name, { first: fields[0] ?? 0, second: fields[8] ?? 0 });
	}
	return result;
}
function diskCounters(text: string, devices: ReadonlySet<string>): Map<string, Pair> {
	const result = new Map<string, Pair>();
	for (const line of text.trim().split("\n")) {
		const fields = line.trim().split(/\s+/);
		const name = fields[2];
		if (!name || !devices.has(name) || /^(loop|ram|zram)/.test(name)) continue;
		const read = Number(fields[5]);
		const written = Number(fields[9]);
		if (Number.isFinite(read) && Number.isFinite(written)) result.set(name, { first: read * 512, second: written * 512 });
	}
	return result;
}
function busiest(current: Map<string, Pair>, previous: Map<string, Pair>, elapsed: number) {
	const rates = [...current].flatMap(([name, value]) => {
		const before = previous.get(name);
		if (!before) return [];
		const first = counterRate(value.first, before.first, elapsed);
		const second = counterRate(value.second, before.second, elapsed);
		return first === null || second === null ? [] : [{ name, first, second }];
	});
	return rates.sort((a, b) => b.first + b.second - a.first - a.second)[0] ?? null;
}
const read = (path: string) => readFile(path, "utf8").catch(() => null);
const numeric = async (path: string) => {
	const raw = await read(path);
	if (raw === null || raw.trim() === "") return null;
	const value = Number(raw.trim());
	return Number.isFinite(value) && value >= 0 ? value : null;
};
interface GpuProbeResult {
	gpu: LocalMachineMetrics["gpu"];
	absent: boolean;
}

const NVIDIA_LOAD_NOTE = "load not read (run nvidia-smi)";

async function readNvidiaProcGpu(): Promise<{ gpu: LocalMachineMetrics["gpu"]; inspectable: boolean }> {
	let inspectable = true;
	let gpuDirs: string[] = [];
	try {
		gpuDirs = (await readdir("/proc/driver/nvidia/gpus")).sort().slice(0, 8);
	} catch (error) {
		// `/proc/driver/nvidia/gpus` is absent when the proprietary NVIDIA driver is not loaded;
		// non-ENOENT errors (e.g. restricted procfs) mean driver presence could not be determined.
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") inspectable = false;
	}
	for (const entry of gpuDirs) {
		try {
			const info = await readFile(`/proc/driver/nvidia/gpus/${entry}/information`, "utf8");
			const match = /^Model:[ \t]*(.+)$/mu.exec(info);
			const model = match?.[1]?.trim();
			if (model) {
				return {
					gpu: {
						name: model,
						busyPercent: null,
						usedBytes: null,
						totalBytes: null,
						loadNote: NVIDIA_LOAD_NOTE,
					},
					inspectable: true,
				};
			}
		} catch {
			// A procfs GPU entry can vanish or deny access; try remaining entries and the driver version file.
		}
	}
	try {
		const version = await readFile("/proc/driver/nvidia/version", "utf8");
		if (version.trim() !== "") {
			return {
				gpu: {
					name: "NVIDIA",
					busyPercent: null,
					usedBytes: null,
					totalBytes: null,
					loadNote: NVIDIA_LOAD_NOTE,
				},
				inspectable: true,
			};
		}
	} catch (error) {
		// `/proc/driver/nvidia/version` is absent when no NVIDIA kernel module is loaded;
		// non-ENOENT errors mean driver presence could not be determined.
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") inspectable = false;
	}
	return { gpu: null, inspectable: inspectable && gpuDirs.length === 0 };
}

async function gpuMetrics(): Promise<GpuProbeResult> {
	let drmInspectable = true;
	let cards: string[] = [];
	try {
		cards = (await readdir("/sys/class/drm")).filter((name) => /^card\d+$/.test(name)).slice(0, 8);
	} catch (error) {
		// `/sys/class/drm` is absent on hosts with no DRM subsystem; non-ENOENT errors mean we cannot tell.
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") drmInspectable = false;
	}
	const samples = await Promise.all(
		cards.map(async (name) => {
			const root = `/sys/class/drm/${name}/device`;
			const [busyPercent, usedBytes, totalBytes] = await Promise.all([
				numeric(`${root}/gpu_busy_percent`),
				numeric(`${root}/mem_info_vram_used`),
				numeric(`${root}/mem_info_vram_total`),
			]);
			return { name, busyPercent, usedBytes, totalBytes };
		}),
	);
	const drmGpu =
		samples
			.filter((s) => s.busyPercent !== null || s.usedBytes !== null)
			.sort((a, b) => (b.busyPercent ?? -1) - (a.busyPercent ?? -1))[0] ?? null;
	if (drmGpu !== null) return { gpu: drmGpu, absent: false };

	const nvidia = await readNvidiaProcGpu();
	if (nvidia.gpu !== null) return { gpu: nvidia.gpu, absent: false };

	return { gpu: null, absent: drmInspectable && nvidia.inspectable && cards.length === 0 };
}
export function createLocalMachineSampler(onUpdate: () => void) {
	let snapshot: LocalMachineMetrics | null = null;
	let disposed = false;
	let active = false;
	let generation = 0;
	let timer: ReturnType<typeof setInterval> | null = null;
	let pending = false;
	let previous: { at: number; cpu: Pair; network: Map<string, Pair>; disk: Map<string, Pair> } | null = null;
	const sample = async () => {
		if (disposed || !active || pending) return;
		const sampleGeneration = generation;
		pending = true;
		try {
			const at = performance.now();
			const cpu = cpus().reduce(
				(sum, c) => ({
					first: sum.first + c.times.idle,
					second: sum.second + Object.values(c.times).reduce((a, b) => a + b, 0),
				}),
				{ first: 0, second: 0 },
			);
			const linux = platform() === "linux";
			const [netText, diskText, devices, gpuResult] = await Promise.all([
				linux ? read("/proc/net/dev") : null,
				linux ? read("/proc/diskstats") : null,
				linux ? readdir("/sys/block").catch(() => []) : [],
				linux ? gpuMetrics() : null,
			]);
			const network = networkCounters(netText ?? "");
			const disk = diskCounters(diskText ?? "", new Set(devices));
			const elapsed = previous ? at - previous.at : 0;
			const netRate = previous ? busiest(network, previous.network, elapsed) : null;
			const diskRate = previous ? busiest(disk, previous.disk, elapsed) : null;
			const totalDelta = previous ? cpu.second - previous.cpu.second : 0;
			const idleDelta = previous ? cpu.first - previous.cpu.first : 0;
			if (disposed || !active || sampleGeneration !== generation) return;
			snapshot = {
				scope: linux && /microsoft/i.test(release()) ? "WSL guest" : "local OS",
				sampledAt: Date.now(),
				cpuPercent:
					totalDelta > 0 && idleDelta >= 0 ? Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)) : null,
				processRssBytes: process.memoryUsage.rss(),
				hostFreeBytes: freemem(),
				hostTotalBytes: totalmem(),
				network: netRate ? { name: netRate.name, receivedPerSecond: netRate.first, sentPerSecond: netRate.second } : null,
				disk: diskRate ? { name: diskRate.name, readPerSecond: diskRate.first, writtenPerSecond: diskRate.second } : null,
				gpu: gpuResult?.gpu ?? null,
				...(gpuResult?.absent ? { gpuAbsent: true } : {}),
			};
			previous = { at, cpu, network, disk };
			onUpdate();
		} finally {
			pending = false;
			// A page switch can invalidate an in-flight sample and reopen Status
			// before it settles. Take a fresh sample for the new visible period.
			if (active && sampleGeneration !== generation) tick();
		}
	};
	const tick = () => {
		void sample().catch(() => {
			if (active) snapshot = null;
		});
	};
	return {
		snapshot: () => snapshot,
		setActive(next: boolean): void {
			if (disposed || active === next) return;
			active = next;
			generation += 1;
			snapshot = null;
			previous = null;
			if (timer !== null) clearInterval(timer);
			timer = null;
			if (!active) return;
			timer = setInterval(tick, 2000);
			timer.unref();
			tick();
		},
		dispose: () => {
			disposed = true;
			active = false;
			generation += 1;
			if (timer !== null) clearInterval(timer);
			timer = null;
			snapshot = null;
		},
	};
}
