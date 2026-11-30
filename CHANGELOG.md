# Changelog

All notable changes to `port-reclaim` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) while treating `0.x` minor
bumps as potentially breaking for the programmatic API.

## [0.8.0] - 2026-11-30

### Added

- Endpoint declarations now constrain discovery and probes per port, with per-service ownership,
  field-by-field CLI overrides, and a fail-closed error for ambiguous declarations.
- `run` supports opt-in TCP/HTTP readiness, cancellation, signal forwarding, readiness status, and
  the child's exit status. `run --dry-run` previews the reclaim and command without acting.
- Static `init` discovery now covers Next.js, Angular, Java, Gradle, Go, Vite, package scripts,
  short Compose mappings, and literal environment port keys (including `export` and inline comments),
  without executing project code.
- Catalog and lint support for shared service metadata and conflicting endpoints.
- Service/profile completion uses the active workspace, profile, and Git worktree context.
- Support bundles and conflict history recursively redact paths, quoted credentials, auth headers,
  URL passwords, and token-shaped values, and report which replacements actually happened.
- VS Code status-bar launcher, read-only listener inspection, and SEA config preparation.
- Benchmark coverage for 1/10/50-port datasets with first/warm in-process timings.
- `--check --dry-run` is a non-mutating preflight that exits 1 when any selected port is not free.
- JSON mode emits structured error documents for argument and configuration failures.

### Changed

- Endpoint objects are no longer metadata-only.
- Explicit CLI `--host` and `--protocol` override the corresponding endpoint field independently;
  a complete CLI selection overrides both.
- Multiple distinct endpoint declarations for one port are refused unless both CLI fields select
  one, rather than silently broadening discovery to every protocol and address.
- `run --json` is rejected because the child inherits stdout; `run --dry-run --json` is supported.
- Process-wide ignored-port protection remains selection-free and unchanged.
- The Next.js preflight no longer waits before Next has started; readiness belongs to
  `port-reclaim run --wait-ready` or the Vite plugin's post-`listening` hook.

### Fixed

- Partial CLI overrides no longer discard the other endpoint constraint, and revalidation,
  verification, prefetch, and dry-run all use the same effective selection.
- Service endpoint declarations no longer leak into other services, survive overridden definitions,
  or get copied to every same-port service during migration.
- Readiness is probed while the child starts, is cancelled when the child exits, and a timeout or
  abort stops the child instead of being reported only after it has already exited.
- `run --dry-run` no longer terminates a process or launches the command, and incompatible `run`
  flags are rejected before any action.
- Framework and Go discovery no longer depend on a Vite config being present; commented ports and
  unresolved-only suggestions are handled explicitly.
- The Vite adapter starts readiness after the server listens, and the benchmark allocates its free
  ports instead of assuming hard-coded ranges are unused.
- A manual release backfill can no longer steal the Latest badge from a newer semver tag.

## [0.7.0] - 2026-11-29

### Added

- **Policy, planning, and schemas:**
  - `planReclaim()` API and `--dry-run` CLI mode using the shared policy evaluator without signalling or prompting.
  - Read-only owner/binding/parent/Docker diagnosis for protected ports while retaining `protected` status and refusal to terminate.
  - Versioned report schema (`schemaVersion: 1`, `report.schema.json`) and stable `ReasonCode` values across CLI JSON and library APIs.
  - `--same-project-only` automation policy (conflicts with `--yes` and `--confirm`).
  - Complete confirmation impact summary and scope-expansion revalidation guard.
  - Actionable, non-elevating `nextSteps` diagnostics mapped from reason codes.
  - `AbortSignal` cancellation (`ReclaimCancelledError`) and structured `onEvent` lifecycle events.
- **Configuration, provenance, and onboarding:**
  - Unambiguous `--service <name>` and `service:<name>` forms to avoid subcommand collisions.
  - `config explain`, `config lint` (`--strict`), `config migrate` (`--dry-run` / `--apply`), and `config catalog`.
  - `init` / `init --write` static project port discovery (`package.json`, Compose, `.env*` port keys only, Vite config).
  - Named configuration `--profile`, Git worktree context/profiles, and `serviceMeta`.
  - Endpoint objects (`{port, host, protocol, label}`) are accepted in `ports` and `services`, validated,
    carried through config merges and migrations, and listed by `config explain`. They are metadata in this
    release; `--host` and `--protocol` remain the selection mechanism.
- **Performance and platform coverage:**
  - Batched `discoverMany()` observation snapshot across requested and protected ports.
  - Benchmark script (`npm run bench`) and deterministic call-count regression tests.
  - `doctor --environment` capability report, Linux `ss` fallback when `lsof` is absent, namespace/bind diagnostics, and formalized `DiscoveryProvider` contract.
- **Diagnostics, ergonomics, and integrations:**
  - `doctor --watch` (with `--duration` and `--ndjson`), conflict timeline grouping, supervisor hints, and redacted `doctor --bundle`.
  - `explain --error-text`, `inspect --all`, accessible text labels (`MESSAGES`), shell `completion` (`bash`, `zsh`, `fish`, `powershell`).
  - `suggest-port`, `run --port <p> -- <cmd>`, `waitForReady()`, opt-in redacted `history` (`--record-history`), framework adapters (`integrations/adapters/`), VS Code extension scaffold (`integrations/vscode/`), and Node SEA config generator (`scripts/build-sea.mjs`).

### Changed

- **Breaking for `--json` consumers:** the per-port report replaces `message` with `reasonCode`, `reason`,
  `observedState`, `protected` and `nextSteps`, and every document now carries a top-level `schemaVersion`.
  `report.schema.json` describes the shape and the version number is the compatibility contract.
- Read-only reports derive `SAME_PROJECT` / `FOREIGN_PROJECT` from the owners actually found, instead of
  labelling every occupied port `FOREIGN_PROJECT`.
- `--force` / `-f` no longer aliases `--yes`. It only overwrites a config for `init` and is rejected
  elsewhere, so it can never silently authorise terminating a process.
- The published package now includes `integrations/` and `report.schema.json`, and exposes
  `port-reclaim/package.json` through `exports` so embedders can locate the CLI entry point.

### Fixed

- `suggest-port` no longer swallows a malformed config or `.reclaimignore`. It exits 2 with the offending
  path like every other mode, instead of returning a suggestion with the protection list silently emptied.
- `config migrate --apply` preserves endpoint objects. It previously rewrote `ports` from parsed numbers and
  silently discarded each entry's `host`, `protocol` and `label`; config merges dropped them as well.
- `config lint` honours the Git worktree context, so it can no longer disagree with `config explain` about
  the effective port list in a secondary worktree.
- `--dry-run` reports the strictest outcome across all owners of a port instead of stopping at the first
  refusal, applies `--match` the way a real run does, and unions each PID's affected ports, so a plan cannot
  promise a release that the run would not deliver.
- A cancellation during the protected-port probe aborts the operation instead of continuing with a partial
  set of protected PIDs.
- Scope-expansion revalidation considers every socket seen across all requested ports, not only the first.
- `discoverMany()` applies the protocol/address selection when filing an owner under a port, so batched
  discovery can no longer report a UDP-only owner as occupying a TCP-selected port.
- `doctor --bundle` and `--record-history` hide paths outside the project and home directory entirely
  (`<EXTERNAL>`) instead of leaving foreign absolute paths intact, redact free-text fields too, and report
  which replacements actually happened instead of asserting them.
- `--ready-http` and `--ready-tcp` are removed: they were accepted but never acted on. `waitForReady()`
  remains available as a library API.
- The help text, shell completion list and README now cover every accepted subcommand and flag.

## [0.6.0] - 2026-11-28

### Added

- Read-only `doctor` diagnostics with socket addresses, protocol, project, uptime,
  parent process, protection, and suggested next steps.
- `--check` for script preflight, including JSON output and nonzero status for
  occupied, protected, unverifiable, and WSL host-side conflicts.
- `--protocol tcp|udp` and `--host IP` selection with individual socket metadata.
- Configurable `--timeout` (default 2000 ms for each shutdown/verification phase)
  and Unix `--graceful-only` shutdown. Windows graceful-only explicitly refuses.
- Replacement-listener detection after termination, including parent metadata
  when available; replacement processes are never automatically terminated.
- Standalone `port-reclaim.config.json`, named services, explicit `--workspace`
  inheritance, an editor JSON schema, and cross-language integration recipes.
- `--confirm` to require approval even for same-directory processes.
- Policy-aware `inspectPorts()` and `reclaimPorts()` APIs with typed outcomes,
  automatic config protection, optional confirmation callbacks, and injectable runners.
- Optional `doctor --docker` inspection of local container host-port mappings and
  Compose labels. Docker commands are read-only; unavailable daemons produce warnings.
- Tag releases now require the full OS/Node test matrix and a matching package
  version. Packed artifacts exclude compiled tests and include recipes and schema.

### Fixed

- Explicit port reclamation now protects a PID that also owns an ignored port,
  including sockets outside the selected protocol or address.
- Reclaim verifies release instead of claiming success immediately after signalling.
  Unknown bind results fail safely. Windows probes include explicit loopback binds. Default
  discovery treats an unsupported IPv6 family as not applicable; an explicitly selected IPv6
  endpoint remains unverifiable rather than silently free.
- Process identity and protections are refreshed after confirmation across **every** requested
  port, including ports that were initially free; multiple requested ports held by one PID cause
  only one termination. A stable process-start identity is required and revalidated immediately
  before signalling. Linux and Windows use high-resolution start identities; macOS exposes only
  one-second resolution, so processes younger than two seconds are refused rather than risking a
  same-second PID replacement. Low-level macOS termination requires both `expectedIdentity` and
  `expectedAgeMs` from discovery.
- Configuration parsing reports malformed JSON, invalid settings, misspelled keys,
  and read failures instead of silently discarding protections.
- Every non-protected requested port is re-inspected after candidate processing, including
  initially free ports and declined/refused reports, so an unrelated process or Windows host
  listener cannot leave a stale `free` report. Existing refusal diagnostics are preserved.
- TCP probes destroy accepted connections and have a bounded lifetime, preventing a client from
  keeping `--check`, doctor, or reclaim pending indefinitely.
- Windows termination validates and kills through one retained PowerShell process handle, closing
  the PID-reuse gap between identity inspection and a separate `taskkill` launch.
- Exported `parsePipeTable` and `parsePsTable` accept their legacy layouts; protocol tokens are
  never interpreted as process identities.
- JSON mode emits a structured error document on operational discovery failures.
- Docker diagnostics honor `DOCKER_HOST` precedence over `DOCKER_CONTEXT`.
- OS commands have bounded execution and surface failures. Connected UDP parsing
  uses the local endpoint rather than accidentally selecting the remote port.

### Changed

- **Behavior change:** protected targets now exit 1 in reclaim mode; read-only
  reports retain exit 0 unless `--check` is requested.
- **Behavior change:** malformed config and ignore entries now exit 2. Correct
  previously ignored invalid entries before upgrading.
- Unix grace time is configurable instead of a fixed 250 ms. Windows terminates
  only the selected PID, no longer its potentially unrelated descendants.
- Socket parser results retain separate addresses. Runner selection and shutdown
  arguments are optional additions; high-level APIs enforce the shared policy.
- Same-directory matching remains a convenience, not a claim of staleness.

## [0.5.0] - 2026-10-27

### Added

- **WSL2 awareness.** Under WSL2's default NAT networking, a port held by a Windows process is
  invisible to `lsof`/`ss` and binds cleanly inside Linux, so the port read as free while
  Windows still answered `localhost`. The tool now names the Windows process instead, verified
  against a real WSL2 instance. It reports only: Windows PIDs live in another namespace, so
  signalling one could hit an unrelated local process. WSL's own `wslrelay` forwarder is
  ignored deliberately, because it mirrors ports your WSL processes already serve.
- `--json` / `-j`: one machine-readable document per run, with a `state` per port (`free`,
  `occupied`, `invisible`, `host-occupied`, `unverifiable`, `protected`) and the full process
  record. Report-only, and it refuses to combine with `--yes`.
- Dependabot for npm and GitHub Actions, reviewed monthly.
- README badges for version, downloads, CI status and license.

### Fixed

- **Process names were wrong on macOS, and on any Node 24 host running Linux.** Discovery read
  the name from `ps -o comm=`, which on macOS returns the executable path truncated to 16
  characters — a prompt read `'/Users/runner/ho'` where it should say `node` — and on Linux
  reports the kernel *thread* name, which Node 24 renames, so every process appeared as
  `MainThread`. This was not cosmetic: the Docker refusal and the always-prompt data-service list
  both match on that value, so on those platforms the protections silently did nothing. Names now
  come from `argv[0]` via `ps -o args=`, which reports the same thing everywhere. Wrong on macOS
  since 0.1.0, and on Node 24 Linux since 0.2.0.

### Testing

- New integration tests spawn real TCP and UDP listeners in their own process and make the
  actual runner discover, terminate and re-probe them. Unit tests with a fake runner cannot
  catch a wrong cmdlet name or a missing `taskkill` flag, both of which shipped previously; the
  UDP case is the regression test for `Get-NetUDPConnection`.

## [0.4.1] - 2026-10-02

### Added

- `FORCE_COLOR=1` forces coloured output when stdout is not a terminal, for CI logs and
  recorded demos. `NO_COLOR` still takes precedence.

### Documentation

- A recorded demo GIF at the top of the README. Every frame is real tool output captured
  from the CLI, not a mock-up.
- This changelog, and the contributing rules that keep the test suite and the latency budget
  from silently regressing.

## [0.4.0] - 2026-10-02

### Added

- `--match REGEX` (`-m`) reclaims every port held by a process whose command name matches,
  without naming ports. A process listening on several ports is terminated once and
  reported as `Released ports 3000, 5173 from …`. The safety model is unchanged: refusals
  still block, data services still prompt, a process holding any protected port is skipped,
  an invalid expression exits `2`, and `--match` cannot be combined with port arguments.
- Coloured output: green for releases, red for refusals and errors, yellow for prompts,
  dim for process details. Colour is disabled automatically when output is redirected, and
  can be turned off with `--no-color` or the `NO_COLOR` environment variable. Styling is
  ~30 lines of raw ANSI, so the package keeps a single runtime dependency.
- `ProcessRunner.discoverListening(regex)` for name-based selection, and a `ports` array on
  discovered processes.
- Data services (`postgres`, `postmaster`, `mysqld`, `mariadbd`, `mongod`, `redis-server`,
  `memcached`, `etcd`) are never auto-killed. Previously the working-directory check ran
  before any name check, so a database started from inside the project looked exactly like a
  stale dev server and was killed silently. They now always confirm; `--yes` still overrides.

### Changed

- `--yes` is documented as never overriding a refusal, so the protection tiers are explicit.

## [0.3.0] - 2026-10-02

### Performance

- Discovery no longer starts one `powershell.exe` per query. On Windows a free port cost
  ~1.0s and a busy port ~1.3s, because `netstat`-equivalent lookups ran three times; `netstat`
  now decides whether anything is on the port and PowerShell is started at most once, for the
  names of the processes actually found. On Unix, per-PID `ps` calls were batched into one.
- Measured on Windows 11: free port ~0.10s (was ~1.0s), identifying a busy port ~0.41s
  (was ~1.26s), a full single-process reclaim ~0.59s. This is the first release with the
  PRD's `< 2 second` goal actually verified.

### Fixed

- **Windows UDP discovery never worked.** It called `Get-NetUDPConnection`, which is not a
  cmdlet (`Get-NetUDPEndpoint` is), and `SilentlyContinue` swallowed the failure — so UDP
  listeners were silently invisible on Windows.
- **Windows never showed a process uptime.** Age was computed as `UtcNow - StartTime`, but
  `Get-Process StartTime` is local time, so the value was negative and got discarded.
- A port held by a process the current user cannot see — another user's or an elevated
  process — was reported as free and exited `0`, so a chained `port-reclaim 3000 && next dev`
  still failed. The port is now verified by briefly binding it, and an unclaimable port is
  reported as such with guidance.
- Operating-system PIDs 0–4 (`System`/HTTP.sys, `systemd`) are refused rather than killed,
  generalising the previous Docker-only refusal into a `refusal` reason on any discovered
  process.

### Removed

- `ProcessRunner` gained a required `probe()` method, and `PortProcess.docker` became the
  more general `refusal` — both breaking for programmatic consumers. The unused
  `parseWindowsPids` export was removed.

## [0.2.1] - 2026-09-22

### Documentation

- README gained an options table, a configuration section, a programmatic-usage section, and
  a "why port-reclaim" comparison.
- Package metadata retargeted at the queries developers actually type: `kill-port`,
  `port-killer`, `eaddrinuse`, `port-already-in-use`, `dev-server`.

## [0.2.0] - 2026-09-22

### Added

- Multiple ports in one invocation: `port-reclaim 3000 5173 8080`.
- `--list` / `-l` reports what holds a port — name, PID, working directory, uptime, protocol —
  without terminating anything.
- `--yes` / `-y` (and `--force`) to terminate processes from other directories without prompting.
- Configuration so a bare `port-reclaim` works: a `port-reclaim` key in `package.json`
  (`ports`, `ignore`) and a `.reclaimignore` file protecting listed ports.
- UDP listener discovery, process uptime, and Docker detection.
- A programmatic API (`port-reclaim` as a library) and generated TypeScript declarations.
- Exit codes: `0` free or released, `1` still in use or declined, `2` invalid input.

### Fixed

- **`port-reclaim` reported success without freeing the port on Windows.** `taskkill` was
  called without `/F`, which cannot end console processes such as Node dev servers, and the
  command's failure was being swallowed.
- The `netstat` fallback matched ports by suffix, so querying port 3000 matched a listener on
  13000.

## [0.1.0] - 2026-09-20

### Added

- Initial release: identify the process holding a port and reclaim it, automatically when it
  belongs to the current project and after confirmation otherwise. Cross-platform for macOS,
  Linux, and Windows.

[0.8.0]: https://github.com/princegoel0/port-reclaim/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/princegoel0/port-reclaim/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/princegoel0/port-reclaim/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/princegoel0/port-reclaim/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/princegoel0/port-reclaim/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/princegoel0/port-reclaim/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/princegoel0/port-reclaim/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/princegoel0/port-reclaim/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/princegoel0/port-reclaim/compare/ba220dc...v0.2.0
[0.1.0]: https://github.com/princegoel0/port-reclaim/commit/ba220dc
