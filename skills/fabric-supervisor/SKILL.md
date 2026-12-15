---
name: fabric-supervisor
description: Starts a persistent OMP Fabric supervisor that watches the main session toward a concrete goal and steers only when needed. Use for long-running goal supervision without another extension.
disable-model-invocation: true
---

# Fabric Supervisor

Create the supervisor with Fabric primitives; do not install a supervisor extension. Derive a concrete, measurable goal from the skill arguments or active request without asking for information already present.

Use the native Fabric API inside fabric_exec. Pass the goal as strings.goal. Use the actor owner for independent review. Leave the model selector empty to inherit OMP defaults.

```ts
return await supervisor.watch({ goal: omp.goal, execution: "actor" });
```

This subscribes to agent_end and tool_error. It stays silent during progress, must never request credentials and reports "Goal verified complete." only after validation. Use supervisor.inspect, pause, resume or stop with the returned id. For custom model selection only, use `<skill-dir>/../fabric-ambient/references/setup.md` with a separate actor name and the read-only review policy.

## Completion criterion

Verify the returned actor has both events, read-only tools and triggerTurn enabled. Report the goal, ID and status. Report any conflict without recreating or retrying automatically. Do not wait.
