import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { MeshStore } from "../src/mesh/store.js";
import { StateStore } from "../src/state/store.js";

const identity = { id: "session:test", name: "main", kind: "main" as const };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(command = "exit 0") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "state-git-"));
  roots.push(root);
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", ...args,
  ], { cwd, encoding: "utf8" }).trim();
  const open = () => new StateStore(new MeshStore(path.join(root, "mesh"), 65536, 100));
  const store = open();
  await store.transition({ label: "check", to: "ready", summary: "test", evidence: [command] }, identity);
  const verify = () => store.verify({ cwd, identity, git: true });
  return { git, cwd, open, store, verify };
}

it.each(["--assume-unchanged", "--skip-worktree"])("rejects hidden edits under %s", async (flag) => {
  const { git, cwd, store, verify } = await fixture();
  git("init", "-q");
  const file = path.join(cwd, "tracked");
  fs.writeFileSync(file, "original");
  git("add", "tracked");
  git("commit", "-qm", "first");
  expect((await verify()).certified).toBe(true);
  git("update-index", flag, "tracked");
  fs.writeFileSync(file, "different");
  const nested = path.join(cwd, "nested");
  fs.mkdirSync(nested);
  expect(store.get(nested).certification.current).toBeNull();
  expect(await verify()).toMatchObject({ certified: false, results: [] });
});

it("refuses to certify a replacement tree under the original commit ID", async () => {
  const { git, cwd, verify } = await fixture();
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "original");
  const original = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(cwd, "extra"), "replacement");
  git("add", "extra");
  git("commit", "-qm", "replacement");
  const replacement = git("rev-parse", "HEAD");
  git("reset", "--hard", original);
  git("replace", original, replacement);
  git("reset", "--hard", original);
  expect(git("status", "--porcelain")).toBe("");
  expect(await verify()).toMatchObject({ certified: false, results: [] });
});

it("rechecks durable certificates against Git even without a state transition", async () => {
  const { git, cwd, open, verify } = await fixture();
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "first");
  const sha = git("rev-parse", "HEAD");
  expect((await verify()).certificate?.gitHead).toBe(sha);
  const store = open();
  expect(store.get(cwd).certification.current?.gitHead).toBe(sha);
  const file = path.join(cwd, "new");
  fs.writeFileSync(file, "edit");
  expect(store.get(cwd).certification.current).toBeNull();
  git("add", "new");
  expect(store.getHead(cwd)?.certificate).toBeUndefined();
  git("commit", "-qm", "second");
  expect(store.history({ cwd }).certifications[0]).toMatchObject({ current: false, gitHead: sha });
  expect(store.get(cwd).head?.certificate).toBeUndefined();
  expect((await verify()).certificate?.gitHead).toBe(git("rev-parse", "HEAD"));
  fs.writeFileSync(file, "changed");
  expect(store.get(cwd).certification.current).toBeNull();
  expect((await verify()).results).toHaveLength(0);
});

it("rejects evidence that dirties a clean checkout", async () => {
  const { git, verify } = await fixture("echo changed > changed");
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "first");
  expect(await verify()).toMatchObject({ certified: false, failures: [{ reason: "git-state" }] });
});

it("keeps Git optional outside a repository", async () => {
  const { cwd, store, verify } = await fixture();
  expect((await verify()).certified).toBe(false);
  expect((await store.verify({ cwd, identity })).certified).toBe(true);
});
