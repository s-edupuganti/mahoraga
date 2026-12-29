# Local video and selective snapshots · #186

Use Node 22, the installed workspace dependencies and Google Chrome. Run from the repo root.

```sh
node --test scripts/live-proposals/recorder.test.mjs
node scripts/live-proposals/run.mjs
node scripts/live-proposals/run.mjs --video-first
```

Use both orders to check for warm-up effects. The runner opens fresh offline pages in headless Chrome. It uses only a synthetic canvas.
It has no provider, Freefall connection, device input, screen capture or action executor.
It prints JSON without saving frames. The Node watchdog limits the run to 15 seconds.
Each recorder stops accepting proposals after five seconds or on Stop, whichever comes first.

Both trials show red and blue targets against the same moving background. The simulated
classifier reads pixels and the latest typed instruction. It proposes a side to a local
scorer. The scorer tests three steps, each held for 600 ms.

1. Choose red.
2. Move both targets. Keep choosing red.
3. Change the instruction to “Choose blue” without changing the layout.

| Transport      | What the classifier sees                                                              | What encodedBytes counts                           |
| -------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------- |
| selective-jpeg | A decoded JPEG on each announced layout change. The correction reuses the last image. | Two JPEG files in memory                           |
| canvas-video   | Presented frames of an actual canvas video track, requested at 10 fps.                | A WebM/VP8 recording encoded in parallel in memory |

`deliveredFps` counts observed frames over the sample window. `firstCorrectMs` gives
elapsed time from each step in Node to its first accepted proposal, in order. A null means
no correct answer arrived for that step. Old scene or instruction IDs are stale. Repeated
correct replies within a step are duplicates. The runner exits nonzero on failure.

These are local measurements with a simulated proposer. The fixture supplies change
notifications for free. Video waits for the next frame even for a correction, then classifies
before the separate encoder finishes. Neither byte count
includes network overhead, and neither time includes remote inference. Local API cost is
zero. The run cannot establish which route will be faster or cheaper with a provider.

Live capability remains unverified. A separately approved provider run must identify
both targets and follow the correction through the same recorder before claiming success.
Report provider availability, sampling, latency, bytes and charges separately.
