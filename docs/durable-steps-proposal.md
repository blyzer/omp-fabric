# Durable steps: who owns durable work?

Status: **decided: Design B** (2026-12-08). Compares two
ways to give Fabric durable steps: work that outlives the OMP session that
started it, can run on another machine over SSH, and can run on a schedule.

## Decision

Fabric adopts **Design B**: omp-supervisor owns durable jobs, and Fabric only
calls it and keeps a step ledger in the mesh. The deciding reason is reach: SSH
targets and schedules are needed, and Supervisor already runs both and survives
restarts. Design A would first need a networked mesh.

Design B's two main weaknesses were an unsafe launch-retry and callbacks that
only reached `grok-*` peers. Both are addressed by Supervisor changes on branch
`feat/idempotency-and-completion-callbacks` (blyzer/omp-supervisor#1; see
[Supervisor changes](#supervisor-changes-for-design-b)). The Fabric side is the
`supervisor` provider, documented in [Supervisor steps](supervisor.md).

Sources read: `docs/residency-runtime.md`, `docs/state-layer.md`,
`docs/agents.md`, `src/residency/*`, `src/mesh/store.ts`, `src/schema/controller.ts`
in this repo; `plugins/supervisor/src/{main,jobs,webhook,continuation,grok_ask}.go`
and `README.md` in Xytronix/omp-supervisor at `1bd2673` (v0.6.0).

## What exists today

### Fabric durable residency

- `residency: "durable"` actors and one-shot agents move to one hidden
  **resident host per Fabric root**. The host is a detached
  `omp --mode rpc --no-session --no-extensions --no-skills --no-lsp --extension omp-entry.js` started by
  `launcher.js` **on the local machine**.
- Control goes through files under `<meshRoot>/residency/<digest(rootId)>/`:
  `config.json`, `owner.json`, `requests/`, `responses/`, a lock file.
- The host exits after a 30 s idle grace once it owns no live durable actor or
  running durable agent. Nothing wakes it at a set time.
- **No SSH**: there is no remote launcher and no network transport. The mesh is a
  local file store (`events.jsonl`, `state.json`, `sequence`, `.lock`), so a host
  on another machine could not share it.
- **No schedule**: there is no schedule store and no timer. The only triggers are
  a request from a live session and mesh subscriptions.
- Durable E2E is POSIX-only. On Windows the launcher hangs.

### Where the journal lives and what survives a restart

- Mesh root: `OMP_FABRIC_MESH_ROOT`, otherwise `mesh.root`, otherwise
  `<project>/.omp/fabric/mesh/`.
- The state-layer timeline is the mesh topic `fabric.state` in
  `<meshRoot>/events.jsonl`. The append-only log is capped at 64 MiB by default,
  and reads are bounded by `mesh.maxReadEvents`. The CAS head `state/current`,
  the goal and the complexity ledgers are mesh keys in `<meshRoot>/state.json`.
- Schema transaction journals are in `<meshRoot>/schema-transactions/<id>.json`.
  They are recovered when the controller is constructed.
- All of these are on disk, so they **survive a resident-host restart**. Two limits
  apply:
  - Requests that were in `processing/` when the host died get an "outcome is
    indeterminate after resident host restart" response. They are not re-run.
  - A durable actor is re-adopted only after its lineage root is provably dead.
    I found no code that resumes a one-shot durable agent that was mid-run.
  - Old non-current events are lost to retention. Protocol-2 committed heads keep
    their current record and certificate.

### omp-supervisor

- MCP tools for the job lifecycle:
  - `run`: `machine`, `prompt`, `model`, `thinking`, `cwd`, `yolo`, `max_time`,
    `title`, `options`, `session_id`/`resume`, `continue`, `steerable`,
    `fallback`, `tools`, `max_cost`, `source`, `secondary_parents`/`parents`,
    the `parent_*`/`root_session_id` linkage fields, `notify_on_completion` and
    `caller_model_policy`.
  - `status`, `result`, `cancel` (`job_id` or `schedule_id`), `extend`.
  - `steer`/`message` continue a finished job by launching a resumed child.
  - `schedule` runs a follow-up after a job ends.
  - `cron` runs recurring or one-shot jobs.
- Jobs are stored one per file, atomically and fsync'd, in
  `$SUPERVISOR_DATA_DIR/jobs/<id>.json` (default `~/.omp/supervisor`). They are
  reloaded at start-up. A `running` job whose PID is gone becomes `error`, and
  deadlines are re-armed.
- SSH machines from `machines.json` run jobs through `omp-rpc-host.mjs`. Cron
  definitions, schedules and a delivery outbox persist and survive restarts.
- A local session can start both SSH jobs and cron jobs: `remote` op `spawn`
  with a `machine`, and `cron` with a `machine`. The Supervisor hub must be
  running.
- Completion webhooks go only to exact `grok-*` peer ids listed in
  `SUPERVISOR_COMPLETION_WEBHOOKS`. A job must also opt in with
  `notify_on_completion`. Each job gets one best-effort POST with no retry.

## Design A: Fabric residency owns all durable work

Durable steps are Fabric participants owned by resident hosts. Fabric builds the
missing parts:

1. **Step journal** in the mesh (`fabric.steps` topic plus `steps/<id>` CAS
   keys). It records `pending -> launched -> settled` with idempotency keys, so a
   restart can tell "never launched" from "launched, outcome unknown". This fixes
   today's "indeterminate" outcome.
2. **Scheduler** inside the resident host: `steps/schedules/*` keys. The host does
   not idle-exit while a schedule is pending. Alternatively, an OS timer
   (launchd/systemd/cron) runs `launcher.js` when a step is due, which keeps the
   idle-exit model.
3. **Remote residency**: an SSH launcher
   (`ssh host omp --mode rpc --extension omp-entry.js`) plus a networked mesh.
   Today the mesh is a local file store with a file lock and CAS, so remote
   hosts need one of these:
   - a mesh server that remote hosts write to over the SSH channel, or
   - a per-host mesh with a replication and ownership protocol.
4. Port what Supervisor already has: retries and backoff, missed-run catch-up,
   deadlines, cost caps, delivery outbox, and access and model policy for remote
   targets.

Pros:
- One store and one model. Steps, actors, subscriptions, the state layer and
  schema transactions share the same CAS and certification semantics.
- No external service, token or Go binary.

Cons:
- Item 3 is a distributed-systems project. It turns the mesh from a local file
  store into a networked one.
- Duplicates a scheduler and an SSH runner that already exist.
- Still POSIX-only until the Windows launcher is fixed.

## Design B: omp-supervisor owns durable jobs; Fabric only calls it

Fabric keeps its workflow and claims in the mesh and hands execution to
Supervisor:

1. **Supervisor provider** in Fabric (or direct `mcp.supervisor.*` calls from
   `fabric_exec`):
   - a step maps to `run` with `machine`, `cwd`, `model`, `max_time`, `tools`
     and `max_cost`
   - continuation maps to `steer`/`message`
   - "then" maps to `schedule`
   - recurring work maps to `cron`
   - control maps to `status`, `result`, `cancel` and `extend`
2. **Step ledger** in the mesh: `steps/<id> -> { job_id | cron_id, machine,
   idempotencyKey, state }`. Supervisor's job store is the source of truth for
   execution. The mesh is the source of truth for the workflow.
3. **Launch idempotency**: Fabric writes `steps/<id>` as `pending` with a key
   before calling Supervisor, then passes the same key as `idempotency_key` to
   `run` or `schedule`. After a restart it repeats the identical call. It gets
   back the original `job_id` or `schedule_id` (`idempotent_replay: true`), or
   a fail-closed `indeterminate` error if the Supervisor itself crashed
   mid-launch. Keys look like `<rootId>/<stepId>`.
4. **Completion**: Fabric passes `notify_on_completion` with `parent_agent_id`
   set to either:
   - a callback webhook id configured in `SUPERVISOR_CALLBACK_WEBHOOKS`, or
   - the exact `agt_` id of a registered Fabric session.

   Delivery is retried durably across Supervisor restarts and is at least once,
   so Fabric deduplicates on the job id or `event_id`. Fabric still reconciles
   by reading `status` when a session or resident host starts, because a
   callback can exhaust its retries while Fabric is down.
5. A remote job is a plain OMP session. Fabric features inside it need Fabric
   installed on that host. The job's mesh is that host's mesh, so cross-host
   results come back through `result`, not through mesh state.

Pros:
- SSH targets, cron with catch-up and retries, restart recovery, deadlines,
  cost caps, access and model policy, and Windows remote hosts are already built
  and tested.
- Fabric's change is an adapter plus a ledger.

Cons:
- Two durable stores that must be reconciled. Exactly-once launch now rests on
  Supervisor's `idempotency_key`, which fails closed (never duplicates) in the
  one case it cannot settle: a Supervisor crash mid-launch.
- Supervisor jobs are OMP sessions, not Fabric actors. There is no serial
  mailbox, mesh subscriptions or shared CAS state across machines.
- Adds a runtime dependency: a running hub, a token and a Go binary.

## The deciding trade-off

**One consistent journal versus reach beyond one machine.**

Design A keeps every durable fact behind one local CAS mesh. A step, its
evidence and its certification commit together. The cost is that durable work
stays on one host until Fabric builds a networked mesh. Design B gets SSH and
schedules now from a substrate that already survives restarts. The cost is that
step state is split between two stores and reconciled after the fact, so launch
is at-least-once unless Supervisor gains idempotency keys.

If durable steps must run on other machines or on a timer soon, choose B. The
mesh ledger should record only intent and `job_id`, and the step should not be
certified until `result` is read back. If durable work can stay on the
developer's machine, choose A. It needs only items A1 and A2: a step journal and
a host-side scheduler.

Durable steps must reach SSH machines and schedules, so **B was chosen**.

## Supervisor changes for Design B

On omp-supervisor branch `feat/idempotency-and-completion-callbacks`
(blyzer/omp-supervisor#1, `go test -race` green):

- **`idempotency_key` on `run` and `schedule`.**
  - The key is reserved and fsynced under
    `<SUPERVISOR_DATA_DIR>/idempotency/` before the launch or queueing starts.
  - Keys are scoped per caller token and separately per tool.
  - A replay with the same arguments returns the first `job_id` or
    `schedule_id`. Different arguments are refused.
  - Linkage and provenance fields are not compared.
  - A Supervisor crash mid-operation leaves the key `indeterminate`, which
    fails closed.
- **Completion callbacks beyond `grok-*`.**
  - New webhook ids come from `SUPERVISOR_CALLBACK_WEBHOOKS`. A live registered
    agent can also be a target, matched by exact id only, and the caller needs
    the `prompt` op.
  - The callback state is stored in the job record and retried 6 times with
    backoff across restarts.
  - Payloads carry `event_id` and `delivery_attempt`.
- The `remote` tool gains `idempotencyKey` for `spawn` and `schedule`.

Not yet covered: `cron` has no idempotency key (Fabric creates crons rarely and
can look them up by name), and key records are never pruned.

## Open questions

- Is a Supervisor hub on every developer machine acceptable as a dependency?
- Which callback route should Fabric use?
  - A webhook needs an HTTP listener in the resident host.
  - Agent registration needs Fabric sessions to register with the hub.
- In B, does a step's evidence run where the job ran (remote) or where Fabric
  certifies (local)?
- Should the Supervisor changes go upstream to Xytronix/omp-supervisor or stay
  in a fork?
