import { execFileSync } from "node:child_process";

// One bounded, read-only snapshot. Porcelain v2 records other than branch
// headers indicate changes, including staged, untracked and submodule changes.
export const cleanGitHead = (cwd: string): string | undefined => {
  try {
    const status = execFileSync("git", [
      "--no-optional-locks", "-c", "core.fsmonitor=false", "status",
      "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=normal",
      "--ignore-submodules=none",
    ], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    const lines = status.trimEnd().split("\n");
    if (lines.some((line) => !line.startsWith("# branch."))) return undefined;
    return /^# branch\.oid ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(lines[0] ?? "")?.[1];
  } catch {
    return undefined;
  }
};

// Resolve a specific object, never a moving branch name or replacement ref.
export function commitTree(cwd: string, sha: string): string | undefined {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return undefined;
  try {
    const tree = execFileSync("git", [
      "--no-replace-objects", "rev-parse", "--verify", sha + "^{tree}",
    ], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return tree.length === sha.length && /^[a-f0-9]+$/.test(tree) ? tree : undefined;
  } catch {
    return undefined;
  }
}
