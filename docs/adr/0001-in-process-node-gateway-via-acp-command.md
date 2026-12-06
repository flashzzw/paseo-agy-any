# Run the Unary Gateway in-process while launching `agy` through `runAcpProvider({ command })`

Status: accepted

We run the local Unary Gateway inside the Paseo plugin's Node.js server process while continuing to launch `agy acp` through `runAcpProvider({ command })` (injecting per-session gateway credentials via `connect()` and `session.open` `config.env`), rather than keeping an embedded Python launcher or switching to `runAcpProvider({ connector })`.

## Considered Options

- **Embedded Python launcher (`server/gateway.py` + `gateway-source.ts`)**: Required Python 3 (and a hardcoded Windows `miniconda3` path), duplicated source across 4 generated artifacts, spawned a DNS subprocess on every request, and lost all gateway logs because `runAcpProvider({ command })` discards `child.stderr`.
- **`runAcpProvider({ connector })` spawning `agy` directly**: Captures `agy`'s own `stderr`, but bypasses Paseo's `observePartialWireReads` (needed for reliable `loadReplayQuietPeriodMs` session replay), daemon `ProviderRegistration.command` launch overrides, and native `cwd`/`env` propagation.

## Consequences

- Gateway logs, live settings, per-session Thinking Policy, and Request Telemetry all run in-process with zero external runtime dependencies.
- `agy`'s own process `stderr` remains suppressed by Paseo's `command` runner, so startup/CLI diagnostics rely on Preflight Check (`status` and `installation.inspect`).
