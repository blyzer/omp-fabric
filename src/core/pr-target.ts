import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ToolCallEvent, ToolCallEventResult } from "@oh-my-pi/pi-coding-agent";

const run = promisify(execFile);

function githubSlug(url: string): string | undefined {
  const match = /^(?:https:\/\/(?:[^/@\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([\w-]+\/[\w.-]+)\/?$/i.exec(url);
  const slug = match?.[1]?.replace(/\.git$/i, "");
  return slug && !/\/(?:\.{0,2})$/.test(slug) ? slug : undefined;
}

async function origin(cwd: string): Promise<string | undefined> {
  // gh can prefer the parent of a fork. Never ask gh to infer the target.
  const urls = await Promise.all([[], ["--push"]].map(async (flags) => {
    const { stdout } = await run("git", ["remote", "get-url", ...flags, "--all", "origin"], {
      cwd, timeout: 5000, maxBuffer: 16384,
    });
    return githubSlug(stdout.trimEnd());
  }));
  return urls[0]?.toLowerCase() === urls[1]?.toLowerCase() ? urls[0] : undefined;
}

// Catch ordinary CLI invocations, including compound commands. This is an
// accident guard, not a parser for arbitrary scripts or shell aliases.
export function isPrCreateCommand(command: unknown): boolean {
  return typeof command === "string" &&
    /(?:^|[;&|(\n])\s*(?:[\w]+=[^\s]+\s+)*(?:\S*\/)?gh(?:\.exe)?\s+(?:(?:-R|--repo)\s+\S+\s+|--repo=\S+\s+)?pr\s+create(?:\s|$|[;&|)])/i.test(command);
}

export const shellPrBlock = "Use the github tool with op pr_create so Fabric can verify the PR target against origin.";

export async function guardPrTarget(
  event: ToolCallEvent,
  cwd: string | undefined,
): Promise<ToolCallEventResult | undefined> {
  const input = event.input as Record<string, unknown>;
  if (event.toolName === "bash" && isPrCreateCommand(input.command)) {
    return { block: true, reason: shellPrBlock };
  }
  if (event.toolName !== "github" || input.op !== "pr_create") return;
  const repo = cwd ? await origin(cwd).catch(() => undefined) : undefined;
  if (!repo) {
    return { block: true, reason: "PR blocked. GitHub origin must have a single matching fetch and push repository." };
  }
  // Require the actual input to contain the target. Some nested OMP runners
  // honor block results but do not apply replacement inputs.
  const requested = typeof input.repo === "string" ? input.repo.toLowerCase() : "";
  if (requested !== repo.toLowerCase() && requested !== "github.com/" + repo.toLowerCase()) {
    return { block: true, reason: "PR blocked. Set repo explicitly to the origin repository " + repo + "." };
  }
}
