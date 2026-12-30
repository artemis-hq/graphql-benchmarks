import http from "k6/http";
import { Counter, Rate, Trend } from "k6/metrics";

// Driven by bench/k6.ts, which passes everything through the environment.
// Runs warmup + N consecutive measured windows in a single process so TCP
// connections and k6's Go heap stay warm across boundaries.
const url = __ENV.BENCH_URL;
const body = __ENV.BENCH_BODY;
const expectedLength = Number(__ENV.BENCH_EXPECTED_LENGTH);
const expectedBytes = Number(__ENV.BENCH_EXPECTED_BYTES || 0);
const responseMode = __ENV.BENCH_RESPONSE_MODE === "none" ? "none" : "text";
const warmupMs = Math.max(0, Number(__ENV.BENCH_WARMUP_MS || 0));
const windowMs = Math.max(100, Number(__ENV.BENCH_WINDOW_MS || 15000));
const windows = Math.max(1, Number(__ENV.BENCH_WINDOWS || 1));
// Brief lead-in when warmup is 0 so VUs are active before window 0 starts, and
// a short tail so the final window finishes under full steady load.
const leadInMs = warmupMs === 0 ? 100 : 0;
const tailMs = 500;
const totalMs = leadInMs + warmupMs + windowMs * windows + tailMs;

const params = {
  headers: { "Content-Type": "application/json", Accept: "application/json" },
  responseType: responseMode,
};

const reqs = [];
const durations = [];
const okRates = [];
for (let i = 0; i < windows; i++) {
  reqs.push(new Counter(`bench_reqs_${i}`));
  durations.push(new Trend(`bench_dur_${i}`, true));
  okRates.push(new Rate(`bench_ok_${i}`));
}

export const options = {
  vus: Number(__ENV.BENCH_VUS),
  duration: `${totalMs}ms`,
  discardResponseBodies: responseMode === "none",
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
};

export function setup() {
  const measureStart = Date.now() + leadInMs + warmupMs;
  // bench/k6.ts parses this timestamp so it can sample server CPU and host
  // steal ticks at each window boundary without slowing down the VU loop.
  console.error(`__BENCH_MEASURE_START__=${measureStart}`);
  return { measureStart };
}

export default function ({ measureStart }) {
  const res = http.post(url, body, params);
  const now = Date.now();
  if (now < measureStart) return;
  const w = Math.floor((now - measureStart) / windowMs);
  if (w < 0 || w >= windows) return;

  // The runner has already compared the full response with the expected data.
  // When the server sends Content-Length, discarding the body avoids copying
  // large JSON payloads into Goja JS strings while Go still drains the socket.
  let ok = false;
  if (res.status === 200) {
    if (responseMode === "none") {
      const cl = res.headers["Content-Length"] ?? res.headers["content-length"];
      ok = Number(cl) === expectedBytes;
    } else {
      ok = res.body !== null && res.body.length === expectedLength;
    }
  }
  reqs[w].add(1);
  durations[w].add(res.timings.duration);
  okRates[w].add(ok);
}

export function handleSummary(data) {
  return { [__ENV.BENCH_SUMMARY]: JSON.stringify(data) };
}
