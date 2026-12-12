import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@oh-my-pi/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FabricToolLifecycle } from "../src/core/tool-ownership.js";
import { NESTED_TOOL_CALL_ID_PREFIX } from "../src/core/action-registry.js";

let cwd: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd });
const lifecycle = new FabricToolLifecycle(() => true, () => undefined);
const call = (input: Record<string, unknown>, toolName = "github", id = "call") =>
  lifecycle.toolCall({ type: "tool_call", toolCallId: id, toolName, input } as ToolCallEvent,
    { cwd } as ExtensionContext);
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "fabric-pr-"));
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/fork/project.git");
  git("remote", "add", "upstream", "https://github.com/parent/project.git");
  git("config", "remote.upstream.gh-resolved", "base");
});
afterEach(() => {
  lifecycle.clear();
  rmSync(cwd, { recursive: true, force: true });
});

it("requires the fork even if gh has selected upstream", async () => {
  const op = "pr_create";
  expect(await call({ op })).toMatchObject({ block: true, reason: expect.stringContaining("fork/project") });
  expect(await call({ op, repo: "parent/project" })).toMatchObject({ block: true });
  expect(await call({ op, repo: "Fork/Project" })).toBeUndefined();
  expect(await call({ op: "repo_view", repo: "parent/project" })).toBeUndefined();
  await call({ code: "return 1" }, "fabric_exec");
  expect(await call({ op }, "github", NESTED_TOOL_CALL_ID_PREFIX + "1")).toMatchObject({ block: true });
});

it("recognizes SSH origins and refuses ambiguous or missing remotes", async () => {
  const input = { op: "pr_create", repo: "fork/project" };
  git("remote", "set-url", "origin", "git@github.com:fork/project.git");
  expect(await call(input)).toBeUndefined();
  git("remote", "set-url", "--push", "origin", "https://github.com/parent/project.git");
  expect(await call(input)).toMatchObject({ block: true });
  git("remote", "remove", "origin");
  expect(await call(input)).toMatchObject({ block: true });
});

it("routes direct shell PR creation through the checked tool", async () => {
  for (const command of ["gh pr create --fill", "git status && gh pr create -R parent/project", "gh -R parent/project pr create"]) {
    expect(await call({ command }, "bash")).toMatchObject({ block: true });
  }
  expect(await call({ command: "gh pr view 42" }, "bash")).toBeUndefined();
});
