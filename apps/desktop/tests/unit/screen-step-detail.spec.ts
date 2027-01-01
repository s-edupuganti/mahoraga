import { expect, test } from "@playwright/test";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { freefallToolName } from "../../contracts/screen-tools";
import { timelineFromDriverTranscript } from "../../electron/conversation/app-store-timeline";
import { INTERRUPTED } from "./screen-driver-results";

const advice = "Read the window again before you repeat it.";

test("a reopened driver row leaves the model advice in the full result", () => {
  const output = {
    content: [
      { type: "image", mimeType: "image/png", data: "" },
      { type: "text", text: INTERRUPTED },
      { type: "text", text: advice },
    ],
  };
  const saved = (toolName: string) =>
    timelineFromDriverTranscript(
      [
        {
          id: "step",
          callId: "step",
          kind: "tool",
          toolName,
          status: "error",
          output,
          createdAt: "2027-01-01T12:00:00Z",
        },
      ],
      new Map(),
    )[0];
  expect(saved(builtInScreenToolName("click"))).toMatchObject({ detail: INTERRUPTED, output });
  for (const name of ["read", freefallToolName("act")]) {
    expect(saved(name)).toMatchObject({ detail: `${INTERRUPTED} ${advice}`, output });
  }
  expect(output.content.at(-1)?.text).toBe(advice);
});
