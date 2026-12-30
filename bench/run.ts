import { spawnSync } from "node:child_process";
import { cpus, totalmem } from "node:os";
import { benchStartup, benchWarm, type Failed, type StartupResult, type WarmResult } from "./cold.ts";
import { k6Version, parseDurationMs, runLoad, runWarmup, type LoadResult, type MeasuredLoadResult } from "./k6.ts";
import { activePin, describePinning, resolvePinning, setActivePin, type CpuPin } from "./pin.ts";
import type { Scenario } from "./scenarios.ts";
import { build, ROOT, serverVersion, start, type RunOptions, type RunningServer, type ServerDef } from "./servers.ts";
import { computeStealPct, readCpuTicks, type CpuTicks } from "./steal.ts";
import { validate, type Validated } from "./validate.ts";

/** Maximum hypervisor CPU steal (%) allowed before a window is considered noisy. */
export const DEFAULT_MAX_STEAL_PCT = 1.0;
/** Extra attempts when a run is hit by hypervisor steal time. */
export const DEFAULT_STEAL_RETRIES = 2;

export interface BenchOptions extends RunOptions {
  vus: number;
  /** Total measured duration per scenario (split evenly across `samples` windows). */
  duration: string;
  /** Consecutive measured windows per scenario inside one warm k6 process. Defaults to 3. */
  samples?: number;
  warmup: string;
  /** Load put on every scenario after the server starts, before any measurement. "0" skips it. */
  serverWarmup: string;
  /** Max seconds for adaptive convergence warm-up on the primary scenario. Defaults to 25. */
  serverWarmupMaxSeconds?: number;
  /** Pause between scenarios so GC and socket teardown finish, ms. Defaults to 1000. */
  settleMs?: number;
  /** Cold starts timed per server by the startup benchmark. 0 skips it. */
  startupRuns: number;
  /** Fresh processes the warm-up benchmark puts under load per server. 0 skips it. */
  warmRuns: number;
  /** Seconds of load in each of those runs. */
  warmSeconds: number;
  /** The scenario both of them send. */
  coldScenario: Scenario;
  /** Validate responses only; skip the load test. */
  validateOnly: boolean;
  /** Pin the server and k6 to separate CPUs on Linux when possible. Defaults to true. */
  pin?: boolean;
}

export interface ScenarioResult extends Partial<LoadResult> {
  status: "ok" | "invalid" | "error";
  error?: string;
  /** Requests per second recorded in each measured window, in run order. */
  sampleRps?: number[];
  /** Relative spread across kept windows: median absolute deviation / median, 0..1. */
  rpsSpread?: number;
  /** Server memory right after the measured window, MiB. */
  memoryMb?: number;
  /** Server CPU time per request over the measured window, ms. */
  cpuMsPerRequest?: number;
  /** Average server CPU cores used over the measured window. */
  cpuCores?: number;
  /** Median host hypervisor CPU steal % across kept windows (Linux only). */
  stealPct?: number;
}

export interface ServerResult {
  name: string;
  displayName: string;
  language: string;
  http: string;
  url: string;
  version?: string;
  notes?: string;
  status: "ok" | "build-failed" | "start-failed";
  error?: string;
  /** How long the process that ran the scenarios took to start. One sample; `startup` has the benchmark. */
  startupMs?: number;
  startup?: StartupResult | Failed;
  warm?: WarmResult | Failed;
  scenarios: Record<string, ScenarioResult>;
}

export interface Results {
  meta: {
    date: string;
    commit?: string;
    runtime: string;
    vus: number;
    duration: string;
    /** Consecutive measured windows taken per scenario (median reported). */
    samples?: number;
    warmup: string;
    serverWarmup?: string;
    /** The scenario the startup and warm-up benchmarks send. */
    coldScenario?: string;
    startupRuns?: number;
    warmRuns?: number;
    warmSeconds?: number;
    cpus: string;
    memory: string;
    /** CPUs pinned to the server and to k6, when CPU pinning was active. */
    cpuset?: CpuPin;
    k6?: string;
    host: { platform: string; arch: string; cpu: string; cores: number; memoryGb: number };
  };
  scenarios: { name: string; title: string; description: string }[];
  servers: ServerResult[];
}

export interface WindowSample {
  load: MeasuredLoadResult;
  cpuMsPerRequest?: number;
  cpuCores?: number;
  stealPct?: number;
}

export function roundLoad(result: LoadResult): LoadResult {
  const r = (n: number) => Math.round(n * 100) / 100;
  const { avg, p50, p90, p95, p99, max } = result.latency;
  return {
    requests: result.requests,
    rps: r(result.rps),
    failRate: Math.round(result.failRate * 1e6) / 1e6,
    latency: { avg: r(avg), p50: r(p50), p90: r(p90), p95: r(p95), p99: r(p99), max: r(max) },
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Returns the pinned CPU list (both server and k6) for scoping /proc/stat steal checks. */
export function activeStealCpuList(): string | undefined {
  const pin = activePin();
  return pin ? `${pin.server},${pin.k6}` : undefined;
}

/**
 * Aggregates consecutive window samples into a single ScenarioResult, dropping
 * high-steal windows when enough clean windows remain and reporting the median
 * and MAD-based relative spread.
 */
export function aggregateSamples(
  samples: readonly WindowSample[],
  maxStealPct = DEFAULT_MAX_STEAL_PCT,
): {
  result: Omit<ScenarioResult, "status" | "memoryMb">;
  noisy: boolean;
  medianStealPct?: number;
} {
  const clean = samples.filter((s) => s.stealPct === undefined || s.stealPct <= maxStealPct);
  const minClean = Math.ceil(samples.length / 2);
  const noisy = clean.length < minClean;
  const kept = noisy ? [...samples] : clean;

  const rpsValues = kept.map((s) => s.load.rps);
  const medRps = median(rpsValues);
  const rpsSpread =
    kept.length > 1 && medRps > 0
      ? Math.round((median(rpsValues.map((v) => Math.abs(v - medRps))) / medRps) * 1e4) / 1e4
      : undefined;

  const load = roundLoad({
    requests: kept.reduce((sum, s) => sum + s.load.requests, 0),
    rps: medRps,
    failRate: Math.max(...samples.map((s) => s.load.failRate)),
    latency: {
      avg: median(kept.map((s) => s.load.latency.avg)),
      p50: median(kept.map((s) => s.load.latency.p50)),
      p90: median(kept.map((s) => s.load.latency.p90)),
      p95: median(kept.map((s) => s.load.latency.p95)),
      p99: median(kept.map((s) => s.load.latency.p99)),
      max: median(kept.map((s) => s.load.latency.max)),
    },
  });

  const cpuPerReqs = kept.flatMap((s) => (s.cpuMsPerRequest === undefined ? [] : [s.cpuMsPerRequest]));
  const cpuCoresList = kept.flatMap((s) => (s.cpuCores === undefined ? [] : [s.cpuCores]));
  const steals = kept.flatMap((s) => (s.stealPct === undefined ? [] : [s.stealPct]));
  const allSteals = samples.flatMap((s) => (s.stealPct === undefined ? [] : [s.stealPct]));

  const cpuMsPerRequest = cpuPerReqs.length ? Math.round(median(cpuPerReqs) * 1e4) / 1e4 : undefined;
  const cpuCores = cpuCoresList.length ? Math.round(median(cpuCoresList) * 1e3) / 1e3 : undefined;
  const stealPct = steals.length ? Math.round(median(steals) * 100) / 100 : undefined;
  const medianStealPct = allSteals.length ? Math.round(median(allSteals) * 100) / 100 : undefined;

  return {
    result: {
      ...load,
      sampleRps: samples.length > 1 ? samples.map((s) => Math.round(s.load.rps * 100) / 100) : undefined,
      rpsSpread,
      cpuMsPerRequest,
      cpuCores,
      stealPct,
    },
    noisy,
    medianStealPct,
  };
}

interface BoundarySnapshot {
  cpuMs?: number;
  ticks?: CpuTicks;
}

/** Measures one scenario across `samples` warm windows, retrying if host CPU steal spikes. */
async function measureScenario(
  running: RunningServer,
  validated: Validated,
  options: BenchOptions,
): Promise<Omit<ScenarioResult, "status" | "memoryMb">> {
  const samplesCount = Math.max(1, options.samples ?? 3);
  const totalMs = parseDurationMs(options.duration);
  const windowMs = Math.max(1000, Math.round(totalMs / samplesCount));
  const stealCpus = activeStealCpuList();

  let best: ReturnType<typeof aggregateSamples> | undefined;

  for (let attempt = 0; attempt <= DEFAULT_STEAL_RETRIES; attempt++) {
    const run = await runLoad<BoundarySnapshot>({
      url: running.url,
      vus: options.vus,
      ...validated,
      warmup: attempt === 0 ? options.warmup : "2s",
      duration: `${windowMs}ms`,
      windows: samplesCount,
      sampleBoundary: async () => ({
        cpuMs: await running.cpuMs(),
        ticks: readCpuTicks(stealCpus),
      }),
    });

    const windowSamples: WindowSample[] = run.windows.map((load, i) => {
      const before = run.boundaries[i];
      const after = run.boundaries[i + 1];
      const cpuDeltaMs =
        before?.cpuMs !== undefined && after?.cpuMs !== undefined && after.cpuMs >= before.cpuMs
          ? after.cpuMs - before.cpuMs
          : undefined;
      return {
        load,
        cpuMsPerRequest:
          cpuDeltaMs !== undefined && load.requests > 0 ? Math.round((cpuDeltaMs / load.requests) * 1e4) / 1e4 : undefined,
        cpuCores:
          cpuDeltaMs !== undefined && load.durationMs > 0
            ? Math.round((cpuDeltaMs / load.durationMs) * 1e3) / 1e3
            : undefined,
        stealPct: computeStealPct(before?.ticks, after?.ticks),
      };
    });

    const aggregated = aggregateSamples(windowSamples);
    if (
      !best ||
      (!aggregated.noisy && best.noisy) ||
      (aggregated.medianStealPct ?? Infinity) < (best.medianStealPct ?? Infinity)
    ) {
      best = aggregated;
    }
    if (!aggregated.noisy) break;
    if (attempt < DEFAULT_STEAL_RETRIES) await sleep(options.settleMs ?? 1000);
  }

  return best!.result;
}

/**
 * Warms a freshly started server: runs convergence-based warm-up on a
 * representative scenario so JIT runtimes reach steady state, then briefly
 * exercises every remaining scenario to populate document caches and code paths.
 */
export async function warmServer(
  url: string,
  scenarios: Scenario[],
  validatedMap: ReadonlyMap<string, Validated>,
  options: { vus: number; serverWarmup: string; serverWarmupMaxSeconds?: number; primaryScenario?: string },
): Promise<string> {
  const baseMs = parseDurationMs(options.serverWarmup);
  if (baseMs <= 0 || validatedMap.size === 0) return "skipped";

  const primary =
    scenarios.find((s) => s.name === (options.primaryScenario ?? "list-100") && validatedMap.has(s.name)) ??
    scenarios.find((s) => validatedMap.has(s.name));
  const maxSeconds = Math.max(6, options.serverWarmupMaxSeconds ?? 25);
  const perOtherMs = Math.min(baseMs, 3000);

  let primarySummary = "";
  if (primary) {
    try {
      const w = await runWarmup({
        url,
        vus: options.vus,
        ...validatedMap.get(primary.name)!,
        maxSeconds,
      });
      primarySummary = `${primary.name} ${w.seconds}s${w.converged ? " (converged)" : " (cap)"}`;
    } catch {
      // Measured pass reports any load errors.
    }
  }

  for (const scenario of scenarios) {
    if (scenario === primary) continue;
    const validated = validatedMap.get(scenario.name);
    if (!validated) continue;
    try {
      await runLoad({ url, vus: options.vus, ...validated, duration: `${perOtherMs}ms`, warmup: "0s", windows: 1 });
    } catch {
      // Measured pass reports any load errors.
    }
  }

  return primarySummary || "done";
}

/** Runs the startup and warm-up benchmarks, each on processes of its own. */
async function benchCold(server: ServerDef, result: ServerResult, options: BenchOptions): Promise<void> {
  const int = (n: number) => Math.round(n).toLocaleString("en-US");
  if (options.startupRuns > 0) {
    process.stdout.write("  startup ... ");
    const startup = await benchStartup(server, options.coldScenario, options, options.startupRuns);
    result.startup = startup;
    console.log(
      "error" in startup
        ? `ERROR  ${startup.error}`
        : `ready in ${int(startup.readyMs.median)} ms, first ${options.coldScenario.name} in ${int(startup.firstQueryMs.median)} ms (median of ${startup.runs})`,
    );
  }
  if (options.warmRuns > 0) {
    process.stdout.write("  warming ... ");
    const warm = await benchWarm(server, options.coldScenario, options, options.warmRuns, options.warmSeconds);
    result.warm = warm;
    if ("error" in warm) console.log(`ERROR  ${warm.error}`);
    else {
      const reached = warm.warmSeconds === null ? "not reached" : `after ${warm.warmSeconds} s`;
      console.log(
        `${Math.round(warm.firstSecondShare * 100)}% of ${int(warm.steadyRps)} req/s in the first second, 90% ${reached}`,
      );
    }
  }
}

async function benchServer(server: ServerDef, scenarios: Scenario[], options: BenchOptions): Promise<ServerResult> {
  const { name, displayName, language, http, url, notes } = server;
  const result: ServerResult = {
    name, displayName, language, http, url, notes,
    version: serverVersion(server),
    status: "ok",
    scenarios: {},
  };

  console.log(`\n${displayName} (${options.runtime})`);
  process.stdout.write("  build ... ");
  if (!build(server, options.runtime)) {
    console.log(`failed, see results/logs/${name}.build.log`);
    return { ...result, status: "build-failed" };
  }
  console.log("ok");

  if (!options.validateOnly) await benchCold(server, result, options);

  let running;
  try {
    running = await start(server, options);
  } catch (error) {
    console.log(`  start failed: ${(error as Error).message}`);
    return { ...result, status: "start-failed", error: (error as Error).message };
  }
  result.startupMs = running.startupMs;
  console.log(`  ready in ${running.startupMs} ms`);

  const settleMs = options.settleMs ?? 1000;

  try {
    // Validate every scenario up front so warm-up only touches valid scenarios.
    const validatedMap = new Map<string, Validated>();
    for (const scenario of scenarios) {
      try {
        validatedMap.set(scenario.name, await validate(running.url, scenario));
      } catch (error) {
        result.scenarios[scenario.name] = { status: "invalid", error: (error as Error).message };
      }
    }

    if (!options.validateOnly && !/^0+[a-z]*$/.test(options.serverWarmup) && validatedMap.size > 0) {
      process.stdout.write("  warm-up ... ");
      const summary = await warmServer(running.url, scenarios, validatedMap, {
        vus: options.vus,
        serverWarmup: options.serverWarmup,
        serverWarmupMaxSeconds: options.serverWarmupMaxSeconds,
        primaryScenario: options.coldScenario.name,
      });
      console.log(summary);
      if (settleMs > 0) await sleep(settleMs);
    }

    for (let i = 0; i < scenarios.length; i++) {
      const scenario = scenarios[i];
      process.stdout.write(`  ${scenario.name.padEnd(14)} `);
      const validated = validatedMap.get(scenario.name);
      if (!validated) {
        console.log(`INVALID  ${result.scenarios[scenario.name]?.error}`);
        continue;
      }
      if (options.validateOnly) {
        result.scenarios[scenario.name] = { status: "ok" };
        console.log("valid");
        continue;
      }
      if (i > 0 && settleMs > 0) await sleep(settleMs);
      try {
        const measured = await measureScenario(running, validated, options);
        const memoryMb = running.memoryMb();
        result.scenarios[scenario.name] = {
          status: "ok",
          ...measured,
          memoryMb: memoryMb === undefined ? undefined : Math.round(memoryMb),
        };
        const spreadText =
          measured.rpsSpread !== undefined ? ` ±${(measured.rpsSpread * 100).toFixed(1)}%` : "";
        const failures = measured.failRate ? `  ${(measured.failRate * 100).toFixed(2)}% failed` : "";
        const cpu =
          measured.cpuMsPerRequest !== undefined && measured.cpuCores !== undefined
            ? `  ${measured.cpuMsPerRequest.toFixed(measured.cpuMsPerRequest < 1 ? 3 : 2)} ms CPU/req (${measured.cpuCores.toFixed(2)} cores)`
            : "";
        const steal =
          measured.stealPct !== undefined && measured.stealPct >= 0.5
            ? `  steal ${measured.stealPct.toFixed(1)}%`
            : "";
        console.log(
          `${Math.round(measured.rps!).toLocaleString("en-US").padStart(9)} req/s${spreadText}  p99 ${measured.latency!.p99} ms${cpu}${steal}${failures}`,
        );
      } catch (error) {
        result.scenarios[scenario.name] = { status: "error", error: (error as Error).message };
        console.log(`ERROR  ${(error as Error).message}`);
      }
    }
  } finally {
    await running.stop();
  }
  return result;
}

export async function bench(servers: ServerDef[], scenarios: Scenario[], options: BenchOptions): Promise<Results> {
  const plan = options.validateOnly
    ? undefined
    : resolvePinning({ enabled: options.pin ?? true, runtime: options.runtime, cpus: options.cpus });
  if (plan) console.log(describePinning(plan));
  setActivePin(plan?.active ? plan.pin : undefined);

  try {
    const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" });
    const samples = Math.max(1, options.samples ?? 3);
    const results: Results = {
      meta: {
        date: new Date().toISOString(),
        commit: commit.status === 0 ? commit.stdout.trim() : undefined,
        runtime: options.runtime,
        vus: options.vus,
        duration: options.duration,
        samples,
        warmup: options.warmup,
        serverWarmup: options.serverWarmup,
        coldScenario: options.coldScenario.name,
        startupRuns: options.startupRuns,
        warmRuns: options.warmRuns,
        warmSeconds: options.warmSeconds,
        cpus: options.cpus,
        memory: options.memory,
        cpuset: plan?.active ? plan.pin : undefined,
        k6: k6Version(),
        host: {
          platform: process.platform,
          arch: process.arch,
          cpu: cpus()[0]?.model ?? "unknown",
          cores: cpus().length,
          memoryGb: Math.round(totalmem() / 2 ** 30),
        },
      },
      scenarios: scenarios.map(({ name, title, description }) => ({ name, title, description })),
      servers: [],
    };
    for (const server of servers) results.servers.push(await benchServer(server, scenarios, options));
    return results;
  } finally {
    setActivePin(undefined);
  }
}

/** True when every server built, started and returned valid responses without failed requests. */
export function allPassed(results: Results): boolean {
  return results.servers.every(
    (server) =>
      server.status === "ok" &&
      !(server.startup && "error" in server.startup) &&
      !(server.warm && ("error" in server.warm || server.warm.failRate)) &&
      Object.values(server.scenarios).every((scenario) => scenario.status === "ok" && !scenario.failRate),
  );
}
