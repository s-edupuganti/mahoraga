# Synthetic action timing

Run from the repository root with the workspace dependencies installed and Node 22.21.1.

```sh
node --test scripts/freefall-lab/feedback/score.test.mjs
node scripts/freefall-lab/feedback/fixture.mjs
```

The example generates two invented runs in memory. It opens no apps, uses no model and reads no
screen or field content. All identity, state and timing evidence is synthetic. A passing example
cannot establish native behavior, performance or a speed threshold.

Each run expects 80 cases, with 20 clicks and 20 single insertions on each of the direct and
delegated Pi routes. Each group reports the expected, verified, held, failed, unknown, uncertain
and missing counts. A duplicate fails its case. An unplanned row counts as unexpected.

Every record must match the planned target and its original instance, trial, action, route,
suite, app, controller, run and monotonic clock. After a blank baseline, the fixture must
independently confirm one exact effect on that instance and no other effects. The first correct
picture must have been captured after dispatch and no earlier than the effect. It can arrive
before the acknowledgement. A later replacement or conflicting observation invalidates the case.

Only a complete, fully verified, non-superseded run gets timings. Each group reports median and
nearest-rank p95 in milliseconds for model start to finish, dispatch to first correct picture
received, and dispatch to final independent verification. For two distinct eligible runs of the
same suite, `paired` reports the same statistics on per-case candidate minus baseline differences.
A null result means the comparison was withheld.
