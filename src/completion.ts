import { loadConfig } from "./config.js";

export type ShellKind = "bash" | "zsh" | "fish" | "powershell";

export const CLI_SUBCOMMANDS = [
  "doctor",
  "config",
  "init",
  "inspect",
  "explain",
  "run",
  "suggest-port",
  "completion",
  "history",
] as const;

export const CLI_FLAGS = [
  "--list",
  "--json",
  "--dry-run",
  "--check",
  "--yes",
  "--confirm",
  "--same-project-only",
  "--service",
  "--profile",
  "--match",
  "--protocol",
  "--host",
  "--timeout",
  "--graceful-only",
  "--workspace",
  "--docker",
  "--environment",
  "--watch",
  "--ndjson",
  "--duration",
  "--bundle",
  "--error-text",
  "--all",
  "--write",
  "--apply",
  "--strict",
  "--force",
  "--port",
  "--start-port",
  "--wait-ready",
  "--wait-protocol",
  "--wait-path",
  "--wait-timeout",
  "--record-history",
  "--no-color",
  "--help",
  "--version",
] as const;

export async function completeServices(cwd: string, workspace?: string, profile?: string, worktreeKey?: string): Promise<string[]> {
  try {
    const config = await loadConfig(cwd, workspace, profile, worktreeKey);
    return Object.keys(config.services ?? {});
  } catch {
    return [];
  }
}

export async function completeProfiles(cwd: string, workspace?: string, profile?: string, worktreeKey?: string): Promise<string[]> {
  try {
    const config = await loadConfig(cwd, workspace, profile, worktreeKey);
    return Object.keys(config.profiles ?? {});
  } catch {
    return [];
  }
}

export function generateCompletion(shell: ShellKind, services: string[] = []): string {
  const words = [...CLI_SUBCOMMANDS, ...CLI_FLAGS, ...services].join(" ");
  switch (shell) {
    case "bash":
      return `# Add to ~/.bashrc:\n# eval "$(port-reclaim completion bash)"\n_port_reclaim_complete() {\n  local cur="\${COMP_WORDS[COMP_CWORD]}"\n  COMPREPLY=( $(compgen -W "${words}" -- "$cur") )\n}\ncomplete -F _port_reclaim_complete port-reclaim\n`;
    case "zsh":
      return `#compdef port-reclaim\n# Add to ~/.zshrc: eval "$(port-reclaim completion zsh)"\n_port_reclaim() {\n  local -a opts\n  opts=(${words})\n  _describe 'port-reclaim' opts\n}\ncompdef _port_reclaim port-reclaim\n`;
    case "fish":
      return [
        "# Save to ~/.config/fish/completions/port-reclaim.fish",
        ...CLI_SUBCOMMANDS.map((s) => `complete -c port-reclaim -f -a '${s}'`),
        ...services.map((s) => `complete -c port-reclaim -f -a '${s}'`),
        ...CLI_FLAGS.map((f) => `complete -c port-reclaim -l '${f.replace(/^--/, "")}'`),
        "",
      ].join("\n");
    case "powershell":
      return `# Add to $PROFILE:\n# port-reclaim completion powershell | Out-String | Invoke-Expression\nRegister-ArgumentCompleter -Native -CommandName port-reclaim -ScriptBlock {\n  param($wordToComplete, $commandAst, $cursorPosition)\n  $candidates = @(${[...CLI_SUBCOMMANDS, ...CLI_FLAGS, ...services].map((w) => `'${w}'`).join(", ")})\n  $candidates | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {\n    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)\n  }\n}\n`;
  }
}
