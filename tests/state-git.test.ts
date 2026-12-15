import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { MeshStore } from "../src/mesh/store.js";
import { StateStore } from "../src/state/store.js";
import { assessReadiness } from "../src/state/readiness.js";

const identity = { id: "session:test", sessionId: "test", name: "main", kind: "main" as const };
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

it("binds independent verification to host sessions and preserves a prior pass on refusal", async () => {
  const { git, cwd, store, open } = await fixture();
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "first");
  const reviewer = { ...identity, sessionId: "reviewer" };
  const input = { cwd, git: true, independent: true, identity: reviewer };
  const pass = await store.verify(input);
  const independent = { transitionSessionId: "test", verifierSessionId: "reviewer" };
  expect(pass.certificate?.independent).toEqual(independent);
  expect(open().get(cwd).certification.current?.independent).toEqual(independent);
  for (const caller of [{ ...identity, id: "different-agent" }, { ...identity, sessionId: "" }]) {
    expect(await store.verify({ ...input, identity: caller })).toMatchObject({
      results: [], certified: false, failures: [{ reason: "independent-session" }],
    });
  }
  expect((await store.verify({ ...input, labels: ["check"] })).certified).toBe(false);
  expect(store.get(cwd).certification.current?.certificateId).toBe(pass.certificate?.certificateId);
  expect((await store.verify({ cwd, identity })).certificate?.independent).toBeUndefined();
});

it("refuses independent verification without a known transition author", async () => {
  const { cwd, store } = await fixture();
  await store.transition(
    { from: "ready", label: "next", to: "done", summary: "unknown", evidence: ["exit 0"] },
    { id: "unknown", name: "unknown", kind: "agent" },
  );
  expect((await store.verify({ cwd, identity, independent: true })).certified).toBe(false);
});

it("requires matching independent evidence and successful CI on the open PR head", async () => {
  const { git, cwd, store } = await fixture();
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "first");
  const oid = git("rev-parse", "HEAD");
  const args = { repo: "example/project", pr: 1 };
  const counts = [{ state: "SUCCESS", count: 1 }];
  const rollup = {
    state: "SUCCESS",
    contexts: { checkRunCountsByState: counts, statusContextCountsByState: [] },
  };
  const commit = { oid, statusCheckRollup: rollup };
  const pull = { state: "OPEN", headRefOid: oid, commits: { nodes: [{ commit }] } };
  const assess = () => assessReadiness(store, args, cwd, undefined, async () => pull);
  expect((await assess()).blockers).toContain("no-current-certificate");
  await store.verify({ cwd, identity, git: true });
  expect((await assess()).blockers).toEqual(["no-independent-verification"]);
  const reviewer = { ...identity, sessionId: "other" };
  await store.verify({ cwd, identity: reviewer, independent: true });
  expect((await assess()).blockers).toEqual(["no-git-binding"]);
  await store.verify({ cwd, identity: reviewer, independent: true, git: true });
  expect(await assess()).toMatchObject({ ready: true, blockers: [], verifiedHead: oid });
  for (const state of ["FAILURE", "PENDING", "ERROR", "UNKNOWN"]) {
    rollup.state = state;
    expect((await assess()).ready).toBe(false);
  }
  rollup.state = "SUCCESS";
  counts[0]!.state = "SKIPPED";
  expect((await assess()).ci).toBe("missing");
  counts[0]!.state = "SUCCESS";
  pull.state = "CLOSED";
  expect((await assess()).blockers).toContain("pr-not-open");
  pull.state = "OPEN";
  pull.headRefOid = "a".repeat(40);
  expect((await assess()).ci).toBe("unknown");
  commit.oid = pull.headRefOid;
  expect((await assess()).blockers).toEqual(["head-mismatch"]);
  const unavailable = await assessReadiness(store, args, cwd, undefined, async () => {
    throw new Error("unavailable");
  });
  expect(unavailable).toMatchObject({ ready: false, ci: "unknown" });
  pull.headRefOid = commit.oid = oid;
  fs.writeFileSync(path.join(cwd, "dirty"), "edit");
  expect((await assess()).blockers).toContain("no-current-certificate");
});

it("reuses only opted-in independent evidence for the same tree with fresh CI", async () => {
  const { git, cwd, store, open } = await fixture();
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "original");
  const original = git("rev-parse", "HEAD");
  const reviewer = { ...identity, sessionId: "other" };
  const input = { cwd, identity: reviewer, independent: true, git: true };
  await expect(store.verify({ ...input, git: false, treeSafe: true })).rejects.toThrow("requires git");
  const assess = (reuseMaxAgeMs?: number, state = "SUCCESS") => {
    const oid = git("rev-parse", "HEAD");
    const statusCheckRollup = {
      state, contexts: {
        checkRunCountsByState: [{ state: "SUCCESS", count: 1 }], statusContextCountsByState: [],
      },
    };
    return assessReadiness(open(), { repo: "owner/project", pr: 1, reuseMaxAgeMs }, cwd,
      undefined, async () => ({
        state: "OPEN", headRefOid: oid, commits: { nodes: [{ commit: { oid, statusCheckRollup } }] },
      }));
  };
  await store.verify(input);
  git("commit", "--amend", "--allow-empty", "-qm", "new message");
  expect((await assess(60000)).ready).toBe(false);
  git("checkout", "-q", original);
  const pass = await store.verify({ ...input, treeSafe: true });
  expect(pass.certificate?.reusableTree).toBe(git("rev-parse", "HEAD^{tree}"));
  expect(await assess(60000)).toMatchObject({ ready: true, reused: false });
  git("commit", "--allow-empty", "-qm", "identical tree");
  expect((await assess()).ready).toBe(false);
  expect((await assess(1)).ready).toBe(false);
  expect((await assess(60000, "FAILURE")).ready).toBe(false);
  expect(await assess(60000)).toMatchObject({
    ready: true, reused: true, verifiedHead: original, prHead: git("rev-parse", "HEAD"),
    certificateId: pass.certificate?.certificateId,
  });
  git("replace", git("rev-parse", "HEAD"), original);
  expect(await assess(60000)).toMatchObject({ ready: false, reused: false });
  git("replace", "-d", git("rev-parse", "HEAD"));
  expect(store.get(cwd).certification.current).toBeNull();
  fs.writeFileSync(path.join(cwd, "change"), "different");
  expect((await assess(60000)).ready).toBe(false);
  git("add", "change");
  git("commit", "-qm", "different tree");
  expect((await assess(60000)).ready).toBe(false);
  git("checkout", "-q", "HEAD^");
  fs.writeFileSync(path.join(cwd, "dirty"), "edit");
  expect((await store.verify(input)).certified).toBe(false);
  fs.unlinkSync(path.join(cwd, "dirty"));
  expect((await assess(60000)).ready).toBe(false);
});
