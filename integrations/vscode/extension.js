const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const execFileAsync = promisify(execFile);

// npm installs the CLI as a `port-reclaim.cmd` shim on Windows, and Node will not execFile a .cmd
// without a shell. Running the compiled entry point through the current Node binary avoids both
// the shim and a shell, so nothing user-typed is ever interpolated into a command string.
const cliEntry = path.join(
  path.dirname(require.resolve("port-reclaim/package.json")),
  require("port-reclaim/package.json").bin["port-reclaim"],
);

async function runCli(args, cwd) {
  const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args, "--json"], {
    cwd,
    windowsHide: true,
  });
  return JSON.parse(stdout);
}

function askPort(prompt) {
  return require("vscode").window.showInputBox({
    prompt,
    validateInput: (value) => (/^\d{1,5}$/.test(value) ? null : "Enter a port number between 1 and 65535."),
  });
}

/**
 * VS Code extension entry point.
 * No automatic termination on workspace open; no direct raw-PID kill path.
 */
function activate(context) {
  const vscode = require("vscode");
  const output = vscode.window.createOutputChannel("Port Reclaim");
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = "portReclaim.inspectAll";
  status.text = "$(radio-tower) Port Reclaim";
  status.tooltip = "Open local listener inspection";
  status.show();
  context.subscriptions.push(status);

  const show = (label, payload) => {
    output.clear();
    output.appendLine(JSON.stringify(payload, null, 2));
    output.show(true);
    return label;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("portReclaim.inspectAll", async () => {
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      try {
        show("Inspected", await runCli(["inspect", "--all"], cwd));
      } catch (error) {
        vscode.window.showErrorMessage(`Port Reclaim: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand("portReclaim.planPort", async () => {
      const port = await askPort("Port number to plan (read-only)");
      if (!port) return;
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      try {
        show("Planned", await runCli([port, "--dry-run"], cwd));
      } catch (error) {
        vscode.window.showErrorMessage(`Port Reclaim: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand("portReclaim.reclaimPort", async () => {
      const port = await askPort("Port number to reclaim");
      if (!port) return;
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      let plan;
      try {
        plan = await runCli([port, "--dry-run"], cwd);
      } catch (error) {
        vscode.window.showErrorMessage(`Port Reclaim could not plan port ${port}: ${error.message}`);
        return;
      }
      const entry = plan.ports?.[0];
      if (!entry || entry.action === "would-refuse" || entry.action === "no-action") {
        vscode.window.showInformationMessage(`Port ${port}: ${entry?.reason ?? "No action needed."}`);
        return;
      }
      const choice = await vscode.window.showWarningMessage(
        `Port ${port}: ${entry.reason} Proceed?`,
        { modal: true },
        "Reclaim",
      );
      if (choice !== "Reclaim") return;
      try {
        const result = await runCli([port, "--same-project-only"], cwd);
        const report = result.ports?.[0];
        if (report?.state === "released") vscode.window.showInformationMessage(`Port ${port} reclaimed.`);
        else {
          vscode.window.showWarningMessage(
            `Port ${port}: ${report?.message ?? "not reclaimed."} This extension only reclaims same-project owners; run port-reclaim in a terminal to confirm anything else.`,
          );
        }
      } catch (error) {
        vscode.window.showErrorMessage(`Port Reclaim could not reclaim port ${port}: ${error.message}`);
      }
    }),
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
