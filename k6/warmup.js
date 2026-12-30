import http from "k6/http";

// Driven by bench/k6.ts for adaptive server warm-up. bench/k6.ts polls k6's
// REST API once per second and stops this test as soon as throughput settles.
const url = __ENV.BENCH_URL;
const body = __ENV.BENCH_BODY;
const responseMode = __ENV.BENCH_RESPONSE_MODE === "none" ? "none" : "text";
const params = {
  headers: { "Content-Type": "application/json", Accept: "application/json" },
  responseType: responseMode,
};

export const options = {
  vus: Number(__ENV.BENCH_VUS),
  duration: `${Number(__ENV.BENCH_MAX_SECONDS)}s`,
  discardResponseBodies: responseMode === "none",
};

export default function () {
  http.post(url, body, params);
}
