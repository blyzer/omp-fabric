import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { StateStore } from "./store.js";

const run = promisify(execFile);
const query = `query($owner:String!, $name:String!, $pr:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$pr) {
      state headRefOid
      commits(last:1) { nodes { commit {
        oid statusCheckRollup {
          state
          contexts {
            checkRunCountsByState { state count }
            statusContextCountsByState { state count }
          }
        }
      } } }
    }
  }
}`;

type Count = { state: string; count: number };
interface PullRequest {
  state: string;
  headRefOid: string;
  commits: { nodes: { commit: {
    oid: string;
    statusCheckRollup: {
      state: string;
      contexts: { checkRunCountsByState: Count[]; statusContextCountsByState: Count[] };
    } | null;
  } }[] };
}

async function fetchPullRequest(repo: string, pr: number, cwd: string, signal?: AbortSignal) {
  const [owner, name] = repo.split("/");
  const { stdout } = await run("gh", [
    "api", "graphql", "--hostname", "github.com", "-f", "query=" + query,
    "-f", "owner=" + owner, "-f", "name=" + name, "-F", "pr=" + pr,
  ], {
    cwd, signal, timeout: 15000, maxBuffer: 256 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  });
  const response = JSON.parse(stdout);
  if (response.errors) throw new Error("GitHub query failed");
  return response.data.repository.pullRequest as PullRequest;
}

function ciStatus(pull: PullRequest) {
  const commit = pull.commits.nodes[0]?.commit;
  if (!commit?.oid || commit.oid !== pull.headRefOid) return "unknown";
  const rollup = commit.statusCheckRollup;
  if (!rollup) return "missing";
  if (["FAILURE", "ERROR"].includes(rollup.state)) return "failed";
  if (["PENDING", "EXPECTED"].includes(rollup.state)) return "pending";
  if (rollup.state !== "SUCCESS") return "unknown";
  const counts = [
    ...rollup.contexts.checkRunCountsByState,
    ...rollup.contexts.statusContextCountsByState,
  ];
  return counts.some(({ state, count }) => state === "SUCCESS" && count > 0)
    ? "passed" : "missing";
}

export async function assessReadiness(
  store: StateStore,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
  fetch = fetchPullRequest,
) {
  const { repo, pr } = args;
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      typeof pr !== "number" || !Number.isSafeInteger(pr) || pr < 1) {
    throw new Error("Expected a GitHub owner/repo and positive PR number");
  }
  let ci: ReturnType<typeof ciStatus> = "unknown";
  let pull: PullRequest | undefined;
  try {
    pull = await fetch(repo, pr, cwd, signal);
    ci = ciStatus(pull);
  } catch {
    signal?.throwIfAborted();
    // Never expose raw gh errors or treat unavailable checks as a pass.
  }
  // Read the local binding after the network round trip.
  const { head, certification } = store.get(cwd);
  const reusedCertificate = !certification.current && pull?.state === "OPEN" &&
    ci === "passed" && typeof args.reuseMaxAgeMs === "number"
    ? store.reusableCertificate(cwd, pull.headRefOid, args.reuseMaxAgeMs)
    : undefined;
  const current = certification.current ?? reusedCertificate;
  const blockers: string[] = [];
  if (pull && pull.state !== "OPEN") blockers.push("pr-not-open");
  if (ci !== "passed") blockers.push("ci-" + ci);
  if (!current) blockers.push("no-current-certificate");
  else {
    if (!current.gitHead) blockers.push("no-git-binding");
    else if (!reusedCertificate && pull && current.gitHead !== pull.headRefOid) blockers.push("head-mismatch");
    const sessions = current.independent;
    if (!sessions?.verifierSessionId || !sessions.transitionSessionId ||
        sessions.transitionSessionId !== head?.transitionSessionId ||
        sessions.verifierSessionId === sessions.transitionSessionId) {
      blockers.push("no-independent-verification");
    }
  }
  return {
    ready: blockers.length === 0, blockers, ci, repo, pr,
    reused: !!reusedCertificate && blockers.length === 0,
    prHead: pull?.headRefOid ?? null, verifiedHead: current?.gitHead ?? null,
    certificateId: current?.certificateId ?? null,
  };
}
