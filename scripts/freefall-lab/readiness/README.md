# Drive readiness examples for review

Run the proposed [Shell trial cases](./examples.mjs) offline from the repository root. Nothing
connects to Freefall, starts capture or sends input. The second command prints the same cases as
plain JSON for another adapter.

```sh
node --test scripts/freefall-lab/readiness/readiness.test.mjs
node --input-type=module -e 'import { examples } from "./scripts/freefall-lab/readiness/examples.mjs"; console.log(JSON.stringify(examples))'
```

Compare the adapter's decision with `expected` for each case. Only `request` and `reply` represent
wire data, with authentication omitted. A null reply models a disconnected socket. The caller
pins `target`, checks the responding port and measures `elapsedMs` locally. The echoed probe
identifies one request. Frame age plus the whole round trip must fit the example's 250 ms budget.
That number is illustrative.

`check_permission` means run Mahoraga's normal permission checks. No reply grants access.
A missing acknowledgement leaves an `unresolvedAction` even after a healthy status. Inspect the
effect before deciding what to do next. Never replay the action automatically.

The names and rules are proposals for Sid's connected-app trial. A shared contract change still
needs a separate review from both owners.

## Offline transport trial

With the workspace dependencies installed, Node 22.21+ and Python 3.11+ on macOS or Linux, run

```sh
node scripts/freefall-lab/readiness/probe.mjs
```

The [trial bridge](../connected/README.md) sends one status request per case to a disposable
Unix socket. The controller sees only the operation, probe and dummy token. A returned envelope
must match a known fixture exactly to reach JavaScript by index. No payloads are printed.
The original caller supplies the target, port, unresolved action and illustrative clock to the
same decision function as the table tests. Only the ready case reaches `check_permission`.

The benchmark repeats the ready fixture on new connections. It excludes 10 warmups, then
measures 100 full calls on a monotonic clock from before request encoding through reply
validation and socket cleanup. Byte totals include both line endings and the dummy token.
Median and nearest-rank p95 use successful calls only. Failures remain in the sample count
and byte totals. The operation counts include the table, warmups and measured calls.

This measures **offline transport overhead only**. It cannot establish real controller latency
(#15), readiness at dispatch (#132), parity or shipping defaults. The proposal still needs
both owners' review.
