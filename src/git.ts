import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
}

export interface GitWorktreeContext {
  root: string;
  branch?: string;
  worktrees: WorktreeInfo[];
  isSecondaryWorktree: boolean;
}

export function parseGitWorktreeList(output: string): WorktreeInfo[] {
  const worktrees: WorktreeInfo[] = [];
  let current: WorktreeInfo | undefined;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        worktrees.push(current);
        current = undefined;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) worktrees.push(current);
      current = { path: line.slice("worktree ".length).trim() };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (current && line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.replace(/^refs\/heads\//, "");
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

export async function getWorktreeContext(cwd: string): Promise<GitWorktreeContext | undefined> {
  try {
    const { stdout: rootOut } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 1500 });
    const root = path.resolve(rootOut.trim());
    if (!root) return undefined;
    let branch: string | undefined;
    try {
      const { stdout: branchOut } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 1500 });
      const trimmed = branchOut.trim();
      if (trimmed && trimmed !== "HEAD") branch = trimmed;
    } catch {
      // Detached HEAD or older git; branch remains optional.
    }
    let worktrees: WorktreeInfo[] = [];
    try {
      const { stdout: listOut } = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd, timeout: 1500 });
      worktrees = parseGitWorktreeList(listOut);
    } catch {
      worktrees = [{ path: root, branch }];
    }
    const mainWorktree = worktrees[0]?.path ? path.resolve(worktrees[0].path) : root;
    const isSecondaryWorktree = path.resolve(root).toLowerCase() !== path.resolve(mainWorktree).toLowerCase();
    return { root, branch, worktrees, isSecondaryWorktree };
  } catch {
    return undefined;
  }
}
