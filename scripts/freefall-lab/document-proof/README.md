# Document target replay

The scripted Pi tests in `apps/desktop/tests/helpers/editor-proof.ts` run the normal
screen tools and permission hooks with an isolated controller double. Both the chat
model and a delegated screen model request a new document, type `Hello World!` and
request Save in separate calls. The matrix runs at Drive. The expired-approval case
starts at Look to force a real Pi question, then changes the task revision before
the answer takes effect. A recording editor keeps independent ledgers for
posted commands, document contents and persisted contents. A Save sheet leaves the
file unverified. No test launches TextEdit, uses an account or posts desktop input.

From a Mahoraga checkout with its dependencies installed, run the regression with

```sh
pnpm build:shared
PI_APP_REAL_AUTH=0 pnpm exec playwright test -c apps/desktop/playwright.config.ts \
  apps/desktop/tests/unit/screen-work.spec.ts -g 'editor proof'
```

The test fixture supplies the document identity associated with the creation command.
It checks observations against that identity and rechecks the target and contents
just before posting. An attempt consumes the current step even if its reply is lost.
The negative cases deliberately request actions after the evidence is no longer
usable. A held request may reach the controller double but must post nothing.

## Reproducing the inputs

`evidence.json` records the controller verdicts from #234, the Swift summary from #236
and the stable post-input classifications from #235. The two unsafe Python outcomes
are expected baseline failures. The Swift trial observes a Save shortcut. Only this
new synthetic editor models persistence. The tests replay the post-input classifications
and check the baseline summaries. The trials do not share a live session, clock or
document token.

To check the snapshot on macOS, use trusted clean Freefall trees at `88520b21`
and `07f94626`, a Python 3.12 environment with the [comparison dependencies](../textedit/README.md),
the Swift command-line tools and the post-input directory from the Mahoraga trial
at `6e10f305`. The third path can be in a separate worktree. CI uses only the snapshot.

```sh
python -I -B scripts/freefall-lab/document-proof/verify.py \
  /path/to/freefall-0.3.1 /path/to/freefall-fork \
  /path/to/mahoraga/scripts/freefall-lab/post-input
```

## Production boundary

The binding exists only in the test fixture. Production still needs #132, an agreed
controller interface with trustworthy target identities and readback, a supported
controller, and release of held inputs on Stop. Attended proof remains in #15.
