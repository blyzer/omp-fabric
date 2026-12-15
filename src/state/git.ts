import { execFileSync } from "node:child_process";

// Git status can omit tracked edits under index flags and can compare the
// checkout with a replacement tree while reporting the original commit ID.
export const cleanGitHead = (cwd: string): string | undefined => {
  try {
    const read = (...args: string[]) => execFileSync("git", [
      "--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args,
    ], {
      cwd, encoding: "utf8", timeout: 5000, maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const status = read("status", "--porcelain=v2", "--branch", "--no-ahead-behind",
      "--untracked-files=normal", "--ignore-submodules=none");
    const lines = status.trimEnd().split("\n");
    if (lines.some((line) => !line.startsWith("# branch."))) return undefined;
    // Reject replacement refs even if only the evidence command would see
    // the replacement. Scan the entire index, including paths outside cwd.
    if (read("replace", "--list").trim()) return undefined;
    const entries = read("ls-files", "-v", "-z", "--", ":/");
    if (/(?:^|\0)[a-zS] /.test(entries)) return undefined;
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
