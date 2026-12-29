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
