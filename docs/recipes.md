# Integration recipes

Install `port-reclaim` globally (`npm install --global port-reclaim`) for shell,
Python, Go, and Java projects, or locally as a development dependency for Node
projects. Node.js 18 or newer is required in either case. These examples assume
the CLI is installed and on PATH; no network download happens during startup.

## Shared configuration

Create `port-reclaim.config.json` in the directory where the command runs:

```json
{
  "ports": [8000],
  "ignore": [5432, 6379],
  "services": { "web": [3000], "api": [8000] }
}
```

Run `port-reclaim api --confirm` to inspect and approve even a same-directory
process. For unattended runs, same-directory dev servers are reclaimed by
default, but foreign processes and data services are declined. Avoid adding
`--yes` indiscriminately to shared scripts.

## Node / npm / pnpm / Yarn

```sh
npm install --save-dev port-reclaim
```

```json
{
  "scripts": {
    "dev": "port-reclaim 3000 --protocol tcp && next dev",
    "ports:check": "port-reclaim 3000 --check --json",
    "ports:doctor": "port-reclaim doctor 3000"
  }
}
```

Use the equivalent package-manager install command for pnpm or Yarn; package
scripts resolve the local executable automatically.

## Python / FastAPI

POSIX shells and CMD support chaining on success:

```sh
port-reclaim 8000 --protocol tcp && python -m uvicorn app:app --port 8000
```

For Django, substitute `python manage.py runserver 8000`.

## Go

```sh
port-reclaim 8080 --protocol tcp && go run ./cmd/server
```

Configure your Go server to listen on 8080. The CLI does not change its settings.

## Java / Spring Boot

```sh
port-reclaim 8080 --protocol tcp && ./mvnw spring-boot:run
```

On CMD use `mvnw.cmd spring-boot:run`. The application must use the same port.

## Make

Recipe lines below begin with a tab:

```make
.PHONY: dev
dev:
	port-reclaim api --protocol tcp
	python -m uvicorn app:app --port 8000
```

Make stops when reclamation fails, so the application does not start after a
declined or protected conflict.

## Windows PowerShell 5.1 and PowerShell 7

```powershell
port-reclaim 8000 --protocol tcp
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
python -m uvicorn app:app --port 8000
```

This works on PowerShell 5.1, where `&&` is unavailable. Windows termination is
forceful and targets only the selected PID. Use the application's original
terminal to shut it down gracefully; `--graceful-only` refuses termination on
Windows.

## Monorepos

From `repo/apps/web`, explicitly share root protection rules:

```sh
port-reclaim web --workspace ../.. --protocol tcp
```

Root-to-current-directory ignores accumulate. Child service definitions and
nonempty default port lists take precedence. Workspace membership does not
authorize automatically terminating another package's process.

## CI preflight

```sh
port-reclaim 3000 8000 --check --json
```

Exit 0 means every selected port is verified free. Occupied, protected,
unverifiable, and WSL host-side conflicts exit 1. Invalid arguments or
configuration exit 2. Plain `--json` remains a report and exits 0 on a successful
inspection, even when a port is occupied.
