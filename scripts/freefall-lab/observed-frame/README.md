# Keep the observed frame for one Drive edit

Use a Unix Python 3.12 environment with the Freefall test dependencies and a local copy of
[Freefall `07f94626`](https://github.com/s-edupuganti/freefall/tree/07f946267b24154658c5506bef07ae13e83a074e).

```sh
python -I -B scripts/freefall-lab/observed-frame/run.py /path/to/freefall
```

The runner fingerprints the Python controller and its test helpers, then runs a private
copy with an empty home and provider environment. It uses the same Unix test client as
the TextEdit trial, the local safety gate, synthetic images and a recording peer. No
app, device, live model or installation is involved.

## What the peer received

In these three cases each caller saw frame 18. Counts exclude the common setup command.

| Change before typing                          | Baseline wire frame | Guarded wire frame | Guarded focus queries |
| --------------------------------------------- | ------------------- | ------------------ | --------------------- |
| Same target and frame                         | 18                  | 18                 | 1                     |
| Identical JPEG, another Untitled window at 19 | 19                  | Held               | 0                     |
| Another app at 19                             | 19                  | Held               | 0                     |

The successful edit takes one observation, one AX focus query and one typing command in
both arms. The binding adds no requests. If frame 19 arrives during the focus query,
the last check withholds the command. In the lost-ack case the peer records the
command, withholds its reply and the caller cancels the wait. Even a new frame cannot
authorize a replay.

The opt-in guard retains the actual frame used by `Session.call("observe")`. It passes
that object to `SessionBrain.raw`, preserving the normal mode, freshness, element and
authorization checks. It also checks the evidence again at the existing `before_send`
hook. The 1.5 s lab limit combines the reported capture-to-send interval with time
since receipt, excluding transit between clocks. Missing capture timing or an AX table
holds the edit. The trial requires exactly one matching AXTextArea in the observed
table and rejects a disabled row. A unique title in one table cannot identify a
window or document over time. The pinned Swift client omits `secure` on ordinary
fields. Null, zero, a secure role, an unknown role or a mismatched title all
withhold typing.

**Keep this experiment offline.** Even a heartbeat with identical bytes can hide a
different window. Refusing every replacement frame could block every live turn.
A stable frame cannot prove focus stayed in one window or that text landed. Those checks
belong to the native client and post-input verification. The trial assumes one caller
and one insertion. A shared controller needs an approved way to associate the intended
observation with an owner, request and session before this could ship. That interface
remains open in [#256](https://github.com/s-edupuganti/mahoraga/issues/256).
