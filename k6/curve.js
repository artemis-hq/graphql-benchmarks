import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

// Driven by bench/k6.ts. Like bench.js, but also counts the responses that
// arrive in each second of the run, so the runner can see throughput change
// over time instead of one average.
const url = __ENV.BENCH_URL;
const body = __ENV.BENCH_BODY;
const expectedLength = Number(__ENV.BENCH_EXPECTED_LENGTH);
const expectedBytes = Number(__ENV.BENCH_EXPECTED_BYTES || 0);
const responseMode = __ENV.BENCH_RESPONSE_MODE === "none" ? "none" : "text";
const seconds = Number(__ENV.BENCH_SECONDS);
const params = {
  headers: { "Content-Type": "application/json", Accept: "application/json" },
  responseType: responseMode,
};

const completed = new Counter("bench_completed");

// k6 only reports a tagged slice of a metric in the summary when a threshold
// refers to it, so every second gets a threshold that always passes.
const thresholds = {};
for (let second = 0; second < seconds; second++) thresholds[`bench_completed{second:${second}}`] = ["count>=0"];

export const options = {
  vus: Number(__ENV.BENCH_VUS),
  duration: `${seconds}s`,
  discardResponseBodies: responseMode === "none",
  thresholds,
};

export function setup() {
  return { startedAt: Date.now() };
}

export default function ({ startedAt }) {
  const res = http.post(url, body, params);
  const passed = check(res, {
    ok: (r) => {
      if (r.status !== 200) return false;
      if (responseMode === "none") {
        const cl = r.headers["Content-Length"] ?? r.headers["content-length"];
        return Number(cl) === expectedBytes;
      }
      return r.body !== null && r.body.length === expectedLength;
    },
  });
  if (passed) {
    completed.add(1, { second: String(Math.floor((Date.now() - startedAt) / 1000)) });
  }
}

export function handleSummary(data) {
  return { [__ENV.BENCH_SUMMARY]: JSON.stringify(data) };
}
