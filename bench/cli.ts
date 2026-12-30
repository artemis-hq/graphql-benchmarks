#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { allAbPassed, benchAb, type AbResults } from "./ab.ts";
import { renderAb, renderComparison, touchedServers } from "./compare.ts";
import { writeReport } from "./report.ts";
import { allPassed, bench, type Results } from "./run.ts";
import { scenarios as allScenarios } from "./scenarios.ts";
import { loadServers, ROOT, SERVERS_DIR, serverVersion, type Runtime } from "./servers.ts";

const USAGE = `Usage: node bench/cli.ts <command> [options]

Commands:
  list       List servers and scenarios
  validate   Build and start each server and check its responses, without load
  run        Validate, then load test every scenario and write the results
  ab         Build and measure each server against a checkout of the base commit,
             interleaved on the same machine, and write results/ab.json
  report     Regenerate REPORT.md and the README table from a results file
  compare    Print the change in requests per second between two results
             files, as the comment CI leaves on a pull request
  schema     Check that the schema copies under servers/ match schema.graphql

Options:
  --server <a,b>      Only these servers (directory names under servers/)
  --scenario <a,b>    Only these scenarios
  --runtime <name>    docker (default) or native
  --vus <n>           Concurrent connections (default 50)
  --duration <time>   Measured duration per scenario (default 15s for run, 8s per round for ab)
  --samples <n>       For run: consecutive measured windows per scenario inside one warm k6
                      process (default 3; --duration is split evenly across windows)
  --warmup <time>     Discarded warm-up before each scenario's measured windows (default 5s)
  --round-warmup <time>  For ab: warm-up inside each k6 round before measuring (default 2s)
  --server-warmup <time>  Per-scenario warm-up after a server starts (default 3s, 0 to skip)
  --server-warmup-max <time>  Cap for adaptive convergence warm-up on the primary scenario
                      (default 25s)
  --settle-ms <n>     Pause between scenarios and A/B sides so GC/sockets drain (default 1000)
  --rounds <n>        For ab: interleaved rounds per scenario (default 5)
  --startup-runs <n>  Cold starts timed per server (default 10, 0 to skip)
  --warm-runs <n>     Fresh processes put under load per server to see how
                      long each takes to reach full speed (default 3, 0 to skip)
  --warm-duration <time>  Load in each of those runs (default 30s, at least 10s)
  --cold-scenario <name>  Scenario both of them send (default list-100)
  --cpus <n>          CPU limit per server, docker only (default 2)
  --no-pin            Do not pin the server and k6 to separate CPUs on Linux
  --memory <size>     Memory limit per server, docker only (default 2g)
  --port <n>          Port the server listens on (default 8000; ab also uses port+1)
  --out <file>        Results file (default results/latest.json for run,
                      results/ab.json for ab)
  --in <file>         Results file to report on (default results/latest.json)
  --base <path>       For compare: results file --in is measured against;
                      for ab: checkout of the base commit
  --ab <file>         For compare: A/B results file to show above the cross-run table
  --changed <file>    Paths changed between base and head, one per line
                      (git diff --name-only). For compare, untouched servers
                      show runner noise; for ab, picks the changed servers and
                      skips when the harness itself changed
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: "string" },
    scenario: { type: "string" },
    runtime: { type: "string", default: "docker" },
    vus: { type: "string", default: "50" },
    duration: { type: "string" },
    samples: { type: "string", default: "3" },
    warmup: { type: "string", default: "5s" },
    "round-warmup": { type: "string", default: "2s" },
    "server-warmup": { type: "string", default: "3s" },
    "server-warmup-max": { type: "string", default: "25s" },
    "settle-ms": { type: "string", default: "1000" },
    rounds: { type: "string", default: "5" },
    "startup-runs": { type: "string", default: "10" },
    "warm-runs": { type: "string", default: "3" },
    "warm-duration": { type: "string", default: "30s" },
    "cold-scenario": { type: "string", default: "list-100" },
    cpus: { type: "string", default: "2" },
    "no-pin": { type: "boolean", default: false },
    memory: { type: "string", default: "2g" },
    port: { type: "string", default: "8000" },
    out: { type: "string" },
    in: { type: "string", default: "results/latest.json" },
    base: { type: "string" },
    ab: { type: "string" },
    changed: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

function pick<T extends { name: string }>(all: T[], filter: string | undefined, kind: string): T[] {
  if (!filter) return all;
  return filter.split(",").map((name) => {
    const found = all.find((item) => item.name === name.trim());
    if (!found) throw new Error(`unknown ${kind} "${name}"; available: ${all.map((item) => item.name).join(", ")}`);
    return found;
  });
}

function count(value: string, flag: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} must be a whole number, 0 or more`);
  return n;
}

/** Whole seconds in a duration such as "30s", "2m" or "45". */
function seconds(value: string, flag: string): number {
  const match = /^(\d+)(s|m)?$/.exec(value);
  if (!match) throw new Error(`${flag} must be a number of seconds or minutes, such as 30s or 2m`);
  return Number(match[1]) * (match[2] === "m" ? 60 : 1);
}

const IGNORED_DIRS = new Set(["node_modules", "target", "bin", "obj", ".venv", ".git"]);

/** Discovers every SDL schema copy under servers/ so adding a server never requires editing bench/. */
export function discoverSchemaCopies(serversDir = SERVERS_DIR, rootDir = ROOT): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(join(dir, entry.name), depth + 1);
      } else if (entry.name === "schema.graphql" || entry.name === "schema.graphqls") {
        found.push(relative(rootDir, join(dir, entry.name)).replaceAll("\\", "/"));
      }
    }
  };
  if (existsSync(serversDir)) walk(serversDir, 0);
  return found.sort();
}

function checkSchema(): boolean {
  const reference = readFileSync(join(ROOT, "schema.graphql"), "utf8");
  const copies = discoverSchemaCopies();
  let same = copies.length > 0;
  for (const copy of copies) {
    const matches = readFileSync(join(ROOT, copy), "utf8") === reference;
    console.log(`${matches ? "ok     " : "DIFFERS"}  ${copy}`);
    same &&= matches;
  }
  return same;
}

async function main(): Promise<number> {
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return command ? 0 : 1;
  }

  if (command === "list") {
    console.log("Servers:");
    for (const server of loadServers()) {
      console.log(`  ${server.name.padEnd(20)} ${server.displayName} ${serverVersion(server) ?? ""} (${server.language}, ${server.http})`);
    }
    console.log("\nScenarios:");
    for (const scenario of allScenarios) console.log(`  ${scenario.name.padEnd(16)} ${scenario.description}`);
    return 0;
  }

  if (command === "schema") return checkSchema() ? 0 : 1;

  if (command === "report") {
    const results: Results = JSON.parse(readFileSync(resolve(ROOT, values.in), "utf8"));
    writeReport(results);
    console.log("Wrote REPORT.md and updated README.md");
    return 0;
  }

  if (command === "compare") {
    if (!values.base && !values.ab) throw new Error("compare needs --base <file> or --ab <file>");
    const read = <T>(file: string): T => JSON.parse(readFileSync(resolve(ROOT, file), "utf8"));
    const abResults = values.ab === undefined ? undefined : read<AbResults>(values.ab);
    if (!values.base) {
      process.stdout.write(renderAb(abResults!));
      return 0;
    }
    const changed = values.changed === undefined ? undefined : readFileSync(resolve(ROOT, values.changed), "utf8").split("\n").filter(Boolean);
    process.stdout.write(renderComparison(read<Results>(values.base), read<Results>(values.in), changed, abResults));
    return 0;
  }

  if (command === "ab") {
    if (!values.base) throw new Error("ab needs --base <dir>");
    if (values.server && values.changed) throw new Error("ab takes either --server or --changed, not both");
    if (values.runtime !== "docker" && values.runtime !== "native") throw new Error("--runtime must be docker or native");
    const rounds = count(values.rounds, "--rounds");
    if (rounds < 1) throw new Error("--rounds must be at least 1");
    const settleMs = count(values["settle-ms"], "--settle-ms");
    const serverWarmupMaxSeconds = seconds(values["server-warmup-max"], "--server-warmup-max");
    const baseDir = resolve(ROOT, values.base);
    const outFile = values.out ?? "results/ab.json";
    const out = resolve(ROOT, outFile);

    let serverNames: string[];
    if (values.changed !== undefined) {
      const changed = readFileSync(resolve(ROOT, values.changed), "utf8").split("\n").filter(Boolean);
      const touched = touchedServers(changed);
      if (touched.all) {
        console.log("Harness changed; skipping A/B.");
        return 0;
      }
      const baseServersDir = join(baseDir, "servers");
      if (!existsSync(baseServersDir)) throw new Error(`base checkout has no servers/ directory: ${baseDir}`);
      const known = new Set([
        ...loadServers().map((server) => server.name),
        ...loadServers(baseServersDir).map((server) => server.name),
      ]);
      serverNames = [...touched.names].filter((name) => known.has(name)).sort();
      if (serverNames.length === 0) {
        console.log("No servers changed; skipping A/B.");
        return 0;
      }
    } else if (values.server) {
      serverNames = values.server.split(",").map((name) => name.trim()).filter(Boolean);
    } else {
      serverNames = loadServers().map((server) => server.name);
    }

    const write = (results: AbResults) => {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify(results, null, 2) + "\n");
    };
    const results = await benchAb(serverNames, pick(allScenarios, values.scenario, "scenario"), {
      baseDir,
      runtime: values.runtime as Runtime,
      port: Number(values.port),
      cpus: values.cpus,
      memory: values.memory,
      vus: Number(values.vus),
      duration: values.duration ?? "8s",
      roundWarmup: values["round-warmup"],
      rounds,
      pin: !values["no-pin"],
      serverWarmup: values["server-warmup"],
      serverWarmupMaxSeconds,
      settleMs,
      onServer: write,
    });
    write(results);
    console.log(`\nWrote ${outFile}`);
    const passed = allAbPassed(results);
    if (!passed) console.log("\nSome servers failed to build, start, or return the expected responses.");
    return passed ? 0 : 1;
  }

  if (command === "validate" || command === "run") {
    if (values.runtime !== "docker" && values.runtime !== "native") throw new Error("--runtime must be docker or native");
    const samples = count(values.samples, "--samples");
    if (samples < 1) throw new Error("--samples must be at least 1");
    const settleMs = count(values["settle-ms"], "--settle-ms");
    const serverWarmupMaxSeconds = seconds(values["server-warmup-max"], "--server-warmup-max");
    const warmSeconds = seconds(values["warm-duration"], "--warm-duration");
    if (warmSeconds < 10) throw new Error("--warm-duration must be at least 10s");
    const outFile = values.out ?? "results/latest.json";
    const results = await bench(
      pick(loadServers(), values.server, "server"),
      pick(allScenarios, values.scenario, "scenario"),
      {
        runtime: values.runtime as Runtime,
        port: Number(values.port),
        cpus: values.cpus,
        memory: values.memory,
        pin: !values["no-pin"],
        vus: Number(values.vus),
        duration: values.duration ?? "15s",
        samples,
        warmup: values.warmup,
        serverWarmup: values["server-warmup"],
        serverWarmupMaxSeconds,
        settleMs,
        startupRuns: count(values["startup-runs"], "--startup-runs"),
        warmRuns: count(values["warm-runs"], "--warm-runs"),
        warmSeconds,
        coldScenario: pick(allScenarios, values["cold-scenario"], "scenario")[0],
        validateOnly: command === "validate",
      },
    );
    if (command === "run") {
      const out = resolve(ROOT, outFile);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify(results, null, 2) + "\n");
      console.log(`\nWrote ${outFile}`);
    }
    const passed = allPassed(results);
    if (!passed) console.log("\nSome servers failed to build, start, or return the expected responses.");
    return passed ? 0 : 1;
  }

  console.error(`Unknown command "${command}"\n\n${USAGE}`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`error: ${error.message}`);
      process.exit(1);
    },
  );
}
