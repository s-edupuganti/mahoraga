# Freefall lab

Checks a real, running Freefall in a few seconds, without an agent: how fast it looks, whether a
click lands where it was aimed, whether the picture after a click is new, whether several steps in
one call arrive in order, and whether pointing only points.

```sh
node scripts/freefall-lab/run.mjs
```

- `--settle-ms`: how long to wait between a click and the look after it (default 350, as in the app).
- `--pace-ms`: how long to wait between typing and a key press in one call (default 100, as in the
  app; 0 for none).
- `--batch-repeats`: how many times to repeat the typing check, up to 100 (default 1). The table and
  the file say how many arrived.
- `--out card.json`: also write the numbers to a file.

It needs a Mac, an installed checkout (`pnpm install`) and an open Freefall. It ends with an error
when a check fails or no Freefall answers. It is run by hand only; CI runs `protocol.test.mjs`,
which uses a stand-in for Freefall.

## What it does to your Mac

It opens a page of its own in your default browser, on the display Freefall sees. Leave that window
in front, with nothing over it.

- **Drive**: it takes your mouse and keyboard. It clicks the page's button four times and its text
  field twice, then types there, once more for each repeat. **Keep your hands off until the table is there**: about ten seconds,
  or up to half a minute when a model judges each step (see below).
- **Background**: the same steps, and your mouse stays where it is. Keep the page in view, and do not
  use that browser meanwhile.
- **Guide and Dry-run**: it only looks and points. Steps that act are skipped, and the lab checks
  that the page was not touched.

The lab never changes Freefall's mode or settings, and never starts or stops Freefall. It finds the
page in Freefall's own picture before each step, and stops at the first step that does not arrive.
Nothing is typed before a click alone has put the cursor in the page's field. If you switch windows
right then, the keys can still go to the window you chose. Ctrl+C ends the lab; a step Freefall has
already been given may still finish.

The lab asks no AI model. Freefall itself may: in Drive and Background it has the model chosen in its
settings judge each click and typed line, with a picture of the screen. That adds time and a
little cost, and Freefall may ask you to confirm a step.

No picture or token is printed or saved.
