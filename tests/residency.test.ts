import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActorManager } from "../src/actors/manager.js";
import { AgentManager } from "../src/agents/manager.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import type { FabricMainAgentDeliveryRequest, FabricMainAgentTarget } from "../src/main-agent.js";
import { MeshStore, type MeshIdentity } from "../src/mesh/store.js";
import { ResidencyClient } from "../src/residency/client.js";
import { ResidentActorClient } from "../src/residency/actor-client.js";
import {
  RESIDENT_HOST_FORMAT,
  residentDeliveryPrefix,
  residentHostId,
  residentRoot,
  type ResidentHostConfig,
  type ResidentHostOwner,
} from "../src/residency/protocol.js";
import { FabricControlPlane } from "../src/topology/control-plane.js";
import { ParticipantDirectory } from "../src/topology/participant-directory.js";
import { actorParticipantRecord } from "../src/topology/records.js";
import { SUPERVISOR_CALLBACK_PATH } from "../src/supervisor/callback-receiver.js";
import type { FabricParticipantSource } from "../src/topology/types.js";

const repo = process.cwd();
const hostPath = path.resolve("dist/residency/launcher.js");
const fakeWorker = path.resolve("tests/fixtures/fake-worker.mjs");
const hasResidentHost = fs.existsSync(hostPath);
// The durable E2E starts a real OMP host, which refuses to boot without a
// resolvable model. Gate on the credential sources the host itself names in
// that refusal, so a machine with no provider configured skips instead of
// reporting a Fabric regression.
const MODEL_KEY_ENV = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
];
const hostAgentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".omp", "agent");
const hasHostModel =
  !!process.env.FABRIC_RESIDENCY_E2E ||
  MODEL_KEY_ENV.some((key) => !!process.env[key]) ||
  fs.existsSync(path.join(hostAgentDir, "models.yml"));
const roots: string[] = [];

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// Git normalizes worktree paths its own way (forward slashes, Windows 8.3
// short names resolved), while Node never expands the short form from
// os.tmpdir(), so path text can never match there. Assert the worktree's
// branch registration instead — that is what these checks mean.
const worktreeBranches = (repository: string): string[] =>
  git(repository, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("branch refs/heads/"))
    .map((line) => line.slice("branch refs/heads/".length));

const initRepository = (directory: string): void => {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, "init", "-q");
  git(directory, "config", "user.email", "omp-fabric-tests@example.invalid");
  git(directory, "config", "user.name", "OMP Fabric tests");
  fs.writeFileSync(path.join(directory, "README.md"), "test repository\n");
  git(directory, "add", ".");
  git(directory, "commit", "-qm", "initial");
};

const waitFor = async (predicate: () => boolean, timeoutMs = 7_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for durable residency state");
    await delay(25);
  }
};

const mainTarget = (
  identity: MeshIdentity,
  deliveries: FabricMainAgentDeliveryRequest[],
): FabricMainAgentTarget => ({
  id: identity.id,
  local: true,
  matches: (id) => id === "main" || id === identity.id,
  info: () => {
    throw new Error("not used by residency tests");
  },
  deliverAgent: (request) => {
    deliveries.push(request);
    return { queued: true, messageId: randomId(), routed: "main" };
  },
});

const randomId = (): string => Math.random().toString(16).slice(2);

interface RootHarness {
  root: string;
  mesh: MeshStore;
  meshConfig: typeof DEFAULT_FABRIC_CONFIG.mesh;
  identity: MeshIdentity;
  participants: ParticipantDirectory;
  mainAgent: FabricMainAgentTarget;
  deliveries: FabricMainAgentDeliveryRequest[];
  config: ResidentHostConfig;
}

const rootHarness = async (name: string): Promise<RootHarness> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `omp-fabric-${name}-`));
  roots.push(root);
  const meshRoot = path.join(root, "mesh");
  const meshConfig = { ...DEFAULT_FABRIC_CONFIG.mesh, actorPollMs: 20 };
  const mesh = new MeshStore(meshRoot, meshConfig.maxEventBytes, meshConfig.maxReadEvents);
  const identity: MeshIdentity = {
    id: `session:${name}:${randomId()}`,
    name: "main",
    kind: "main",
    sessionId: name,
  };
  const participants = new ParticipantDirectory(mesh, {
    enabled: true,
    hostId: identity.id,
    rootId: identity.id,
    identity,
    heartbeatMs: 50,
    leaseMs: 300,
  });
  participants.registerSource(() => [{
    format: 1,
    id: identity.id,
    kind: "root",
    rootId: identity.id,
    ownerHostId: identity.id,
    ownerIdentityId: identity.id,
    name: "main",
    status: "idle",
    residency: "session",
    runner: "omp",
    transport: "host",
    capabilities: ["steer", "followUp", "fabric"],
    cwd: repo,
    sessionId: name,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    controlProtocol: "v1",
  }]);
  await participants.start();
  const residencyRoot = residentRoot(meshRoot, identity.id);
  const deliveries: FabricMainAgentDeliveryRequest[] = [];
  return {
    root,
    mesh,
    meshConfig,
    identity,
    participants,
    mainAgent: mainTarget(identity, deliveries),
    deliveries,
    config: {
      format: RESIDENT_HOST_FORMAT,
      rootId: identity.id,
      sessionId: name,
      cwd: repo,
      projectRoot: repo,
      meshRoot,
      actorRoot: path.join(meshRoot, "actors"),
      sessionActorRoot: path.join(meshRoot, "actors", name),
      residencyRoot,
      fullCodeMode: true,
      agents: { ...DEFAULT_FABRIC_CONFIG.agents, timeoutMs: 10_000 },
      mesh: meshConfig,
      retention: DEFAULT_FABRIC_CONFIG.retention,
      workerPath: fakeWorker,
      fabricExtensionPath: path.resolve("dist/index.js"),
      ompBinary: "omp",
      claudeBinary: "claude",
      vedaBinary: "veda",
      models: {
        available: [
          { provider: "provider", id: "visible", name: "Visible" },
          { provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" },
        ],
        aliases: {},
        defaultModel: "provider/visible",
      },
    },
  };
};

const stopResident = async (config: ResidentHostConfig): Promise<void> => {
  const ownerPath = path.join(config.residencyRoot, "owner.json");
  const owner = (() => {
    try {
      return JSON.parse(fs.readFileSync(ownerPath, "utf8")) as ResidentHostOwner;
    } catch {
      return undefined;
    }
  })();
  if (owner?.pid) {
    try {
      process.kill(owner.pid, "SIGTERM");
    } catch {
      // Process already exited.
    }
    await waitFor(() => !fs.existsSync(ownerPath)).catch(() => undefined);
  }
};

afterEach(async () => {
  for (const root of roots.splice(0)) {
    const residencyDirectory = path.join(root, "mesh", "residency");
    try {
      for (const entry of fs.readdirSync(residencyDirectory)) {
        const config = JSON.parse(
          fs.readFileSync(path.join(residencyDirectory, entry, "config.json"), "utf8"),
        ) as ResidentHostConfig;
        await stopResident(config);
      }
    } catch {
      // No resident host was created.
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("durable cwd validation", () => {
  it("rejects recursive cwd before creating a resident host or request", async () => {
    const state = await rootHarness("resident-cwd-rejection");
    const client = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });

    try {
      await expect(
        client.spawnAgent({
          task: "must remain recursive",
          cwd: state.root,
          recursive: true,
          residency: "durable",
        }),
      ).rejects.toThrow(/only for non-recursive agents/);
      expect(fs.existsSync(path.join(state.config.residencyRoot, "owner.json"))).toBe(false);
      expect(fs.existsSync(path.join(state.config.residencyRoot, "requests"))).toBe(false);
    } finally {
      await client.close();
      await state.participants.close();
    }
  });
});

// Known Windows limitation: cross-spawn of the omp binary through bun's
// node_modules shims hangs before the child starts, so the launcher never
// reaches its spawn trace. Durable residency E2E stays POSIX-only until that
// spawn path is resolved; the launcher logic tests below run everywhere.
describe.skipIf(!hasResidentHost || !hasHostModel || process.platform === "win32")("durable participant residency", () => {
  it("keeps a durable actor responsive after its originating Main closes", { timeout: 45_000 }, async () => {
    const state = await rootHarness("resident-actor");
    const agents = new AgentManager(repo, state.config.agents, {
      workerPath: fakeWorker,
      runRoot: path.join(state.root, "parent-runs"),
      mainAgentId: state.identity.id,
      meshRoot: state.config.meshRoot,
      projectRoot: repo,
      hostId: state.identity.id,
      identityId: state.identity.id,
    });
    const canManage = (id: string): boolean | undefined => {
      const participant = state.participants.get(id);
      return participant ? participant.ownerHostId === state.identity.id : undefined;
    };
    const actors = new ActorManager(
      state.config.sessionId,
      state.identity,
      state.mesh,
      state.meshConfig,
      agents,
      () => {},
      {
        actorRoot: state.config.actorRoot,
        persistent: true,
        canManageActor: canManage,
        claimResidency: "session",
        rootId: state.identity.id,
      },
    );
    state.participants.registerSource(() =>
      actors.listOwned().map((actor) =>
        actorParticipantRecord(
          actor,
          state.identity.id,
          state.identity.id,
          state.identity.id,
          state.identity.id,
        ),
      ),
    );
    actors.subscribe(() => state.participants.scheduleRefresh());
    const client = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });
    const actor = await actors.create({
      name: "resident actor",
      instructions: "Persist across Main shutdown.",
      residency: "durable",
      delivery: "mailbox",
    });
    await actors.cede(actor.id);
    await state.participants.refresh();
    await client.ensureActor(actor.id);

    const messageCount = (): number => {
      const registry = JSON.parse(
        fs.readFileSync(path.join(state.config.actorRoot, "actors.json"), "utf8"),
      ) as { actors: Array<{ id: string; messages?: unknown[] }> };
      return registry.actors.find((candidate) => candidate.id === actor.id)?.messages?.length ?? 0;
    };
    const originalControl = new FabricControlPlane(state.mesh, state.identity, {
      enabled: true,
      hostId: state.identity.id,
      pollMs: 20,
      acknowledgementTimeoutMs: 3_000,
    });
    originalControl.start(() => ({ accepted: false }));
    await originalControl.request(
      client.hostId,
      actor.id,
      "followUp",
      { message: "before Main shutdown" },
      client.hostId,
    );
    await waitFor(() => messageCount() >= 2);
    await originalControl.close();

    await actors.close();
    await agents.close();
    await state.participants.close();
    await client.close();

    const peerIdentity: MeshIdentity = {
      id: `session:peer:${randomId()}`,
      name: "peer",
      kind: "main",
      sessionId: "peer",
    };
    const peerControl = new FabricControlPlane(state.mesh, peerIdentity, {
      enabled: true,
      hostId: peerIdentity.id,
      pollMs: 20,
      acknowledgementTimeoutMs: 3_000,
    });
    peerControl.start(() => ({ accepted: false }));
    const before = messageCount();
    await peerControl.request(
      residentHostId(state.identity.id),
      actor.id,
      "followUp",
      { message: "after Main shutdown" },
      residentHostId(state.identity.id),
    );
    await waitFor(() => messageCount() >= before + 2);
    await peerControl.request(
      residentHostId(state.identity.id),
      actor.id,
      "stop",
      {},
      residentHostId(state.identity.id),
    );
    await peerControl.close();

    expect(messageCount()).toBeGreaterThanOrEqual(before + 2);
    const detachedParticipants: FabricParticipantSource = {
      list: () => [],
      get: () => undefined,
      self: () => {
        throw new Error("not used by detached residency client");
      },
      peers: () => [],
      async refresh() {},
      scheduleRefresh() {},
    };
    const reconnect = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: detachedParticipants,
      mainAgent: state.mainAgent,
      hostPath,
    });
    await expect(reconnect.removeActor(actor.id)).resolves.toEqual({ removed: true });
    const registry = JSON.parse(
      fs.readFileSync(path.join(state.config.actorRoot, "actors.json"), "utf8"),
    ) as { actors: Array<{ id: string }> };
    expect(registry.actors.some((candidate) => candidate.id === actor.id)).toBe(false);
    await reconnect.close();
  });

  it("queues passive actor delivery until Main resumes", { timeout: 45_000 }, async () => {
    const state = await rootHarness("resident-delivery");
    const agents = new AgentManager(repo, state.config.agents, {
      workerPath: fakeWorker,
      runRoot: path.join(state.root, "parent-delivery-runs"),
      mainAgentId: state.identity.id,
      meshRoot: state.config.meshRoot,
      projectRoot: repo,
      hostId: state.identity.id,
      identityId: state.identity.id,
    });
    const actors = new ActorManager(
      state.config.sessionId,
      state.identity,
      state.mesh,
      state.meshConfig,
      agents,
      () => {},
      {
        actorRoot: state.config.actorRoot,
        persistent: true,
        claimResidency: "session",
        rootId: state.identity.id,
      },
    );
    state.participants.registerSource(() =>
      actors.listOwned().map((actor) =>
        actorParticipantRecord(
          actor,
          state.identity.id,
          state.identity.id,
          state.identity.id,
          state.identity.id,
        ),
      ),
    );
    actors.subscribe(() => state.participants.scheduleRefresh());
    const client = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });
    const actor = await actors.create({
      name: "resident delivery",
      instructions: "Reply to every message.",
      residency: "durable",
      delivery: "followUp",
      triggerTurn: false,
    });
    await actors.cede(actor.id);
    await state.participants.refresh();
    await client.ensureActor(actor.id);
    const control = new FabricControlPlane(state.mesh, state.identity, {
      enabled: true,
      hostId: state.identity.id,
      pollMs: 20,
      acknowledgementTimeoutMs: 3_000,
    });
    control.start(() => ({ accepted: false }));
    await control.request(client.hostId, actor.id, "followUp", { message: "respond" }, client.hostId);
    const prefix = residentDeliveryPrefix(state.identity.id);
    await waitFor(() => state.mesh.listAll(prefix).length === 1);
    expect(state.deliveries).toEqual([]);

    client.start();
    await waitFor(() => state.deliveries.length === 1);
    expect(state.deliveries[0]).toMatchObject({
      from: { id: actor.id, kind: "actor" },
      delivery: "followUp",
      triggerTurn: false,
      message: "fake worker complete",
    });
    // Delivery lands before MeshStore.delete completes its locked write, so
    // poll the queue drain instead of asserting the removal synchronously.
    await waitFor(() => state.mesh.listAll(prefix).length === 0);
    expect(state.mesh.listAll(prefix)).toEqual([]);

    await client.removeActor(actor.id);
    await control.close();
    await client.close();
    await actors.close();
    await agents.close();
    await state.participants.close();
  });

  it("creates durable actors through root and nested owner channels while Main owns the registry", { timeout: 45_000 }, async () => {
    const state = await rootHarness("resident-recruitment");
    const agents = new AgentManager(repo, state.config.agents, {
      workerPath: fakeWorker,
      runRoot: path.join(state.root, "recruitment-runs"),
      mainAgentId: state.identity.id,
      meshRoot: state.config.meshRoot,
      projectRoot: repo,
      hostId: state.identity.id,
      identityId: state.identity.id,
    });
    const canManage = (id: string): boolean | undefined => {
      const participant = state.participants.get(id);
      return participant ? participant.ownerHostId === state.identity.id : undefined;
    };
    const actors = new ActorManager(
      state.config.sessionId,
      state.identity,
      state.mesh,
      state.meshConfig,
      agents,
      () => {},
      {
        actorRoot: state.config.actorRoot,
        persistent: true,
        canManageActor: canManage,
        claimResidency: "session",
        rootId: state.identity.id,
      },
    );
    state.participants.registerSource(() =>
      actors.listOwned().map((actor) =>
        actorParticipantRecord(
          actor,
          state.identity.id,
          state.identity.id,
          state.identity.id,
          state.identity.id,
        ),
      ),
    );
    actors.subscribe(() => state.participants.scheduleRefresh());
    const client = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });

    try {
      const mainOwned = await actors.create({
        name: "main registry owner",
        instructions: "Keep the local registry guarded.",
        residency: "session",
      });
      await state.participants.refresh();
      expect(state.participants.get(mainOwned.id)?.ownerHostId).toBe(state.identity.id);

      const first = await client.createActor({
        name: "recruited architect",
        instructions: "Design the bounded change.",
        residency: "durable",
      });
      expect(state.participants.get(first.id)).toMatchObject({
        ownerHostId: client.hostId,
        residency: "durable",
      });

      const recruitment = new ResidentActorClient(
        state.config.meshRoot,
        state.identity.id,
      );
      const second = await recruitment.createActor({
        scope: "session",
        name: "recruited advisor",
        instructions: "Challenge the design.",
        residency: "durable",
      });
      await waitFor(() => state.participants.get(second.id)?.ownerHostId === client.hostId);

      const residentActors = [first, second];
      expect(residentActors.map((actor) => actor.name).sort()).toEqual([
        "recruited advisor",
        "recruited architect",
      ]);
      expect(residentActors.every((actor) => actor.residency === "durable")).toBe(true);
      expect(first.scope).toBe("project");
      expect(second.scope).toBe("session");
      expect(second.sessionFile).toContain(path.join(state.config.sessionActorRoot!, second.id));
      expect(new Set(residentActors.map((actor) => actor.sessionFile)).size).toBe(2);

      for (const actor of residentActors) await client.removeActor(actor.id);
      await actors.remove(mainOwned.id);
    } finally {
      await client.close();
      await actors.close();
      await agents.close();
      await state.participants.close();
    }
  });

  it("rejects a durable actor model that became hidden at the resident owner", { timeout: 45_000 }, async () => {
    const state = await rootHarness("resident-hidden-model");
    const client = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });
    const control = new FabricControlPlane(state.mesh, state.identity, {
      enabled: true,
      hostId: state.identity.id,
      pollMs: 20,
      acknowledgementTimeoutMs: 3_000,
    });
    control.start(() => ({ accepted: false }));

    try {
      const actor = await client.createActor({
        name: "visibility witness",
        instructions: "Run only while the bound model remains visible.",
        residency: "durable",
        runner: "omp",
        model: "provider/visible",
      });
      state.config.models = {
        available: [],
        aliases: {},
        defaultModel: "provider/visible",
      };
      await client.ensureHost();

      await expect(
        control.request(
          client.hostId,
          actor.id,
          "followUp",
          { message: "Do not launch the hidden binding" },
          client.hostId,
        ),
      ).rejects.toThrow(/not available to this OMP session/);
      await client.removeActor(actor.id);
    } finally {
      await control.close();
      await client.close();
      await state.participants.close();
      await stopResident(state.config);
    }
  });

  it("applies live model guidance snapshots to durable participants", { timeout: 45_000 }, async () => {
    const state = await rootHarness("resident-guidance");
    const client = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });
    const guidance = (content: string) => [{
      componentId: "deepseek-guidance",
      component: "deepseek-guidance",
      revision: 1,
      label: "deepseek",
      models: ["deepseek/*"],
      targets: ["participant" as const],
      placement: "append" as const,
      content,
    }];

    client.updateModelGuidance(guidance("First durable guidance"));
    const first = await client.spawnAgent({
      task: "First guided durable agent",
      transport: "process",
      residency: "durable",
      model: "deepseek/deepseek-chat",
    });
    const firstResult = await client.waitAgent(first.id);
    expect((firstResult as typeof firstResult & { systemPrompt?: string }).systemPrompt).toBe(
      "First durable guidance",
    );

    client.updateModelGuidance(guidance("Revised durable guidance"));
    const second = await client.spawnAgent({
      task: "Second guided durable agent",
      transport: "process",
      residency: "durable",
      model: "deepseek/deepseek-chat",
    });
    const secondResult = await client.waitAgent(second.id);
    expect((secondResult as typeof secondResult & { systemPrompt?: string }).systemPrompt).toBe(
      "Revised durable guidance",
    );

    await client.cleanupAgent(first.id);
    await client.cleanupAgent(second.id);
    await client.close();
    await state.participants.close();
  });

  it("completes and cleans a durable agent after its originating Main closes", { timeout: 45_000 }, async () => {
    const state = await rootHarness("resident-agent");
    const client = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });
    const handle = await client.spawnAgent({
      task: "STREAM_PREVIEW",
      transport: "process",
      residency: "durable",
    });
    expect(handle.residency).toBe("durable");

    await client.close();
    await state.participants.close();

    const detachedParticipants: FabricParticipantSource = {
      list: () => [],
      get: () => undefined,
      self: () => {
        throw new Error("not used by detached residency client");
      },
      peers: () => [],
      async refresh() {},
      scheduleRefresh() {},
    };
    const reconnect = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: detachedParticipants,
      mainAgent: state.mainAgent,
      hostPath,
    });
    await expect(reconnect.dependencyStatus(handle.id)).resolves.toBe("completed");
    const result = await reconnect.waitAgent(handle.id);
    expect(result).toMatchObject({
      id: handle.id,
      status: "completed",
      residency: "durable",
      text: "stream preview complete",
    });
    await expect(reconnect.cleanupAgent(handle.id)).resolves.toEqual({ cleaned: true });
    expect(reconnect.hasAgent(handle.id)).toBe(false);
    await reconnect.close();
  });

  it("rejects tampered durable worktree metadata before destructive cleanup", { timeout: 45_000 }, async () => {
    const state = await rootHarness("resident-worktree-tamper");
    const source = path.join(state.root, "source");
    const unrelated = path.join(state.root, "unrelated");
    initRepository(source);
    initRepository(unrelated);
    const id = randomId().padEnd(32, "0").slice(0, 32);
    const branch = `omp-fabric/tampered-${id.slice(0, 8)}`;
    const worktree = path.join(source, ".omp", "fabric", "worktrees", id);
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    git(source, "worktree", "add", "-q", "-b", branch, worktree, "HEAD");
    const runDirectory = path.join(state.config.residencyRoot, "runs", id);
    fs.mkdirSync(runDirectory, { recursive: true });
    fs.writeFileSync(path.join(runDirectory, "status.json"), JSON.stringify({
      id,
      name: "tampered worktree",
      task: "test",
      status: "completed",
      runner: "omp",
      transport: "process",
      cwd: worktree,
      startedAt: 1,
      updatedAt: 1,
      finishedAt: 1,
      turns: 0,
      toolCalls: 0,
      text: "complete",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    }));
    const metadataPath = path.join(state.config.residencyRoot, "agents", `${id}.json`);
    const metadata = {
      format: RESIDENT_HOST_FORMAT,
      rootId: state.identity.id,
      id,
      runDirectory,
      handle: {
        id,
        name: "tampered worktree",
        status: "completed",
        runner: "omp",
        transport: "process",
        cwd: worktree,
        residency: "durable",
        branch,
        worktree,
      },
      worktreeGitRoot: unrelated,
      createdAt: 1,
      updatedAt: 1,
    };
    fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
    fs.writeFileSync(metadataPath, JSON.stringify(metadata));
    const client = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });

    try {
      await expect(client.cleanupAgent(id, true)).rejects.toThrow(/not registered/);
      expect(worktreeBranches(source)).toContain(branch);
      expect(git(source, "branch", "--list", branch)).toContain(branch);
      expect(fs.existsSync(runDirectory)).toBe(true);

      fs.writeFileSync(metadataPath, JSON.stringify({ ...metadata, worktreeGitRoot: source }));
      await expect(client.cleanupAgent(id, true)).resolves.toEqual({ cleaned: true });
      expect(worktreeBranches(source)).not.toContain(branch);
      expect(git(source, "branch", "--list", branch)).toBe("");
      expect(fs.existsSync(runDirectory)).toBe(false);
    } finally {
      try {
        git(source, "worktree", "remove", "--force", worktree);
      } catch {
        // A failed assertion may follow an implementation that already removed it.
      }
      try {
        git(source, "branch", "-D", branch);
      } catch {
        // The worktree removal may already have removed its branch.
      }
      await client.close();
      await state.participants.close();
    }
  });

  it("forwards and reports a canonical durable agent cwd", { timeout: 45_000 }, async () => {
    const state = await rootHarness("resident-agent-cwd");
    state.config.cwd = state.root;
    state.config.projectRoot = state.root;
    const target = path.join(state.root, "child");
    fs.mkdirSync(target);
    const client = new ResidencyClient({
      config: state.config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });

    const handle = await client.spawnAgent({
      task: "STREAM_PREVIEW",
      cwd: "child",
      transport: "process",
      residency: "durable",
    });
    const canonical = fs.realpathSync(target);
    expect(handle.cwd).toBe(canonical);

    const result = await client.waitAgent(handle.id);
    expect(result.cwd).toBe(canonical);
    expect(client.statusAgent(handle.id)).toMatchObject({ cwd: canonical });
    expect(client.readAgentLog(handle.id).status?.cwd).toBe(canonical);
    await expect(client.cleanupAgent(handle.id)).resolves.toEqual({ cleaned: true });
    await client.close();
    await state.participants.close();
  });

  it("settles a supervisor step from a hub callback received by the resident host", { timeout: 60_000 }, async () => {
    // A minimal hub: every status call reports the job still running, so only
    // the callback can settle the step.
    const statusCalls: string[] = [];
    const hub = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const rpc = JSON.parse(body) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
        statusCalls.push(rpc.params.name);
        const text = JSON.stringify({ job_id: rpc.params.arguments.job_id, status: "running" });
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text }] } }));
      });
    });
    await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
    const callbackPort = await new Promise<number>((resolve) => {
      const probe = net.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const previousUrl = process.env.SUPERVISOR_URL;
    process.env.SUPERVISOR_URL = `http://127.0.0.1:${(hub.address() as net.AddressInfo).port}`;
    const state = await rootHarness("resident-supervisor-callback");
    const key = "c".repeat(64);
    const keyPath = path.join(state.root, "supervisor-callback.key");
    fs.writeFileSync(keyPath, `${key}\n`, { mode: 0o600 });
    const config: ResidentHostConfig = {
      ...state.config,
      supervisor: { timeoutMs: 5_000, callbackTarget: "fabric-test", callbackPort, callbackKeyPath: keyPath },
    };
    await state.mesh.put({
      key: "supervisor/steps/build",
      identity: state.identity,
      ifVersion: 0,
      value: {
        protocolVersion: 1,
        stepId: "build",
        kind: "run",
        idempotencyKey: "fabric/test/build",
        fingerprint: "f",
        request: { prompt: "build", notify_on_completion: true, parent_agent_id: "fabric-test" },
        state: "launched",
        jobId: "sub_1",
        attempts: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    const client = new ResidencyClient({
      config,
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      hostPath,
    });
    const url = `http://127.0.0.1:${callbackPort}${SUPERVISOR_CALLBACK_PATH}`;
    try {
      await client.ensureHost();
      // The receiver refreshes launched steps once when it binds.
      await waitFor(() => statusCalls.includes("status"), 15_000);
      const unauthorized = await fetch(url, { method: "POST", headers: { Authorization: "Bearer wrong" }, body: "{}" });
      expect(unauthorized.status).toBe(401);
      expect((state.mesh.get("supervisor/steps/build")?.value as { state: string }).state).toBe("launched");
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ source: "supervisor", event: "job.terminal", id: "sub_1", status: "done", event_id: "sub_1:completion" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ jobId: "sub_1", settled: ["build"] });
      expect(state.mesh.get("supervisor/steps/build")?.value).toMatchObject({ state: "settled", jobStatus: "done" });
    } finally {
      if (previousUrl === undefined) delete process.env.SUPERVISOR_URL;
      else process.env.SUPERVISOR_URL = previousUrl;
      await client.close();
      await state.participants.close();
      await new Promise<void>((resolve) => hub.close(() => resolve()));
    }
  });
});

it("observes resident dependency completion across atomic replacements and aborts cleanly", async () => {
  const state = await rootHarness("resident-dependency");
  const client = new ResidencyClient({
    config: state.config, mesh: state.mesh, participants: state.participants, mainAgent: state.mainAgent, hostPath,
  });
  const id = "a".repeat(32);
  const root = state.config.residencyRoot;
  const runDirectory = path.join(root, "runs", id);
  fs.mkdirSync(runDirectory, { recursive: true });
  fs.mkdirSync(path.join(root, "agents"), { recursive: true });
  const handle = { id, status: "running", name: "fixture", runner: "omp", transport: "process", cwd: state.root };
  fs.writeFileSync(path.join(root, "agents", id + ".json"), JSON.stringify({
    format: RESIDENT_HOST_FORMAT, rootId: state.config.rootId, id, runDirectory, handle,
  }));
  const controller = new AbortController();
  try {
    const cancelled = client.dependencyStatus(id, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toThrow(/aborted/);
    const waiting = client.dependencyStatus(id);
    await delay(10); // Let the foreground transition finish before the atomic replacement.
    const tmp = path.join(runDirectory, "tmp");
    fs.writeFileSync(tmp, JSON.stringify({ ...handle, status: "completed" }));
    fs.renameSync(tmp, path.join(runDirectory, "status.json"));
    await expect(waiting).resolves.toBe("completed");
    expect(client.currentHandle(id).status).toBe("completed");
  } finally {
    await client.close();
    await state.participants.close();
  }
});

it.skipIf(!hasResidentHost || !hasHostModel || process.platform === "win32")(
  "runs a resident chain after client shutdown and cancels a queued sibling", { timeout: 60_000 }, async () => {
    const state = await rootHarness("resident-chain");
    const client = new ResidencyClient({ ...state, hostPath });
    const first = await client.spawnAgent({ task: "STREAM_PREVIEW", transport: "process", residency: "durable" });
    const queue = (id: string, after: string) => client.spawnAgent(
      { task: "queued", transport: "process", residency: "durable" }, undefined, { reservedId:id, after });
    const second = await queue("a".repeat(32), first.id);
    const third = await queue("b".repeat(32), second.id);
    const sibling = await queue("c".repeat(32), first.id);
    expect(second.status).toBe("queued");
    expect((await client.cancelPending(sibling.id)).status).toBe("stopped");
    await client.close();
    await state.participants.close();
    const reconnect = new ResidencyClient({ ...state, hostPath });
    await waitFor(() => reconnect.statusAgent(third.id).status === "completed", 20_000);
    expect(reconnect.statusAgent(second.id).status).toBe("completed");
    expect(reconnect.statusAgent(sibling.id).status).toBe("stopped");
    await reconnect.close();
  });

describe("resident dependency recovery", () => {
  it("waits for host startup before sending a queued cancellation", async () => {
    const state = await rootHarness("cancel-reconnect");
    const client = new ResidencyClient({ ...state, hostPath });
    const startup = vi.spyOn(client, "ensureHost").mockRejectedValue(new Error("startup failed"));
    try {
      await expect(client.cancelPending("a".repeat(32))).rejects.toThrow("startup failed");
      expect(startup).toHaveBeenCalledOnce();
    } finally {
      startup.mockRestore();
      await client.close();
      await state.participants.close();
    }
  });

  it("settles a rejected launch and blocks its descendants before transport starts", async () => {
    const { ResidentDependencies } = await import("../src/residency/dependencies.js");
    const state = await rootHarness("queue-rejected");
    const root = state.config.residencyRoot;
    const parent = "a".repeat(32);
    const child = "b".repeat(32);
    const next = "c".repeat(32);
    const manager = new AgentManager(repo, { ...state.config.agents, enabled: false },
      { workerPath: fakeWorker, runRoot: path.join(root, "runs") });
    const launch = vi.fn(manager.spawn.bind(manager));
    const notify = vi.fn();
    const queue = new ResidentDependencies(state.config, manager,
      (request, id, signal) => launch(request, signal, id), notify);
    const client = new ResidencyClient({ ...state, hostPath });
    try {
      fs.mkdirSync(path.join(root, "agents"), { recursive: true });
      fs.writeFileSync(path.join(root, "agents", parent + ".json"), "{}");
      fs.mkdirSync(path.join(root, "runs", parent), { recursive: true });
      fs.writeFileSync(path.join(root, "runs", parent, "status.json"),
        JSON.stringify({ id: parent, status: "completed" }));
      queue.enqueue({ task: "first" }, child, parent, 0);
      queue.enqueue({ task: "second" }, next, child, 0);
      await waitFor(() => !queue.active);
      expect(launch).toHaveBeenCalledOnce();
      expect(client.statusAgent(child)).toMatchObject({ status: "failed", error: expect.stringContaining("disabled") });
      expect(client.statusAgent(next).status).toBe("failed");
      expect(notify.mock.calls).toEqual([[child, "failed"], [next, "failed"]]);
      expect(fs.readdirSync(path.join(root, "pending"))).toEqual([]);
    } finally {
      await queue.close();
      await client.close();
      await manager.close();
      await state.participants.close();
    }
  });

  it("resumes queued work after restart and never repeats an uncertain launch", async () => {
    const { ResidentDependencies } = await import("../src/residency/dependencies.js");
    const state = await rootHarness("queue-recovery");
    const root = state.config.residencyRoot;
    const parent = "1".repeat(32);
    const child = "2".repeat(32);
    const uncertain = "3".repeat(32);
    const pending = path.join(root, "pending");
    const parentDir = path.join(root, "runs", parent);
    fs.mkdirSync(parentDir, {recursive:true});
    fs.mkdirSync(pending, {recursive:true});
    const record = { rootId:state.config.rootId, after:parent, request:{task:"test"}, createdAt:Date.now(), retries:2 };
    fs.writeFileSync(path.join(pending, child+".json"), JSON.stringify({...record,id:child,phase:"waiting"}));
    fs.writeFileSync(path.join(pending, uncertain+".json"), JSON.stringify({...record,id:uncertain,phase:"dispatching"}));
    const worker = path.join(root, "runs", uncertain);
    fs.mkdirSync(worker, { recursive: true });
    const running = JSON.stringify({ id: uncertain, status: "running" });
    fs.writeFileSync(path.join(worker, "status.json"), running);
    const launches:string[] = [];
    const outcomes:string[] = [];
    const manager = new AgentManager(repo, state.config.agents, {workerPath:fakeWorker,runRoot:path.join(root,"runs")});
    const queue = new ResidentDependencies(state.config,manager,async (_,id)=>{
      launches.push(id);
      return {id,name:"test",status:"running",runner:"omp",transport:"process",cwd:repo};
    },(id,status)=>outcomes.push(id+status));
    try {
      queue.recover();
      expect(launches).toEqual([]);
      fs.writeFileSync(path.join(parentDir,"status.json"),JSON.stringify({id:parent,status:"completed"}));
      await waitFor(()=>!queue.active);
      expect(launches).toEqual([child]);
      expect(outcomes).toEqual([]);
      expect(fs.readFileSync(path.join(worker, "status.json"), "utf8")).toBe(running);
      const client = new ResidencyClient({ ...state, hostPath });
      expect(() => client.statusAgent(uncertain)).toThrow(/indeterminate/);
      fs.writeFileSync(path.join(worker, "status.json"), JSON.stringify({ id: uncertain, status: "completed" }));
      expect(client.statusAgent(uncertain).status).toBe("completed");
      await client.close();
      expect(fs.readdirSync(pending)).toEqual([]);
      queue.recover();
      expect(launches).toEqual([child]);
    } finally {
      await queue.close();
      await manager.close();
      await state.participants.close();
    }
  });
});
