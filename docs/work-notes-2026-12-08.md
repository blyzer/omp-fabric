# Work notes: 2026-12-08

A summary of one day's work on durable steps across omp-fabric and
omp-supervisor. Everything landed on the blyzer forks; nothing went to
tickernelz/omp-fabric or Xytronix/omp-supervisor.

## Design

- [Durable steps](durable-steps-proposal.md) compares two designs. In A, Fabric
  residency owns all durable work. In B, omp-supervisor owns durable jobs and
  Fabric calls it.
- The deciding trade-off is one consistent journal (A) versus reach beyond one
  machine (B). Durable steps had to run on SSH machines and on schedules, so B
  was chosen.

## omp-supervisor (blyzer/omp-supervisor#1, merged)

- `run` and `schedule` accept `idempotency_key`. A repeated call with the same
  key and arguments returns the original job or schedule. A Supervisor crash
  mid-launch leaves the key `indeterminate`, and the key then refuses retries.
- `notify_on_completion` reaches webhooks from the new
  `SUPERVISOR_CALLBACK_WEBHOOKS` and live registered agents, as well as
  `grok-*` peers. Delivery state lives in the job record, retries survive hub
  restarts, and receivers deduplicate on `event_id`.
- The branch was rebased onto v0.7.1 before merging. The planned upstream PR
  to Xytronix was cancelled.

## omp-fabric

- **Supervisor provider** (#2, #4): `supervisor.start`, `status`, `result`,
  `cancel` and `list`, with a step ledger in the mesh at
  `supervisor/steps/<stepId>`. A step is recorded before the hub is called, so
  a retried `start` returns the original job. See
  [Supervisor steps](supervisor.md).
- **Completion callbacks** (#4): a loopback receiver in the resident host
  settles steps from hub callbacks. One host per project holds the port and
  stays up while a step waits for its callback.
- **Resident host fix** (#4, then upstream's version in #7): OMP refuses
  `--no-tools` next to `--extension`, so the host never started. Upstream
  1.29.0 fixed it with an empty `--tools=`. The fork adopted upstream's fix and
  dropped its own.
- **Windows CI** (#5): supervisor tests used POSIX paths and file modes. The
  fixtures now build paths with `path.join`.
- **Release** (#6, #7): the CHANGELOG has a summary of this work. `main` merged
  upstream through 1.29.0, was bumped to 1.30.0, tagged `v1.30.0`, and
  [omp-fabric v1.30.0](https://github.com/blyzer/omp-fabric/releases/tag/v1.30.0)
  was published on the fork. Upstream already owns `v1.29.0`, so the fork's
  release is 1.30.0.

## Known issues

- The residency end-to-end tests run only when `PI_CODING_AGENT_DIR` points at
  an agent directory with a model. Otherwise the suite skips them.
- `tests/participant-directory.test.ts` fails about two runs in three on this
  machine, and the state-provider certificate test times out locally. The
  merges did not touch either area.
- Nothing in the CI matrix runs the residency end-to-end tests, so the callback
  receiver and the launcher fix are only checked locally.
