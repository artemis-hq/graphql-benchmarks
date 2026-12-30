import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import type { AbResults, AbScenarioResult } from "./ab.ts";
import { discoverSchemaCopies } from "./cli.ts";
import { abStats, renderAb } from "./compare.ts";
import { hasConverged, k6Version, parseDurationMs, runLoad, runWarmup } from "./k6.ts";
import { aggregateSamples, type WindowSample } from "./run.ts";
import { computeStealPct, parseProcStatSteal } from "./steal.ts";

test("parseProcStatSteal parses aggregate and CPU-scoped steal jiffies", () => {
  const sample = [
    "cpu  1000 10 200 8000 50 0 40 100 0 0",
    "cpu0 250 2 50 2000 10 0 10 40 0 0",
    "cpu1 250 3 50 2000 10 0 10 10 0 0",
    "cpu2 250 2 50 2000 15 0 10 25 0 0",
    "cpu3 250 3 50 2000 15 0 10 25 0 0",
  ].join("\n");

  const agg = parseProcStatSteal(sample);
  assert.deepEqual(agg, { total: 9400, steal: 100 });

  const pinned = parseProcStatSteal(sample, [0, 1]);
  assert.deepEqual(pinned, { total: 4695, steal: 50 });

  const after = [
    "cpu  1100 10 250 8500 50 0 40 150 0 0",
    "cpu0 300 2 75 2200 10 0 10 65 0 0",
    "cpu1 300 3 75 2200 10 0 10 35 0 0",
  ].join("\n");
  // cpu0+cpu1 delta: total = (2662 + 2633) - 4695 = 600, steal = (65 + 35) - 50 = 50 -> 8.33%
  assert.equal(computeStealPct(pinned, parseProcStatSteal(after, [0, 1])), 8.33);
  assert.equal(computeStealPct(agg, agg), undefined);
});

test("parseDurationMs parses ms, s and m durations", () => {
  assert.equal(parseDurationMs("0"), 0);
  assert.equal(parseDurationMs("500ms"), 500);
  assert.equal(parseDurationMs("15s"), 15_000);
  assert.equal(parseDurationMs("2m"), 120_000);
  assert.throws(() => parseDurationMs("10h"));
});

test("hasConverged rejects early plateaus and monotonic ramps, accepts steady state", () => {
  // Hot Chocolate-like early Tier-0 plateau (seconds 1-3 flat) should not converge before minSeconds=6.
  assert.equal(hasConverged([1588, 1253, 1241, 1240]), false);
  // Strictly rising JVM ramp within ±3% should not falsely trigger convergence.
  assert.equal(hasConverged([1600, 1700, 1800, 1830, 1860, 1890, 1920]), false);
  // Stable AOT server converges right at minSeconds=6.
  assert.equal(hasConverged([6403, 6484, 6466, 6450, 6471, 6474]), true);
  // Noisy samples >3% from mean do not converge.
  assert.equal(hasConverged([1000, 1000, 1000, 900, 1100, 950]), false);
});

test("aggregateSamples drops high-steal outlier windows and reports median + MAD spread", () => {
  const makeSample = (rps: number, stealPct?: number, failRate = 0): WindowSample => ({
    load: {
      requests: Math.round(rps * 5),
      rps,
      durationMs: 5000,
      failRate,
      latency: { avg: 2, p50: 1.5, p90: 3, p95: 4, p99: 5, max: 10 },
    },
    cpuMsPerRequest: 100 / rps,
    cpuCores: 1.5,
    stealPct,
  });

  // One noisy-neighbor window (steal 4.5%) out of 3 is dropped; clean median is 10,050.
  const oneNoisy = aggregateSamples([makeSample(10_000, 0.2), makeSample(8_000, 4.5), makeSample(10_100, 0.1)]);
  assert.equal(oneNoisy.noisy, false);
  assert.equal(oneNoisy.result.rps, 10_050);
  assert.deepEqual(oneNoisy.result.sampleRps, [10_000, 8_000, 10_100]);
  assert.equal(oneNoisy.result.rpsSpread, 0.005);
  assert.equal(oneNoisy.result.stealPct, 0.15);

  // Two of three windows noisy -> flagged noisy so caller can retry.
  const mostlyNoisy = aggregateSamples([makeSample(9_000, 2.5), makeSample(8_500, 3.0), makeSample(10_000, 0.1)]);
  assert.equal(mostlyNoisy.noisy, true);
  assert.equal(mostlyNoisy.medianStealPct, 2.5);

  // Fail rate preserves worst failure across all windows.
  const withFailure = aggregateSamples([makeSample(10_000, 0.1, 0), makeSample(10_000, 5.0, 0.02), makeSample(10_000, 0.1, 0)]);
  assert.equal(withFailure.result.failRate, 0.02);
});

test("abStats uses paired MAD spread (resilient to single-round spike) and includes CPU/req", () => {
  const mkSide = (rps: number, cpuMsPerRequest?: number) => ({
    requests: rps * 8,
    rps,
    failRate: 0,
    latency: { avg: 1, p50: 1, p90: 2, p95: 2, p99: 3, max: 5 },
    cpuMsPerRequest,
  });

  // 4 rounds cleanly +8..+9%, 1 noisy round -2%: MAD is small (~0.5%) and 4/5 agree -> clear!
  const withSpike: AbScenarioResult = {
    status: "ok",
    rounds: [
      { first: "base", base: mkSide(1000, 0.2), head: mkSide(1080, 0.18) },
      { first: "head", base: mkSide(1000, 0.2), head: mkSide(1090, 0.182) },
      { first: "base", base: mkSide(1000, 0.2), head: mkSide(980, 0.205) },
      { first: "head", base: mkSide(1000, 0.2), head: mkSide(1085, 0.181) },
      { first: "base", base: mkSide(1000, 0.2), head: mkSide(1080, 0.18) },
    ],
  };
  const stats = abStats(withSpike)!;
  assert.equal(Math.round(stats.delta * 1000) / 1000, 0.08);
  assert.ok(stats.spread < 0.01);
  assert.equal(stats.clear, true);
  assert.ok(stats.cpu);
  assert.equal(stats.cpu.clear, true);
  assert.ok(stats.cpu.delta < -0.05);

  // Pure noise alternating around 0 -> not clear.
  const noisy: AbScenarioResult = {
    status: "ok",
    rounds: [
      { first: "base", base: mkSide(1000), head: mkSide(1040) },
      { first: "head", base: mkSide(1000), head: mkSide(970) },
      { first: "base", base: mkSide(1000), head: mkSide(1010) },
      { first: "head", base: mkSide(1000), head: mkSide(980) },
      { first: "base", base: mkSide(1000), head: mkSide(1030) },
    ],
  };
  assert.equal(abStats(noisy)!.clear, false);

  // renderAb renders the CPU/req details table when cpuMsPerRequest is present.
  const ab: AbResults = {
    meta: {
      date: "2026-12-29T00:00:00.000Z",
      baseCommit: "1111111",
      headCommit: "2222222",
      runtime: "docker",
      vus: 50,
      duration: "8s",
      rounds: 5,
      cpus: "2",
      memory: "2g",
      host: { platform: "linux", arch: "x64", cpu: "AMD EPYC", cores: 4, memoryGb: 16 },
    },
    scenarios: [{ name: "hello", title: "Hello", description: "Constant field." }],
    servers: [
      {
        name: "demo",
        displayName: "Demo",
        language: "Rust",
        http: "axum",
        url: "https://example.com",
        status: "ok",
        scenarios: { hello: withSpike },
      },
    ],
  };
  const rendered = renderAb(ab);
  assert.ok(rendered.includes("median absolute deviation (MAD)"));
  assert.ok(rendered.includes("**+8.0%**"));
  assert.ok(rendered.includes("A/B server CPU time per request"));
});

test("discoverSchemaCopies finds every SDL schema under servers/", () => {
  const copies = discoverSchemaCopies();
  assert.ok(copies.length >= 10);
  assert.ok(copies.includes("servers/artemis/schema.graphql"));
  assert.ok(copies.includes("servers/artemis-x86-64-v3/schema.graphql"));
  assert.ok(copies.includes("servers/gqlgen/graph/schema.graphqls"));
  assert.ok(copies.every((p) => !p.includes("node_modules") && !p.includes("target")));
});

test("k6 single-process multi-window runLoad and adaptive runWarmup work end-to-end", { skip: !k6Version() }, async () => {
  const bodyText = JSON.stringify({ data: { hello: "world" } });
  const bodyBuf = Buffer.from(bodyText, "utf8");
  let chunked = false;

  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (chunked) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(bodyBuf);
      } else {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(bodyBuf.length) });
        res.end(bodyBuf);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}/graphql`;

  try {
    // 1) Content-Length (responseMode: "none") + 2 windows + boundary callbacks
    const boundaryCalls: number[] = [];
    const run = await runLoad<number>({
      url,
      body: JSON.stringify({ query: "{ hello }" }),
      expectedLength: bodyText.length,
      expectedBytes: bodyBuf.length,
      hasContentLength: true,
      vus: 4,
      warmup: "500ms",
      duration: "1s",
      windows: 2,
      sampleBoundary: async (i) => {
        boundaryCalls.push(i);
        return i * 10;
      },
    });
    assert.equal(run.windows.length, 2);
    assert.deepEqual(boundaryCalls, [0, 1, 2]);
    assert.deepEqual(run.boundaries, [0, 10, 20]);
    for (const w of run.windows) {
      assert.ok(w.requests > 100);
      assert.equal(w.failRate, 0);
      assert.ok(w.latency.p50 > 0);
    }

    // 2) Chunked fallback (responseMode: "text")
    chunked = true;
    const fallback = await runLoad({
      url,
      body: JSON.stringify({ query: "{ hello }" }),
      expectedLength: bodyText.length,
      expectedBytes: bodyBuf.length,
      hasContentLength: false,
      vus: 2,
      warmup: "0s",
      duration: "1s",
      windows: 1,
    });
    assert.equal(fallback.windows.length, 1);
    assert.ok(fallback.windows[0].requests > 50);
    assert.equal(fallback.windows[0].failRate, 0);

    // 3) Adaptive runWarmup stops early when steady
    chunked = false;
    const warm = await runWarmup({
      url,
      body: JSON.stringify({ query: "{ hello }" }),
      expectedLength: bodyText.length,
      expectedBytes: bodyBuf.length,
      hasContentLength: true,
      vus: 4,
      minSeconds: 2,
      sustain: 2,
      tolerance: 0.25,
      maxSeconds: 10,
    });
    assert.ok(warm.seconds <= 10);
    assert.equal(warm.converged, true);
  } finally {
    server.close();
  }
});
