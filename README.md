# GraphQL Benchmarks

Performance benchmarks for GraphQL servers. Every server implements the same schema over the same data, has its responses checked against a reference, and is then load tested scenario by scenario.

Inspired by the [Federation Gateway Audit](https://github.com/graphql-hive/federation-gateway-audit), with the same idea applied to speed rather than compatibility: one shared suite, every implementation in the open, results anyone can reproduce.

## Results

<!-- results:start -->

| Server | Language | Hello | Single object | List of 100 | List of 1,000 | Nested lists | DataLoader | Fragments and directives | Mutation |
| :-- | :-- | --: | --: | --: | --: | --: | --: | --: | --: |
| [Artemis](https://github.com/artemis-hq/graphql) | Rust | 32,660 | 32,408 | 28,209 | 3,149 | 7,746 | 15,501 | 26,121 | 32,402 |
| [Artemis (x86-64-v3)](https://github.com/artemis-hq/graphql) | Rust | 31,974 | 31,377 | 28,087 | 3,047 | 7,425 | 15,430 | 25,935 | 31,355 |
| [Hot Chocolate](https://github.com/ChilliCream/graphql-platform) | C# | 31,040 | 31,225 | 12,599 | 1,462 | 4,026 | 2,748 | 7,820 | 28,984 |
| [GraphQL Java](https://github.com/graphql-java/graphql-java) | Java | 29,909 | 30,110 | 7,742 | 942 | 2,372 | 5,599 | 10,586 | 30,313 |
| [GraphQL Yoga (Bun)](https://github.com/graphql-hive/graphql-yoga) | JavaScript | 25,821 | 23,980 | 8,100 | 1,329 | 3,236 | 4,965 | 7,381 | 20,319 |
| [async-graphql](https://github.com/async-graphql/async-graphql) | Rust | 33,327 | 32,207 | 7,033 | 777 | 2,117 | 3,220 | 6,476 | 18,546 |
| [Spring for GraphQL](https://github.com/spring-projects/spring-graphql) | Java | 29,304 | 27,902 | 6,870 | 763 | 1,530 | 3,393 | 6,602 | 21,608 |
| [GraphQL Java (GraalVM native image)](https://github.com/graphql-java/graphql-java) | Java | 30,807 | 30,007 | 4,301 | 494 | 1,249 | 3,313 | 6,267 | 25,101 |
| [Juniper](https://github.com/graphql-rust/juniper) | Rust | 30,741 | 30,801 | 4,441 | 478 | 1,227 | 1,768 | 2,946 | 30,698 |
| [GraphQL Yoga](https://github.com/graphql-hive/graphql-yoga) | JavaScript | 12,748 | 11,615 | 5,357 | 950 | 2,113 | 4,010 | 4,657 | 10,101 |
| [Apollo Server (Bun)](https://github.com/apollographql/apollo-server) | JavaScript | 25,601 | 20,644 | 2,421 | 267 | 715 | 2,144 | 3,648 | 16,548 |
| [Apollo Server](https://github.com/apollographql/apollo-server) | JavaScript | 22,120 | 17,568 | 2,104 | 245 | 646 | 1,802 | 3,085 | 14,008 |
| [gqlgen](https://github.com/99designs/gqlgen) | Go | 32,030 | 30,465 | 1,907 | 165 | 393 | 1,109 | 2,698 | 22,596 |
| [Strawberry](https://github.com/strawberry-graphql/strawberry) | Python | 5,931 | 4,439 | 493 | 57 | 139 | 189 | 475 | 2,847 |

Requests per second, higher is better. 50 concurrent connections for 15s (median of 3 windows) after a 5s warm-up, each server limited to 2 CPUs and 2g of memory (server on CPUs 0-1, k6 on 2-3). Each server first warms up across every scenario. Measured 2026-12-30 on AMD EPYC 9V45 96-Core Processor (4 cores, 16 GB, linux/x64) at commit `3199296`.

[Full report with CPU time, latency, memory, startup and warm-up](./REPORT.md)

<!-- results:end -->

## Servers

| Server | Language | HTTP stack |
| :-- | :-- | :-- |
| [Apollo Server](./servers/apollo-server) | JavaScript | standalone (node:http) |
| [Apollo Server (Bun)](./servers/apollo-server-bun) | JavaScript | standalone (Bun's node:http) |
| [Artemis](./servers/artemis) | Rust | axum |
| [Artemis (x86-64-v3)](./servers/artemis-x86-64-v3) | Rust | axum |
| [async-graphql](./servers/async-graphql) | Rust | axum |
| [gqlgen](./servers/gqlgen) | Go | net/http |
| [GraphQL Java](./servers/graphql-java) | Java | Javalin (Jetty, virtual threads) |
| [GraphQL Java (GraalVM native image)](./servers/graphql-java-native) | Java | Javalin (Jetty, virtual threads) |
| [GraphQL Yoga](./servers/graphql-yoga) | JavaScript | node:http |
| [GraphQL Yoga (Bun)](./servers/graphql-yoga-bun) | JavaScript | Bun.serve |
| [Hot Chocolate](./servers/hot-chocolate) | C# | ASP.NET Core (Kestrel) |
| [Juniper](./servers/juniper) | Rust | axum |
| [Spring for GraphQL](./servers/spring-graphql) | Java | Spring MVC (Tomcat, virtual threads) |
| [Strawberry](./servers/strawberry) | Python | ASGI on uvicorn |

[Artemis](https://github.com/artemis-hq/graphql) is developed by the maintainers of this repository, and it follows the same rules as every other server.

Some servers are measured in a second runtime or build target as well: Apollo Server and GraphQL Yoga on [Bun](https://bun.sh) next to Node.js, GraphQL Java compiled ahead of time with [Oracle GraalVM](https://www.graalvm.org) native-image next to the JVM, and Artemis compiled with `-C target-cpu=x86-64-v3` on `x86_64` (static AVX2 dispatch and v3 codegen throughout) next to the default portable target (which already selects its AVX2 kernels at runtime). Each variant is a server of its own with the same schema, data and resolvers as the original, so the two rows can be compared directly.

A benchmark of a GraphQL library is also a benchmark of the HTTP stack it is served with, so the stack is always listed next to the result.

## Best practices

These benchmarks compare each server assuming **production best practices** are followed, with implementations kept as equivalent as each framework allows. Measuring unconfigured defaults would penalize libraries whose production features are opt-in (such as GraphQL Java's `PreparsedDocumentProvider` or Strawberry's cache extensions) against libraries that turn them on automatically.

**Enabled across servers where the framework supports or documents it:**

- **Bounded document caching (parse & validation)**: Avoids re-parsing and re-validating repeated query documents while bounding memory for public endpoints. Enabled by default in Apollo Server, GraphQL Yoga, Artemis, and Hot Chocolate (which also caches compiled operations); explicitly configured in gqlgen, GraphQL Java, GraphQL Java (native), Spring for GraphQL, and Strawberry. Frameworks without a built-in general document cache (`async-graphql` and Juniper) run without one.
- **Per-request DataLoader with in-request caching**: Every server creates a fresh DataLoader per request with within-request key deduplication enabled (never shared across requests), using each framework's documented batching strategy.
- **Production builds and runtime settings**: Release/AOT builds (thin LTO and single codegen unit in Rust, static release binary in Go, `Release` with Server GC and Tiered PGO in .NET, `NODE_ENV=production` in Node.js/Bun, `uvloop` and `httptools` in Python), Java 25 virtual threads, `tokio-timer` for `async-graphql`, and `runtime-tokio` for Juniper's `dataloader` crate so neither spawns a second async runtime alongside Tokio.
- **Development tooling off, introspection consistent**: Request logging, playgrounds/IDEs (GraphiQL, Nitro, Apollo landing page) and startup banners are disabled; introspection is kept enabled consistently across all servers.

**Not allowed (excluded from all servers):**

- Response caching or cross-request resolver/DataLoader caching.
- Client-dependent protocols such as Automatic Persisted Queries (APQ) or trusted documents.
- Third-party execution compilers outside the library's standard engine (such as `graphql-jit`).
- Special-casing the benchmark's queries.

| Server | Document cache | DataLoader | Production settings |
| :-- | :-- | :-- | :-- |
| Apollo Server (Node / Bun) | Built-in `documentStore` (default) | Per-request `dataloader`, cached, microtask | `NODE_ENV=production`, landing page off, introspection on |
| Artemis | Built-in `DocumentCache` (default) | Per-request `BatchLoader`, cached, level-dispatched | Release build (`lto = "thin"`, `codegen-units = 1`) |
| async-graphql | None built-in (APQ only) | Per-request `DataLoader` (`HashMapCache`), `tokio-timer`, 1 ms delay | Release build (`lto = "thin"`, `codegen-units = 1`) |
| gqlgen | Built-in LRU (`1,000` entries) | Per-request `dataloadgen`, cached, 1 ms wait | Static release binary (`CGO_ENABLED=0`), introspection on |
| GraphQL Java (JVM / native) | Caffeine `PreparsedDocumentProvider` (`1,000` entries) | Per-request `DataLoaderRegistry`, cached, auto-dispatched | Virtual threads, `slf4j-nop`, banner off (G1 GC on native Linux) |
| GraphQL Yoga (Node / Bun) | Built-in `parserAndValidationCache` (default) | Per-request `dataloader`, cached, microtask | `NODE_ENV=production`, GraphiQL/landing page/logging off |
| Hot Chocolate | Built-in document + operation caches (default) | Per-request `BatchDataLoader`, cached, scheduler-dispatched | Release, Server GC, Tiered PGO, Nitro IDE off, logging off, cost limits off |
| Juniper | None built-in | Per-request `dataloader::cached::Loader` (`runtime-tokio`), yield-batched | Release build (`lto = "thin"`, `codegen-units = 1`) |
| Spring for GraphQL | Caffeine `PreparsedDocumentProvider` (`1,000` entries) | Per-request `@BatchMapping` DataLoader, cached | Spring Boot 4.2, virtual threads, banner off, `WARN` logging |
| Strawberry | Built-in `ParserCache` + `ValidationCache` (bounded LRU) | Per-request `DataLoader`, cached, event-loop tick | `uvicorn[standard]` (`uvloop`, `httptools`), IDE and access log off |

## Scenarios

| Scenario | What it measures |
| :-- | :-- |
| `hello` | One constant field: the fixed cost of an HTTP request, parsing, validation and execution. |
| `single-object` | One object by id, passed as a variable. |
| `list-100` | 100 objects with six scalar fields each. |
| `list-1000` | 1,000 objects with six scalar fields each: field execution and serialization. |
| `nested` | 50 authors with their 10 books each, resolved synchronously. |
| `dataloader` | 100 books, each resolving its author through the framework's batching mechanism. |
| `fragments` | Aliases, fragments, variables, `@include` and `@skip`: heavier on parsing and validation. |
| `mutation` | A mutation taking an input object as a variable. |

The queries and the expected responses live in [`bench/scenarios.ts`](./bench/scenarios.ts).

## Method

For every server, the runner:

1. Builds it, in Docker by default, limited to 2 CPUs and 2 GB of memory.
2. Times its startup: starts it from scratch 10 times and records how long it takes to answer its first request, and its first `list-100` query.
3. Measures how it warms up: starts it from scratch 3 more times, puts 30 seconds of `list-100` load on it at once, and records the throughput second by second.
4. Starts it once more for the scenarios. Sends each scenario once and compares the response with the expected data. A server that returns anything else is reported as `invalid` and is not measured for that scenario.
5. Warms the server up before measuring: runs convergence-based warm-up on `list-100` until per-second throughput stabilizes (up to 25 seconds) so JIT compilers reach steady state, then briefly exercises every remaining scenario to populate document caches and resolver paths.
6. For each scenario (after a 1-second settle pause), runs a single [k6](https://k6.io) process with 50 concurrent connections that performs a 5-second warm-up followed by 3 consecutive 5-second measured windows (15 seconds total) over persistent keep-alive connections, reporting the median and MAD spread. On Linux, windows hit by hypervisor CPU steal are filtered or retried. Every response is checked during the run (using `Content-Length` with discarded bodies when sent, falling back to full body length otherwise).
7. Records requests per second (median and spread), latency percentiles, the share of failed requests, the server's CPU time (CPU milliseconds per request and average cores used across each measured window, read from the container's cumulative CPU counter in Docker or the process group natively), and its memory use.

Things to keep in mind when reading the numbers:

- Each server runs as one process configured with its framework's documented production best practices (see [Best practices](#best-practices)). Node.js, Bun and Python servers therefore use a single core, while the Rust, Go, JVM and .NET servers use every core they are given. The report includes CPU time per request and average cores used so servers can be compared per core as well as by total throughput.
- Bounded parsed-document caches are enabled wherever a framework provides or documents one; response caching and cross-request resolver caching are not allowed. Each server's notes in the report say what applies.
- The load generator runs on the same machine as the server. On Linux, when the machine has enough cores, the server and k6 are pinned to separate CPUs (avoiding shared physical cores where possible); on a small machine the fastest servers can still be limited by k6 rather than by themselves.
- Hosted CI runners are noisy. Use them to compare servers within one run, not across runs.

The full rules are in [docs/SPEC.md](./docs/SPEC.md).

## Running

Requirements: Node.js 24 or newer, Docker, and [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/). The runner itself has no dependencies to install.

```bash
node bench/cli.ts list                           # servers and scenarios
node bench/cli.ts validate                       # build, start and check every server, without load
node bench/cli.ts run                            # the full benchmark, writes results/latest.json
node bench/cli.ts ab --base <dir> --server <name>  # interleaved A/B against another checkout
node bench/cli.ts report                         # regenerate REPORT.md and the table above
```

Narrow a run with `--server` and `--scenario`, and tune it with `--vus`, `--duration`, `--samples`, `--warmup`, `--server-warmup`, `--server-warmup-max`, `--settle-ms`, `--cpus`, `--memory` and `--no-pin` (to turn off Linux CPU pinning between the server and k6):

```bash
node bench/cli.ts run --server async-graphql,juniper --scenario hello,list-1000 --duration 30s
```

The startup and warm-up benchmarks have their own settings: `--startup-runs`, `--warm-runs`, `--warm-duration` and `--cold-scenario`. Setting a number of runs to 0 skips that benchmark, which is useful when you only want the scenarios:

```bash
node bench/cli.ts run --startup-runs 0 --warm-runs 0
```

To run without Docker, pass `--runtime native`. Each server is then built and started with the commands in its `server.json`, which needs that server's toolchain installed.

Build and server logs are written to `results/logs/`.

### In CI

- **CI** runs on every pull request. It builds each server in Docker and validates its responses.
- **Benchmark** runs on every pull request that changes a server, the runner or the schema. It runs the whole suite and commits the updated results, report and table above to the pull request's branch, so the new numbers are reviewed with the change. Pull requests that only touch documentation do not start it, nor do pull requests with the `skip-benchmark` label, and pull requests from forks get the results as an artifact instead of a commit. It can also be started by hand from the Actions tab, for example to try a few servers or scenarios.

  It also leaves a comment on the pull request comparing the results with the base branch. When the pull request only changes servers (not the benchmark harness itself), the job checks out the merge-base in a worktree and runs an interleaved A/B (`node bench/cli.ts ab`) of each changed server against its base version on the same runner, alternating short windows across several rounds with both versions up side by side. Those head-to-head medians and per-round spreads appear at the top of the comment, while servers added or removed by the pull request are skipped and noted there. Below that — and on pull requests that change the harness itself — stays the cross-run table against the base branch's results: because two runs rarely get the same machine, it uses the servers the pull request does not change to measure what the runner did on its own, takes that out, and shows how much those servers still moved as the noise to read the other changes against. `node bench/cli.ts compare --base <file>` (with an optional `--ab <file>`) prints the same comparison locally.

## Adding a server

1. Create `servers/<name>/` with an implementation of [`schema.graphql`](./schema.graphql) that follows [docs/SPEC.md](./docs/SPEC.md).
2. Add a `Dockerfile` that listens on `$PORT`, and a `server.json` describing it. Any existing server is a good template.
3. Run `node bench/cli.ts validate --server <name>` until every scenario is valid.

## Roadmap

- Federation scenarios: gateways and routers in front of a set of subgraphs.
- Multi-process variants of the single-threaded runtimes.
- Subscriptions, `@defer` and `@stream`.
- More servers. Pull requests are welcome.

## License

[MIT](./LICENSE)
