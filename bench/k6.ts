import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activePin } from "./pin.ts";
import { ROOT } from "./servers.ts";

export interface LoadResult {
  requests: number;
  /** Requests per second over the measured window. */
  rps: number;
  /** Share of requests that did not return the expected response, 0..1. */
  failRate: number;
  /** Milliseconds. */
  latency: { avg: number; p50: number; p90: number; p95: number; p99: number; max: number };
}

export interface LoadOptions {
  url: string;
  body: string;
  expectedLength: number;
  expectedBytes?: number;
  hasContentLength?: boolean;
  vus: number;
}

export interface MeasuredLoadResult extends LoadResult {
  /** Exact wall duration of the measured window, ms. */
  durationMs: number;
}

export interface LoadRunResult<T = undefined> {
  windows: MeasuredLoadResult[];
  /** Snapshots taken at each window boundary (length `windows.length + 1` when `sampleBoundary` is provided). */
  boundaries: (T | undefined)[];
}

export interface ConvergenceOptions {
  /** Minimum elapsed seconds before warm-up is allowed to finish. */
  minSeconds?: number;
  /** Consecutive seconds that must stay within `tolerance` of their mean. */
  sustain?: number;
  /** Maximum relative deviation from the window mean (e.g. 0.03 = ±3%). */
  tolerance?: number;
}

export interface WarmupResult {
  seconds: number;
  converged: boolean;
}

/** Parses durations like "0", "500ms", "15s", "2m" into whole milliseconds. */
export function parseDurationMs(value: string): number {
  const match = /^(\d+)(ms|s|m)?$/.exec(value.trim());
  if (!match) throw new Error(`invalid duration "${value}" (expected e.g. 500ms, 15s, or 2m)`);
  const n = Number(match[1]);
  if (match[2] === "ms") return n;
  if (match[2] === "m") return n * 60_000;
  return n * 1_000;
}

/**
 * Returns true when the tail of `samples` (requests/sec per second) has
 * settled: at least `minSeconds` have elapsed, the last `sustain` seconds are
 * all within ±`tolerance` of their mean, and they are not strictly rising.
 */
export function hasConverged(samples: readonly number[], options: ConvergenceOptions = {}): boolean {
  const minSeconds = options.minSeconds ?? 6;
  const sustain = options.sustain ?? 4;
  const tolerance = options.tolerance ?? 0.03;
  if (samples.length < Math.max(minSeconds, sustain)) return false;
  const win = samples.slice(-sustain);
  const mean = win.reduce((sum, v) => sum + v, 0) / win.length;
  if (mean <= 0) return false;
  if (!win.every((v) => Math.abs(v - mean) / mean <= tolerance)) return false;
  // Reject slow monotonic upward ramps (common during tiered JVM compilation).
  if (win.every((v, i) => i === 0 || v > win[i - 1])) return false;
  return true;
}

export function k6Version(): string | undefined {
  const result = spawnSync("k6", ["version"], { encoding: "utf8" });
  return result.status === 0 ? /v[\d.]+/.exec(result.stdout)?.[0] : undefined;
}

function k6Command(k6Args: string[]): { command: string; args: string[] } {
  const k6Cpus = activePin()?.k6;
  return k6Cpus
    ? { command: "taskset", args: ["-c", k6Cpus, "k6", ...k6Args] }
    : { command: "k6", args: k6Args };
}

function baseK6Env(options: LoadOptions): Record<string, string> {
  const responseMode = options.hasContentLength && options.expectedBytes ? "none" : "text";
  return {
    ...process.env,
    // Raising GOGC avoids frequent GC cycles in k6 during high-RPS runs.
    GOGC: process.env.GOGC ?? "400",
    BENCH_URL: options.url,
    BENCH_BODY: options.body,
    BENCH_EXPECTED_LENGTH: String(options.expectedLength),
    BENCH_EXPECTED_BYTES: String(options.expectedBytes ?? 0),
    BENCH_RESPONSE_MODE: responseMode,
    BENCH_VUS: String(options.vus),
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("could not allocate local port"))));
    });
  });
}

function extractWindow(metrics: any, index: number, windowMs: number): MeasuredLoadResult {
  const reqMetric = metrics[`bench_reqs_${index}`]?.values;
  const durMetric = metrics[`bench_dur_${index}`]?.values;
  const okMetric = metrics[`bench_ok_${index}`]?.values;
  const requests = reqMetric?.count ?? 0;
  const rps = windowMs > 0 ? (requests * 1000) / windowMs : 0;
  const okRate = typeof okMetric?.rate === "number" ? okMetric.rate : requests > 0 ? 1 : 0;
  return {
    requests,
    rps,
    durationMs: windowMs,
    failRate: Math.max(0, 1 - okRate),
    latency: {
      avg: durMetric?.avg ?? 0,
      p50: durMetric?.med ?? 0,
      p90: durMetric?.["p(90)"] ?? 0,
      p95: durMetric?.["p(95)"] ?? 0,
      p99: durMetric?.["p(99)"] ?? 0,
      max: durMetric?.max ?? 0,
    },
  };
}

/**
 * Runs a single k6 process that performs `warmup` followed by `windows`
 * consecutive measured windows of `duration` each without tearing down TCP
 * connections or restarting k6's Go runtime between them.
 */
export async function runLoad<T = undefined>(
  options: LoadOptions & {
    duration: string;
    warmup?: string;
    windows?: number;
    sampleBoundary?: (index: number) => Promise<T>;
  },
): Promise<LoadRunResult<T>> {
  const warmupMs = options.warmup ? parseDurationMs(options.warmup) : 0;
  const windowMs = parseDurationMs(options.duration);
  const windows = options.windows ?? 1;
  const dir = mkdtempSync(join(tmpdir(), "graphql-benchmarks-"));
  const summary = join(dir, "summary.json");

  const timers: ReturnType<typeof setTimeout>[] = [];
  const boundaryPromises: Promise<void>[] = [];
  const boundaries: (T | undefined)[] = Array(windows + 1).fill(undefined);

  const scheduleBoundaries = (measureStartMs: number) => {
    if (!options.sampleBoundary) return;
    for (let i = 0; i <= windows; i++) {
      const targetAt = measureStartMs + i * windowMs;
      const delay = Math.max(0, targetAt - Date.now());
      const timer = setTimeout(() => {
        boundaryPromises.push(
          options
            .sampleBoundary!(i)
            .then((value) => {
              boundaries[i] = value;
            })
            .catch(() => {
              boundaries[i] = undefined;
            }),
        );
      }, delay);
      timers.push(timer);
    }
  };

  try {
    const k6Args = ["run", "--quiet", "--no-usage-report", join(ROOT, "k6", "bench.js")];
    const { command, args } = k6Command(k6Args);
    const env = {
      ...baseK6Env(options),
      BENCH_WARMUP_MS: String(warmupMs),
      BENCH_WINDOW_MS: String(windowMs),
      BENCH_WINDOWS: String(windows),
      BENCH_SUMMARY: summary,
    };

    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      let scheduled = false;

      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr += text;
        if (!scheduled) {
          const match = /__BENCH_MEASURE_START__=(\d+)/.exec(stderr);
          if (match) {
            scheduled = true;
            scheduleBoundaries(Number(match[1]));
          }
        }
      });

      child.on("error", (error) => reject(new Error(`could not run k6: ${error.message}`)));
      child.on("exit", (code) => {
        if (code !== 0) reject(new Error(`k6 exited with ${code}: ${stderr.trim().slice(-500)}`));
        else resolve();
      });
    });

    for (const timer of timers) clearTimeout(timer);
    await Promise.all(boundaryPromises);

    const parsed = JSON.parse(readFileSync(summary, "utf8"));
    const results: MeasuredLoadResult[] = [];
    for (let i = 0; i < windows; i++) results.push(extractWindow(parsed.metrics, i, windowMs));
    return { windows: results, boundaries };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Warms a server under load and stops early as soon as per-second throughput
 * stabilizes, polling k6's local REST API once per second.
 */
export async function runWarmup(
  options: LoadOptions & ConvergenceOptions & { maxSeconds: number },
): Promise<WarmupResult> {
  const maxSeconds = Math.max(1, Math.round(options.maxSeconds));
  const apiPort = await freePort();
  const apiBase = `http://127.0.0.1:${apiPort}`;
  const k6Args = [
    "run",
    "--quiet",
    "--no-usage-report",
    "--log-output=none",
    "--address",
    `127.0.0.1:${apiPort}`,
    join(ROOT, "k6", "warmup.js"),
  ];
  const { command, args } = k6Command(k6Args);
  const env = { ...baseK6Env(options), BENCH_MAX_SECONDS: String(maxSeconds) };

  const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  let exited = false;
  let stoppedEarly = false;
  const exitPromise = new Promise<number | null>((resolve, reject) => {
    child.on("error", (error) => {
      exited = true;
      reject(new Error(`could not run k6: ${error.message}`));
    });
    child.on("exit", (code) => {
      exited = true;
      resolve(code);
    });
  });

  const samples: number[] = [];
  let prevCount: number | undefined;
  let prevTime = 0;
  const startedAt = Date.now();

  const stopK6 = async () => {
    stoppedEarly = true;
    try {
      await fetch(`${apiBase}/v1/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data: { type: "status", id: "default", attributes: { stopped: true } } }),
        signal: AbortSignal.timeout(1000),
      });
    } catch {
      try {
        child.kill("SIGINT");
      } catch {
        // already gone
      }
    }
  };

  while (!exited) {
    await new Promise((done) => setTimeout(done, 1000));
    if (exited) break;
    try {
      const res = await fetch(`${apiBase}/v1/metrics`, { signal: AbortSignal.timeout(800) });
      if (!res.ok) continue;
      const json = (await res.json()) as { data?: { id?: string; attributes?: { sample?: { count?: number } } }[] };
      const count = json.data?.find((m) => m.id === "http_reqs")?.attributes?.sample?.count;
      const now = Date.now();
      if (typeof count === "number") {
        if (prevCount !== undefined && now > prevTime) {
          samples.push(((count - prevCount) * 1000) / (now - prevTime));
          if (hasConverged(samples, options)) {
            await stopK6();
            break;
          }
        }
        prevCount = count;
        prevTime = now;
      }
    } catch {
      // API not listening yet or already shutting down.
    }
  }

  const code = await exitPromise;
  // Exit code 103 is k6's "stopped via REST API" status.
  if (code !== 0 && !(stoppedEarly && (code === 103 || code === null))) {
    throw new Error(`k6 warmup exited with ${code}: ${stderr.trim().slice(-500)}`);
  }
  return { seconds: Math.max(1, Math.round((Date.now() - startedAt) / 1000)), converged: stoppedEarly };
}

export interface CurveResult {
  /** Correct responses received in each second of the run. */
  perSecond: number[];
  /** Share of requests that did not return the expected response, 0..1. */
  failRate: number;
}

/** Puts load on the server for a number of seconds and reports throughput second by second. */
export function runCurve(options: LoadOptions & { seconds: number }): CurveResult {
  const dir = mkdtempSync(join(tmpdir(), "graphql-benchmarks-"));
  const summary = join(dir, "summary.json");
  try {
    const k6Args = ["run", "--quiet", "--no-usage-report", "--log-output=none", join(ROOT, "k6", "curve.js")];
    const { command, args } = k6Command(k6Args);
    const result = spawnSync(command, args, {
      env: {
        ...baseK6Env(options),
        BENCH_SECONDS: String(options.seconds),
        BENCH_SUMMARY: summary,
      },
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
    });
    if (result.error) throw new Error(`could not run k6: ${result.error.message}`);
    if (result.status !== 0) throw new Error(`k6 exited with ${result.status}: ${result.stderr.trim().slice(-500)}`);
    const { metrics } = JSON.parse(readFileSync(summary, "utf8"));
    const perSecond: number[] = [];
    for (let second = 0; second < options.seconds; second++) {
      perSecond.push(metrics[`bench_completed{second:${second}}`]?.values.count ?? 0);
    }
    return { perSecond, failRate: 1 - metrics.checks.values.rate };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
