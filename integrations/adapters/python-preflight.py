import json
import subprocess
import sys

def check_port(port: int) -> dict:
    proc = subprocess.run(
        ["npx", "--yes", "port-reclaim", str(port), "--dry-run", "--same-project-only", "--json"],
        capture_output=True,
        text=True,
        check=False,
    )
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(
            f"port-reclaim returned no JSON (exit {proc.returncode}): {proc.stderr.strip() or error}"
        ) from error

if __name__ == "__main__":
    target = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    print(json.dumps(check_port(target), indent=2))
