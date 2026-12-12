# @kawal/adapter-host

Runs language adapters in-process or out-of-process over the JSON-RPC stdio protocol, validating
everything they return.

|           |                                                                                 |
| --------- | ------------------------------------------------------------------------------- |
| Location  | `packages/adapter-host`                                                         |
| Kind      | package                                                                         |
| Status    | In progress (M0): selection, JSON-RPC connection, and process launcher done     |
| Milestone | M0; sandboxed launch with the `sandbox` package; new methods with each provider |

## Requirements covered

| ID         | Status  | Tests                                                                                        |
| ---------- | ------- | -------------------------------------------------------------------------------------------- |
| FR-LANG-02 | Partial | `src/connection.test.ts`, `src/select.test.ts` (every adapter message and detection checked) |
| FR-LANG-03 | Partial | `src/select.test.ts` (every applicable adapter selected)                                     |
| FR-LANG-06 | Partial | `test/process-adapter.test.ts` (a stub process adapter passes the conformance kit)           |

## Public API

- `selectAdapters(adapters, repo)`, `SelectedAdapter`: runs `detect` on every adapter, validates
  each detection, and returns the adapters that own files, sorted by ID. Duplicate IDs are refused.
- `launchProcessAdapter(spec)`, `ProcessAdapterSpec`, `ProcessAdapter`: starts an out-of-process
  adapter, completes the `initialize` handshake, and returns it as a `LanguageAdapter` plus
  `close()`.
- `AdapterConnection`, `AdapterMethodParams`: the host side of one JSON-RPC connection over any
  byte streams.
- `checkDetection(adapterId, detection, files)`: the detection checks used above.

## Trust rules

Adapters are untrusted, including their output.

- **Launch.** A process adapter runs without a shell, and its environment is only `spec.env`: nothing
  is inherited from the host. On Windows, libuv still adds the variables a process needs to start
  (`SYSTEMROOT`, `PATH`, `TEMP`, `USERPROFILE`, …). Linux, where Kawal Cloud runs, adds none. The
  command comes from Kawal's configuration, never from the scanned repository. In M0 the process
  runs directly on the host; the `sandbox` package will isolate it (ARCHITECTURE §14).
- **Messages.** Every message is schema-validated, and every result is checked against the method
  that was requested. Detections must be sorted and own only files that are in the snapshot.
- **Failures.** A malformed frame, an invalid message, an unknown response ID, or a request from the
  adapter ends the connection. A wrong result shape or an adapter error fails only that request.
  Every request has a timeout; a late answer after a timeout is ignored. `close()` asks for
  `shutdown`, then kills the process if it hasn't exited in time.

## Error codes

| Code                     | Meaning                                                                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ADAPTER_LAUNCH_FAILED`  | The adapter command could not be started (also when the operating system refuses at once, as Linux does for a path through a file) |
| `ADAPTER_EXITED`         | The adapter process exited, closed its output, or was closed                                                                       |
| `ADAPTER_TIMEOUT`        | A request got no answer in time                                                                                                    |
| `ADAPTER_REQUEST_FAILED` | The adapter answered with a JSON-RPC error                                                                                         |
| `ADAPTER_PROTOCOL_ERROR` | Malformed frame or message, invalid result or detection, bad protocol                                                              |
| `ADAPTER_ID_CONFLICT`    | Two adapters passed to `selectAdapters` share an ID                                                                                |

## Dependencies

- `@kawal/adapter-sdk`: the `LanguageAdapter` interface, framing, and protocol version.
- `@kawal/core`: schema validation, generated protocol types, errors, comparators.
- `node:child_process`: starting adapter processes.

## Tests

`test/bin/stub-adapter.ts` is a stub out-of-process adapter written only from the protocol, with no
Kawal imports, as an adapter in another language would be. Its modes (`crash`, `hang`, `garbage`,
`foreign`, `wrong-shape`, `old-protocol`, `env`) misbehave on purpose.
