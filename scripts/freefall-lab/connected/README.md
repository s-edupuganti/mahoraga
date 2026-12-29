# Connected-only bridge trial

Run from the repository root with Python 3.11+ on macOS or Linux. The tests use the standard
library and a temporary Unix socket. They load no Freefall code and send no desktop input.

```sh
python3 -I -B -m unittest discover -v -s scripts/freefall-lab/connected
```

The [reference bridge](https://github.com/s-edupuganti/freefall/blob/07f94626/src/freefall/mcp/__init__.py#L82-L151)
can start a local session. This trial accepts only dummy tokens and creates a private socket
location for the fake controller. It supports `tasks`, a single synthetic `act` click and the
[proposed offline status probe](../readiness/README.md#offline-transport-trial). One
deadline covers the connection, write and first newline-terminated reply, limited to 64 KiB.

| Offline case                         | Requests | Synthetic button presses | Result                   |
| ------------------------------------ | -------: | -----------------------: | ------------------------ |
| Missing or refused socket            |        0 |                        0 | Unavailable              |
| Read tasks                           |        1 |                        0 | Empty task list          |
| Offline, wrong token or denied click |        1 |                        0 | Explicit rejection       |
| Matching acknowledgement             |        1 |                        1 | Original reply value     |
| Disconnect before or after effect    |        1 |                   0 or 1 | Unverified in both cases |

A lost or ambiguous acknowledgement raises `TrialError` with `unverified=True`. Inspect the
effect before deciding what to do next. The bridge never retries. Tests count requests and
effects separately and fail on attempts to start a local session or capture.

For a later isolated MCP test, bind the fake controller to `trial.socket_path` and pass the
instance to `build(bridge=trial)`. The stdio lifespan awaits `trial.close()`. This trial
does not establish live readiness, permission or actual screen effects.
