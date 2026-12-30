import { readFileSync } from "node:fs";
import { parseCpuList } from "./pin.ts";

export interface CpuTicks {
  total: number;
  steal: number;
}

/**
 * Parses `/proc/stat` into total and hypervisor-steal jiffies for either a
 * specific set of logical CPUs (`cpu0`, `cpu1`, ...) or the aggregate `cpu`
 * line when `cpus` is omitted or none of the requested CPUs are present.
 */
export function parseProcStatSteal(procStat: string, cpus?: readonly number[]): CpuTicks | undefined {
  const wanted = cpus && cpus.length > 0 ? new Set(cpus) : undefined;
  let aggregate: CpuTicks | undefined;
  let matched = 0;
  let total = 0;
  let steal = 0;

  for (const line of procStat.split("\n")) {
    const match = /^cpu(\d*)\s+(.+)$/.exec(line);
    if (!match) continue;
    const fields = match[2].trim().split(/\s+/).map(Number);
    // Linux /proc/stat columns: user, nice, system, idle, iowait, irq, softirq, steal, [guest, guest_nice]
    if (fields.length < 8 || fields.slice(0, 8).some((n) => !Number.isFinite(n) || n < 0)) continue;
    // Note: guest and guest_nice (fields 8, 9) are already included in user and nice by the kernel.
    const rowTotal = fields.slice(0, 8).reduce((sum, n) => sum + n, 0);
    const rowSteal = fields[7];
    if (match[1] === "") {
      aggregate = { total: rowTotal, steal: rowSteal };
    } else if (wanted && wanted.has(Number(match[1]))) {
      matched++;
      total += rowTotal;
      steal += rowSteal;
    }
  }

  if (wanted && matched > 0) return { total, steal };
  return aggregate;
}

/** Computes hypervisor steal percentage (0..100) between two snapshots. */
export function computeStealPct(before: CpuTicks | undefined, after: CpuTicks | undefined): number | undefined {
  if (!before || !after) return undefined;
  const deltaTotal = after.total - before.total;
  const deltaSteal = after.steal - before.steal;
  if (deltaTotal <= 0 || deltaSteal < 0) return undefined;
  return Math.round((deltaSteal / deltaTotal) * 10000) / 100;
}

/**
 * Reads current `/proc/stat` CPU ticks on Linux, scoped to `cpuList` (e.g.
 * `"0-1,2-3"`) when provided. Returns undefined on non-Linux hosts.
 */
export function readCpuTicks(cpuList?: string, procStatPath = "/proc/stat"): CpuTicks | undefined {
  if (process.platform !== "linux" && procStatPath === "/proc/stat") return undefined;
  try {
    const text = readFileSync(procStatPath, "utf8");
    const cpus = cpuList ? parseCpuList(cpuList) : undefined;
    return parseProcStatSteal(text, cpus);
  } catch {
    return undefined;
  }
}
