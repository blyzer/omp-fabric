# Goal supervision

Inside `fabric_exec`, start one watch and keep its returned ID. No skill or Go hub is required.

```ts
return await supervisor.watch({ goal: "Finish the migration and verify all tests pass." });
```

Use the ID for later operations. Each line below is a separate example.

```ts
await supervisor.inspect({ id });
await supervisor.pause({ id });
await supervisor.resume({ id });
await supervisor.stop({ id });
```

The guest helpers call the registered `agents.supervise` action. Code using the generic bridge can call `tools.call("agents.supervise", { action: "watch", goal })`. The agents provider and its normal permissions must be available.

| execution | Owner and behavior |
| --- | --- |
| `auto` (default) | Reuse a matching supervisor actor first. Otherwise use OMP when the interactive host already has a goal or is idle with session modes available. During a tool turn with no active goal, or without session modes, use an actor. |
| `omp` | Use OMP's built-in goal mode directly. Requires an interactive host with session modes. Changes can return busy during a turn. An existing matching objective shares its controls, including stop, which drops the OMP goal. |
| `actor` | Use a separate OMP reviewer with the session actor store and mesh enabled. This is also the default supervisor skill's choice. |

For an **independent reviewer**, choose `execution: "actor"`. This actor has read, grep, find and ls with extensions disabled. It uses existing coalesced agent_end and tool_error subscriptions. Each review may consume model tokens. Pausing unsubscribes future events and allows already queued work to finish. Stop cancels the actor. Repeating watch with the same goal reuses it even when paused. A different goal or an existing unrelated actor named supervisor requires explicit resolution.

No timers, periodic model calls or automatic retries are added. Busy, disabled and conflict errors propagate. A stopped state alone does not establish successful completion. OMP IDs identify a session and objective, so starting the same objective again in that session reuses the ID. Use the existing execution router for durable jobs and remote machines. A goal watch observes the local session and does not transfer its transcript to a hub.

# Supervisor steps

See [execution routing](execution-routing.md) for local and remote alternatives. Fabric connects on demand to an existing hub. It never starts a Go process itself. Allow the `capabilities` operation for the caller. An unconfirmed launch stays pending and can be retried with the same request.

The `supervisor` provider runs durable steps as jobs on an
[omp-supervisor](https://github.com/Xytronix/omp-supervisor) hub and keeps a
step ledger in the project mesh. The hub owns execution: SSH machines, agent
backends, follow-up schedules, deadlines, cost limits and recovery after the
hub restarts. Fabric records what it asked for and which job answers it. This
is design B in [Durable steps](durable-steps-proposal.md).

The provider is off by default. It needs `supervisor.enabled`, the mesh
(`mesh.enabled`), and a hub that confirms protocol v1 idempotency through `capabilities` for each `run` or
`schedule`.

## Connection

Fabric reaches the hub the same way the omp-supervisor plugin does, so a
machine already set up for the plugin needs no Fabric-specific settings.

| Value | Source, first match wins |
| --- | --- |
| Hub URL | `SUPERVISOR_URL`, the `url` field in `~/.omp/agent/supervisor-connection.json`, `http://127.0.0.1:$SUPERVISOR_PORT` (default port 18200) |
| Hub token | `SUPERVISOR_TOKEN`, the connection file `token`, then the local registry token file (only for the local default hub) |
| MCP URL | `SUPERVISOR_MCP_URL`, then `<hub URL>/mcp` |
| Caller token | `SUPERVISOR_CALLER_TOKEN`, the connection file `caller_token` |

The bearer token is sent only when the MCP URL has the hub URL's origin.

## Actions

- `supervisor.start({ stepId, prompt, ... })` starts a step.
  - Optional fields: `machine`, `model`, `thinking`, `cwd`, `maxTime`,
    `title`, `tools` and `maxCost`.
  - With `after: "<stepId>"` the step becomes a Supervisor schedule that runs
    when the other step's job ends. It inherits that job's machine, tools and
    cost limit.
- `supervisor.status({ stepId })` asks the hub about the step and records the
  answer. It never launches anything.
- `supervisor.result({ stepId, maxChars? })` reads the job's report. A
  finished job settles the step.
- `supervisor.cancel({ stepId })` cancels the running job, or the schedule
  before it fires.
- `supervisor.list({ state?, limit? })` reads the ledger without contacting
  the hub.

## Ledger and idempotency

Each step is the mesh key `supervisor/steps/<stepId>`. Its state is one of the
following:

| State | Meaning |
| --- | --- |
| `pending` | Recorded; the hub has not confirmed the launch |
| `launched` | The hub returned a job (or a schedule that has not fired yet) |
| `settled` | The schedule was canceled or the job ended (`done`, `error` or `canceled`) |
| `failed` | The hub refused the launch or the schedule failed |
| `indeterminate` | The hub restarted mid-launch; a job may or may not exist |

`start` works in three steps:

1. It CAS-creates the row as `pending` with the exact request.
2. It calls the hub with `idempotency_key: fabric/<mesh namespace>/<stepId>`.
3. It CAS-records the returned id.

If Fabric crashes or loses the answer between steps 1 and 3, calling `start`
again with the same `stepId` and request resends the stored request. The hub
returns the original job and launches nothing new.

Other behaviour:

- A different request under an existing `stepId` is refused.
- A refused launch can be retried. Steps with a schedule ID retain that ID even after failure or cancellation.
- An `indeterminate` step is never retried. Inspect the hub's jobs, then use a
  new `stepId`.
- The mesh namespace is derived from the mesh root, so two projects that share
  a hub and an anonymous caller scope cannot collide.

Every state change also publishes an event on the mesh topic
`fabric.supervisor`.

## Completion callbacks

With a callback receiver, finished steps settle without anyone calling
`supervisor.status`. The hub posts to the receiver when a job ends, and the
receiver writes the outcome to the ledger.

Configure it in `.omp/fabric.json` (both keys are file-only):

```json
{
  "supervisor": {
    "enabled": true,
    "callbackTarget": "fabric-myproject",
    "callbackPort": 18210
  }
}
```

Then register the receiver with the hub. Add an entry to the hub's
`SUPERVISOR_CALLBACK_WEBHOOKS`, using the key from
`~/.omp/fabric/supervisor-callback.key` (`OMP_FABRIC_SUPERVISOR_CALLBACK_KEY_FILE`
overrides the path):

```json
[{ "id": "fabric-myproject", "url": "http://127.0.0.1:18210/fabric/supervisor/callback", "key": "<key file contents>" }]
```

Fabric creates the key file (mode 0600) the first time a session loads this
configuration. Restart the hub after editing its environment.

How it runs:

- The receiver lives in the Fabric resident host and listens on `127.0.0.1`
  only, so the hub must run on the same machine. Jobs it runs on SSH machines
  still call back, because the hub sends the callback.
- Launching a step with a callback starts this session's resident host if it
  is not running. A new session also starts it when the ledger still holds
  launched steps that wait for callbacks.
- One resident host per project holds the port. It stays up while any launched
  step waits for its callback, and exits after the usual idle grace once none
  does. Another host retries the port every 10 seconds while it runs.
- Each callback must carry the key as a bearer token. A `job.terminal` callback
  settles every step linked to that job. For a schedule step whose job is not
  known yet, the receiver asks the hub for the schedule's child job first.
- Callbacks are delivered at least once, and settling the same step twice
  changes nothing. A failed ledger write answers 503, so the hub retries.
- When the receiver starts listening, it refreshes every launched step once,
  which settles steps whose callback arrived while nothing listened. After the
  hub runs out of retries (about two hours), this refresh or a
  `supervisor.status` call is the only way the step settles.

`callbackTarget` alone asks the hub for callbacks and starts no receiver. Use
it for an `agt_` target or a receiver outside Fabric.

### Who starts the worker?

Each execution receipt identifies one owner. A session job uses Fabric's local
OMP agent manager. A durable local job uses the resident host. A Supervisor
job goes through the hub's `run` or `schedule` tool. Fabric records the hub ID
under the step ID and does not spawn a second local agent for that step.

If the hub pauses a worker for quota recovery, it can start a replacement
process using the saved session and the same job ID. Fabric observes the
existing job through status and callbacks. After a lost launch response,
repeat the same keyed request with the same owner. Switching owners or using
a new key can create a second job.

### Worker recovery with Supervisor 0.10

For an OMP worker on the local hub, opt into RPC with
`execution.run({provider:"supervisor", stepId:"review", prompt:"Review the change", steerable:true})`.
Quota recovery needs a saved session, a confirmed reset and remaining time.
The hub can resume twice. The option alone never selects a remote owner.

Read a hub step with `await supervisor.status({stepId})`. A running worker can
report `retry` with `startedAtMs`, `delayMs`, `attempt`, and `maxAttempts`.
For a quota pause it can also report `recoveryAttempt` and `quotaResetAtMs`.
Compare the next attempt time with the optional ISO `deadline`. Supervisor
owns the saved session and resumes eligible jobs under the same job ID.
`quotaRecoveries` records observed resumptions. A pause keeps the step launched.

A terminal `terminationReason` of `provider_policy` indicates a refusal. Do not
resubmit the prompt automatically. Use the existing step ID for ambiguous
launch responses. Completion callbacks settle the same ledger and clear
pending retry timing. Older hubs can omit these fields. Fabric adds no
background status requests or local worker retry loop.
