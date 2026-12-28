import { expect, test } from "@playwright/test";
import {
  dropScreenPictures,
  keepNewestPicture,
  type Message,
} from "../../electron/mahoraga/captures";

const OBSERVE = "mcp__freefall__freefall_observe";
const SAVED = "/sessions/work.captures/a.jpg";

const call = (id: string, name: string, input: object) =>
  ({
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: input }],
  }) as unknown as Message;

const result = (id: string, toolName: string, nestedCalls?: object) =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName,
    content: [
      { type: "text", text: id },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ],
    isError: false,
    timestamp: 0,
    ...(nestedCalls ? { nestedCalls } : {}),
  }) as unknown as Message;

const nested = (name: string, input: object, complete = true) => ({
  calls: [{ id: "1", name, arguments: input, status: "ok" }],
  complete,
});

const withPicture = (messages: readonly Message[]) =>
  messages.flatMap((message) =>
    message.role === "toolResult" && message.content.some(({ type }) => type === "image")
      ? [message.toolCallId]
      : [],
  );

test("no way a picture of the screen came into the chat lets it reach the chat's model", () => {
  const messages = [
    result("look", OBSERVE),
    result("fast", "screen_do"),
    result("script", "codemode", nested(OBSERVE, {})),
    result("script that read one", "codemode", nested("read", { path: SAVED })),
    result("script with a gap in its record", "codemode", nested("bash", {}, false)),
    call("read back", "read", { path: SAVED }),
    result("read back", "read"),
    call("photo", "read", { path: "/work/photo.png" }),
    result("photo", "read"),
    result("chart", "codemode", nested("read", { path: "/work/chart.png" })),
  ];
  expect(withPicture(dropScreenPictures(messages))).toEqual(["photo", "chart"]);
});

test("the screen's own model gets the newest pictures, older ones leave in batches", () => {
  const messages = ["1", "2", "3", "4", "5"].map((id) => result(id, "screen_do"));
  expect(withPicture(keepNewestPicture(messages.slice(0, 4)))).toEqual(["1", "2", "3", "4"]);
  expect(withPicture(keepNewestPicture(messages))).toEqual(["4", "5"]);
});
