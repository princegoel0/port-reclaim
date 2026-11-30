# port-reclaim

A zero-configuration, cross-platform CLI for safely reclaiming ports held by stale local development processes.

[![npm version](https://img.shields.io/npm/v/port-reclaim)](https://www.npmjs.com/package/port-reclaim)
[![downloads](https://img.shields.io/npm/dw/port-reclaim)](https://npmcharts.com/compare/port-reclaim?minimal=true)
[![CI](https://img.shields.io/github/actions/workflow/status/princegoel0/port-reclaim/ci.yml?label=CI)](https://github.com/princegoel0/port-reclaim/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/port-reclaim)](LICENSE)

![A recorded session: listing a busy port, releasing it, declining to kill a database and a Docker process, then reclaiming ports by process name](https://raw.githubusercontent.com/princegoel0/port-reclaim/main/assets/demo.gif)

## Why `port-reclaim`?

Freeing a port is the easy half. Knowing whether you *should* is the half that bites you. `port-reclaim` is built for everyday development, where the process holding port 3000 is usually *yours*:

- **Knows your project** — a process started from your current directory is reclaimed automatically; anything else asks first. No more killing the wrong `node`.
- **Explains conflicts** — `doctor` shows bindings, project, parent process, and next steps without terminating anything.
- **Never kills Docker** — ports held by `docker-proxy` or Docker Desktop are reported with a hint to stop the container instead.
- **Multiple ports, one command** — `port-reclaim 3000 5173 8080`.
- **TCP and UDP** — select a protocol and IP address, with IPv4 and IPv6 diagnostics.
- **Configurable** — named services, standalone JSON configuration, shared workspace protections, and `.reclaimignore`.
- **Verifies the result** — waits for release and reports replacement listeners without repeatedly killing a respawning process.

## Install

```sh
npx port-reclaim 3000
# Or install once:
npm install --global port-reclaim
```

Requires Node.js 18 or newer. Supports macOS, Linux, Windows, and WSL. Unix
systems require `lsof` and `ps`; Windows uses `netstat` and PowerShell.
Missing system commands produce an error instead of an empty discovery result.

## Everyday use

```sh
port-reclaim 3000 5173                # reclaim selected ports
port-reclaim doctor 3000             # diagnose without terminating anything
port-reclaim 3000 --confirm          # ask even for a same-directory server
port-reclaim 3000 --protocol tcp     # leave an unrelated UDP owner alone
port-reclaim 3000 --host 127.0.0.1    # select a specific binding address
port-reclaim 3000 --check --json     # read-only preflight for scripts
port-reclaim web api                 # use configured service names
```

Matching the current directory identifies a project's process; it does **not**
prove that process is stale. Use `--confirm` when an active server might be useful.

## Safety and shutdown

A process from the current directory is reclaimed automatically. Foreign or
unreadable directories and recognized data services require confirmation.
`--confirm` also requires confirmation for your current directory. Noninteractive
commands decline when confirmation is needed; `--yes` explicitly skips prompts.

Docker processes, operating-system PIDs 0–4, and the reclaimer's own PID are
refused. Ports in `ignore` or `.reclaimignore` are protected. **If a process owns
any protected port, its other ports cannot be reclaimed either**, regardless of
protocol/address selection or `--yes`. Processes are re-inspected after a prompt,
including every requested port, even one that was initially free. A stable process-start
identity is required and checked immediately before signalling, so a recycled PID is rejected
when its start identity changes. macOS exposes only one-second start resolution, so
processes younger than two seconds are refused there rather than risking a same-second
replacement. Terminating a process closes all its sockets, including ports you did not select;
confirmation shows the known affected ports.

Known data services (`postgres`, `postmaster`, `mysqld`, `mariadbd`, `mongod`,
`redis-server`, `memcached`, `etcd`) always require confirmation, unless `--yes`
is supplied. Use ignored ports for protection that `--yes` cannot override.

On Unix, shutdown sends SIGTERM and waits up to 2 seconds before using SIGKILL.
Configure that budget with `--timeout 5000`. `--graceful-only` reports failure
instead of force-killing a process that does not exit in time.

Windows console processes are terminated through a retained PowerShell process handle. The
handle's start identity is revalidated before it is killed, and descendants are not targeted.
`--graceful-only` refuses on Windows; stop the server in its original terminal for graceful shutdown.

After termination, each requested port must stay bindable for a short observation
window (150 ms, capped by `--timeout`). Verification has its own timeout budget.
A newly observed PID is reported as a possible restart, with parent metadata when
available; the replacement is never automatically killed. A delayed restart can
occur after observation, and another process can claim a port after any check.
The tool does not reserve ports for the application started next.

## Options

| Flag | Meaning |
| --- | --- |
| `-l`, `--list` | Read-only listener report. |
| `-j`, `--json` | Machine-readable inspection and structured error documents; never terminates anything. |
| `--check` | Read-only; exit 1 unless every selected port is verified free. Combines with `--json` and `--dry-run`. |
| `--dry-run` | Show what a reclaim would do — reclaim, confirm, or refuse — without signalling or prompting. |
| `-y`, `--yes` | Skip prompts, but never override refusals or ignored ports. |
| `--confirm` | Ask even for same-directory processes; incompatible with `--yes`. |
| `--same-project-only` | Reclaim same-directory dev servers and decline everything else without prompting. |
| `--service NAME` | Select a configured service unambiguously; `service:NAME` works as a positional too. |
| `--profile NAME` | Apply a named configuration profile. |
| `-m`, `--match REGEX` | Select listening processes by case-insensitive command-name regex. |
| `--protocol tcp\|udp` | Select one protocol; default is both. |
| `--host IP` | Select an IPv4 or IPv6 address; default is all. Hostnames are not accepted. |
| `--timeout MS` | Shutdown and verification budgets, each 1–60000 ms; default 2000. |
| `--graceful-only` | No forceful fallback; unsupported for Windows console processes. |
| `--workspace DIR` | Explicit workspace root for shared config and protections. |
| `--docker` | With `doctor`, identify containers through an optional local Docker CLI. |
| `--environment` | With `doctor`, report tool capabilities and the network namespace. |
| `--watch`, `--duration`, `--ndjson` | With `doctor`, follow state changes over a window, optionally as NDJSON. |
| `--bundle FILE` | With `doctor`, write a redacted support bundle for sharing. |
| `--record-history` | Append redacted conflict entries to `.port-reclaim-history.json`. |
| `--wait-ready` | With `run`, wait for one launched TCP/HTTP endpoint to become ready. |
| `--wait-protocol tcp\|http` | Readiness probe protocol. |
| `--wait-path PATH` | HTTP readiness path. |
| `--wait-timeout MS` | Readiness timeout in milliseconds. |
| `--no-color` | Disable ANSI colours. Also honors `NO_COLOR` and `FORCE_COLOR`. |
| `-h`, `--help` | Show usage. |
| `-v`, `--version` | Show version. |

### Subcommands

| Command | Meaning |
| --- | --- |
| `doctor [PORT...]` | Read-only diagnosis: owners, bindings, parent, protection, next steps. |
| `config explain\|lint\|migrate\|catalog` | Effective configuration, its sources, and safe upgrades. |
| `init [--write] [--force]` | Discover project ports from `package.json`, Compose, `.env*` and Vite config. |
| `inspect --all` | Every listening process on the machine, with protection annotations. |
| `explain --error-text TEXT` | Turn an `EADDRINUSE` message or local URL into a port selection. |
| `suggest-port [--start-port N]` | Propose a free port, skipping protected ones. Never reserves it. |
| `run --port N -- COMMAND` | Reclaim the port, then start the command. `--dry-run` previews; `--wait-ready` probes after launch. |
| `history [list\|summary\|clear]` | Inspect or clear the opt-in redacted conflict history. |
| `completion bash\|zsh\|fish\|powershell` | Print shell completion for the accepted surface. |

`--yes` is rejected together with `--json`, `--check`, `--confirm`,
`--same-project-only`, and `doctor`; `--json` may still combine with `--yes` when
`--dry-run` is present, because a plan terminates nothing. `--list` remains
read-only even if `--yes` is supplied. Selection chooses a **process** through its
sockets; it cannot close only one socket within a process.

IPv6 socket tables do not reliably expose whether a wildcard socket also accepts
IPv4. With an explicit IPv4 `--host`, the tool avoids guessing that an IPv6-only
listener should be killed. An unresolved dual-stack conflict is reported by the
bind probe; inspect without `--host` to see all owners. An unavailable address
family or insufficient permissions may produce `unverifiable`, not `free`.
Default discovery skips IPv6 endpoints when the OS reports that IPv6 is unsupported;
an explicit IPv6 `--host` still has to be verifiable.

## Diagnose a conflict

```sh
port-reclaim doctor 3000
port-reclaim doctor 3000 --docker
port-reclaim doctor 3000 --json
```

Doctor reports process name, PID, uptime, working directory, known bindings,
parent PID/name, protection, and a suggested next action. Parent information can
be unavailable because of permissions or a process that has exited. A parent is
a clue, not proof that it is a supervisor. Doctor never kills a process.

Docker inspection is optional and read-only. It reports the container name, ID,
Compose service/project labels when present, and an explicit `docker stop <id>`
suggestion. It checks actual **host port mappings**, including remapped ports.
It only inspects local Unix-socket or named-pipe endpoints; remote contexts are
rejected. Docker being absent or unavailable produces a diagnostic warning, not
an automatic installation or daemon startup. No container is stopped by this tool.

## Reclaim by name

```sh
port-reclaim --match 'next-server|vite' --list
port-reclaim --match '^node$' --confirm
```

`--match` cannot be combined with port numbers or named services. Protection
applies to all ports owned by the process, and a process is terminated at most
once. Other processes sharing a selected port are not terminated by a name match.
Reports may include these other owners so an unresolved conflict stays visible.

## Configuration

For any language, create `port-reclaim.config.json` in the current directory:

```json
{
  "ports": [3000, 8000],
  "ignore": [5432, 6379],
  "services": {
    "web": [3000],
    "api": [8000],
    "fullstack": [3000, 8000]
  }
}
```

### Endpoint declarations

A port entry can be an object that constrains which listener is selected:

```json
{
  "ports": [
    { "port": 3000, "protocol": "tcp", "host": "127.0.0.1", "label": "web" },
    8000
  ],
  "services": {
    "web": [{ "port": 5173, "protocol": "tcp", "label": "vite" }]
  }
}
```

Endpoint declarations apply to discovery, dry-run, revalidation, and release verification.
`--host` and `--protocol` override their corresponding fields independently; supplying both
selects that exact endpoint. If one port has multiple distinct declarations, the command refuses
to guess and asks for both CLI fields — ambiguity never broadens into wildcard discovery.
Service endpoints stay with their service, and ignored-port protection still covers every socket
a process owns, not only the selected endpoint.

The same object can live under `"port-reclaim"` in `package.json`. The standalone
file is applied after the package key. A nonempty `ports` list overrides earlier
defaults; service names override earlier definitions; ignored ports accumulate.
Explicit CLI ports/services replace configured default ports. Service names must
start with a letter, contain only letters, numbers, underscores or hyphens, and
cannot be one of the reserved subcommand names (`doctor`, `config`, `init`,
`inspect`, `explain`, `run`, `suggest-port`, `completion`, `history`); the bare
positional form resolves to a service, so use `--service NAME` for a name that
could otherwise read as a subcommand.

`.reclaimignore` adds protected ports, one per line, with optional comments:

```text
5432 # shared database
6379 # redis
```

Missing files are fine. Unreadable files, malformed JSON, invalid ports, unknown
keys, and malformed service definitions stop the command with exit 2. Protection
settings are never silently discarded. An optional `$schema` string is accepted;
[port-reclaim.schema.json](port-reclaim.schema.json) is included for editor support.

By default only the current directory is read. From `repo/apps/web`, use:

```sh
port-reclaim web --workspace ../..
```

This merges configuration from the explicit root through every directory down to
the current directory. Child configs cannot remove inherited ignored ports. The
current directory must be inside the root. Workspace configuration does not
expand automatic termination to other packages: the exact working-directory
check still applies.

## WSL

WSL NAT has separate Linux and Windows port spaces. When Linux can bind the port
but a Windows listener holds the corresponding host port, the tool reports that
owner and never signals its PID from Linux. Normal reclaim preserves exit 0 for
this case because the Linux server can start. `--check` exits 1, helping scripts
catch the fact that Windows localhost may reach the wrong server. Host discovery
is best-effort when Windows interop is unavailable; WSL forwarding helpers are
ignored.

## JSON and exit codes

```sh
port-reclaim 3000 5173 --json
```

Every document carries a top-level `schemaVersion` (currently `1`) and a `ports`
array. Each entry has `port`, `state`, `observedState`, `protected`, `reasonCode`,
`processes`, and `host`. Inspection states are `free`, `occupied`, `invisible`
(owner not visible), `unverifiable`, `protected`, and `host-occupied`;
`observedState` keeps the pre-action state while `state` reports the outcome.
Diagnostic reports may also include `parent` on processes, plus `containers`,
`warnings`, and non-elevating `nextSteps` on ports. Process `sockets` retain
individual addresses and protocols; `protocol` is a legacy summary, and `ports`
includes all observed ports owned by the PID. [report.schema.json](report.schema.json)
defines the shape, and the version number is the compatibility contract.

`--dry-run` adds `ok`, `observedAt`, `policy`, and per-port `action`
(`would-reclaim`, `would-confirm`, `would-refuse`, `no-action`), `reason`, and
`affectedPorts`, which is the union of every port that terminating that PID would
release.

| Code | Meaning |
| --- | --- |
| `0` | Reclaim succeeded, or a read-only inspection completed. `--check` requires every selected state to be `free`. No name matches also succeeds. |
| `1` | Reclaim declined, refused, protected, failed, or could not verify release; a check found a conflict; or an operational command failed. |
| `2` | Invalid CLI arguments or configuration. |

Plain `--json`, `--list`, and `doctor` succeed when inspection succeeds even if
ports are occupied. Use `--check` when exit status should reflect availability.

## Script integration

```json
{
  "scripts": {
    "dev": "port-reclaim 3000 --protocol tcp && next dev"
  }
}
```

See [integration recipes](docs/recipes.md) for Python/FastAPI/Django, Go, Java,
Make, PowerShell, npm/pnpm/Yarn, monorepos, and CI.

## Framework adapters and editor integration

The package ships importable adapters under `integrations/adapters/`:

```js
// vite.config.js
import { portReclaimVitePlugin } from "port-reclaim/integrations/adapters/vite-plugin.mjs";

export default { plugins: [portReclaimVitePlugin({ port: 5173, sameProjectOnly: true })] };
```

`nextjs-preflight.mjs` and `python-preflight.py` do the same for a Next dev server and a
Uvicorn start. Every adapter plans before it acts and only reclaims same-directory processes,
so a framework start never terminates an unrelated service. The Vite adapter's optional
readiness probe starts from the server's `listening` event. The Next script is a preflight and
intentionally does not wait before Next has started; use `port-reclaim run --wait-ready` when
readiness belongs to the launch.

`integrations/vscode/` is an extension scaffold offering read-only inspect, a dry-run plan,
and an explicitly confirmed reclaim. It is a scaffold: it still needs packaging with `vsce`
and has not been published to a marketplace.

## Conflict history

`--record-history` appends redacted conflict entries to `.port-reclaim-history.json` in the
current directory. An entry keeps the port, state, reason code, owner name, and a path
reduced to `<CWD>`, `<HOME>` or `<EXTERNAL>`; command lines and environment variables are
never written. The file is opt-in, capped at 200 entries, and belongs in `.gitignore`.
`port-reclaim history list|summary|clear` reads and removes it.

## Support bundles

`port-reclaim doctor 3000 --bundle report.json` writes a shareable diagnostic document. Every
emitted string is sanitized recursively: project and home paths become `<CWD>`/`<HOME>`, other
absolute paths become `<EXTERNAL>`, and credential-shaped values become `<REDACTED>`. The bundle
records which replacements actually happened; it never includes an environment-variable object.

## Programmatic use

```js
import { inspectPorts, planReclaim, reclaimPorts } from "port-reclaim";

const reports = await inspectPorts([3000], { protocol: "tcp", doctor: true });
console.log(reports);

const result = await reclaimPorts([3000], {
  protocol: "tcp",
  timeoutMs: 5000,
  alwaysConfirm: true,
  confirm: async (owner, affectedPorts) => {
    // Delegate approval to your UI; false safely declines.
    console.log(owner.name, owner.cwd, affectedPorts);
    return false;
  }
});
if (!result.ok) console.error(result.ports);
```

Both functions load current-directory protection settings automatically. Options
include `cwd`, `workspace`, `profile`, `worktreeKey`, `ignore`, `host`, `protocol`,
`doctor`, `docker`, `signal`, and an `onEvent` lifecycle callback. Reclaim and plan also
support `yes`, `alwaysConfirm`, `sameProjectOnly`, `timeoutMs`, `gracefulOnly`, and a
`match` regex; reclaim additionally takes a `confirm` callback. Additional `ignore` ports
combine with file-based protections. Without a callback, processes requiring confirmation
are declined. `yes` and `alwaysConfirm` conflict, as do `yes` and `sameProjectOnly`.
`signal` aborts between phases and rejects with a `ReclaimCancelledError` carrying the
phase and the partial report. The library never creates terminal prompts or writes logs.

`planReclaim(ports, options)` runs the same evaluator and returns the actions a real run
would take — `would-reclaim`, `would-confirm`, `would-refuse`, `no-action` — without
signalling or prompting.

Reclaim results include `ok` and per-port states, adding `released`, `declined`,
`refused`, `restarted`, and `failed` to inspection states. Invalid arguments,
configuration, and discovery errors reject the promise; termination failures are
reported per port. Parent information is best-effort; optional Docker errors are
warnings. Pass a custom `ProcessRunner` as the third argument for integration tests.

`createProcessRunner()` remains available as a **low-level** API. Its
`terminate(pid, options)` does not load config or enforce project/Docker/data-service
policies. Pass `expectedIdentity` from discovery when calling it directly; the runner
revalidates that identity before signalling and before any Unix forceful fallback. macOS requires
both `expectedIdentity` and `expectedAgeMs`; targets younger than two seconds are refused because the
available start identity has only one-second resolution. Prefer `reclaimPorts` for those guarantees. Runner discovery and probes
accept an optional `{ protocol, host }`; `parent(pid)` and `containers(port)` are
optional diagnostic methods. Types are exported with the package; a TypeScript consumer also
needs `@types/node`, because the declarations reference Node's own types.

## Upgrading from 0.7

- Endpoint objects are now selection constraints, not metadata. Multiple distinct declarations for
  one port require both `--host` and `--protocol`; the tool will not guess or broaden the selection.
- `run --json` is supported only with `--dry-run`, because a launched child inherits stdout.
  Readiness now runs while the child starts and stops the child on timeout or cancellation.
- The Next.js preflight no longer waits before Next has started. Use `run --wait-ready` for launch
  readiness; the Vite adapter probes after its `listening` event.
- Support bundles and conflict history redact nested strings and credential-shaped values, not only
  top-level paths.
- `--check --dry-run` now exits 1 for any selected port that is not currently free, making it a real
  non-mutating CI preflight.

## Upgrading from 0.6

- `--json` reports are versioned and reshaped: every document carries `schemaVersion`, and each
  port now reports `reasonCode`, `observedState`, `protected` and `nextSteps` instead of the old
  `message` string. Pin on `schemaVersion` and read [report.schema.json](report.schema.json).
- `--yes` no longer arrives implicitly through `--force`. `--force` is an `init` flag only and is
  rejected elsewhere, so it can never authorise terminating a process.
- `config migrate --apply` keeps `{port, host, protocol, label}` endpoint objects instead of
  flattening each entry to a bare number.
- `--ready-http` and `--ready-tcp` are removed: they were parsed but never acted on. Use the
  exported `waitForReady()` instead.
- `doctor --bundle` hides paths outside the project and home directory entirely, and now reports
  which replacements it actually performed.

## Upgrading from 0.5

- Invalid config and ignore entries now fail instead of being silently ignored.
- Protected targets and unverifiable binds now fail a reclaim command rather than
  allowing a chained server startup to proceed.
- Successful termination is followed by release verification; shutdown on Unix
  gets a configurable grace period instead of a fixed 250 ms delay.
- Windows no longer kills a target's descendants automatically.
- Socket parser results retain separate addresses. Custom runners should honor
  selection arguments and provide complete `ports`/`sockets` and a stable `identity`
  for each discovered process; high-level reclaim refuses targets without one.

## Development

```sh
npm ci
npm test
npm pack --dry-run
```

CI covers Ubuntu, macOS, and Windows on Node.js 18, 20, 22, and 24. Tag publishing
is gated by that same matrix. See [CONTRIBUTING.md](https://github.com/princegoel0/port-reclaim/blob/main/CONTRIBUTING.md) for releases.

## License

MIT. See [LICENSE](LICENSE).
