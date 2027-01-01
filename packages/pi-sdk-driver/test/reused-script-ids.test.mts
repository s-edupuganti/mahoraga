import assert from "node:assert/strict";
import test from "node:test";
import { transcriptFromMessages } from "../dist/session-supervisor-utils.js";

const call = (input: string, id = "s") => ({
  type: "toolCall",
  id,
  name: "codemode",
  arguments: input,
});
const assistant = (...content: unknown[]) => ({ role: "assistant", content });

function result(color: string, id = "s", extra = false) {
  const first = { id: id + "/1", name: "read", arguments: color, status: "ok" };
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "codemode",
    content: [{ type: "text", text: color }],
    structuredContent: { transient: true },
    nestedCalls: {
      calls: extra
        ? [
            first,
            {
              id: id + "/2",
              name: "read",
              argumentsBytes: 9000,
              status: "error",
              error: "Unavailable",
            },
          ]
        : [first],
      complete: !extra,
    },
    details: { nestedOutputs: { "1": { details: { color } } } },
  };
}

function tools(...messages: unknown[]) {
  return transcriptFromMessages(messages).flatMap((item) => (item.kind === "tool" ? [item] : []));
}

for (const [first, second] of [
  ["blue", "red"],
  ["red", "blue"],
] as const) {
  await test(`repeated script IDs keep the children of ${first}, then ${second}`, () => {
    const rows = tools(
      assistant(call(first)),
      result(first, "s", true),
      assistant(call("other", "b")),
      result("other", "b"),
      assistant(call(second)),
      result(second),
    );
    assert.deepEqual(
      rows.map((row) => [row.callId, row.input, row.status]),
      [
        ["s", first, "success"],
        ["s/1", first, "success"],
        ["s/2", undefined, "error"],
        ["b", "other", "success"],
        ["b/1", "other", "success"],
        ["s#2", second, "success"],
        ["s#2/1", second, "success"],
      ],
    );
    assert.deepEqual(
      rows.filter((row) => row.parentCallId).map((row) => row.output),
      [
        { details: { color: first } },
        { content: [{ type: "text", text: "Unavailable" }] },
        { details: { color: "other" } },
        { details: { color: second } },
      ],
    );
    assert.deepEqual(rows[0]?.output, {
      content: result(first).content,
      details: result(first).details,
    });
  });
}

await test("missing or empty results never adopt another script's steps", () => {
  const rows = tools(
    assistant(call("interrupted")),
    assistant(call("blue")),
    result("blue"),
    assistant(call("empty")),
    { role: "toolResult", toolCallId: "s", toolName: "codemode", isError: true, content: [] },
    assistant(call("red")),
    result("red"),
    assistant(call("unfinished")),
  );
  assert.deepEqual(
    rows.map((row) => [row.input, row.status]),
    [
      ["interrupted", "error"],
      ["blue", "success"],
      ["blue", "success"],
      ["empty", "error"],
      ["red", "success"],
      ["red", "success"],
      ["unfinished", "error"],
    ],
  );
});

await test("interleaved distinct script results stay with the right occurrence", () => {
  const rows = tools(assistant(call("blue"), call("red", "r")), result("red", "r"), result("blue"));
  assert.deepEqual(
    rows.map((row) => [row.callId, row.input]),
    [
      ["s", "blue"],
      ["s/1", "blue"],
      ["r", "red"],
      ["r/1", "red"],
    ],
  );
});

await test("a later unmatched result cannot replace an answered script's evidence", () => {
  const rows = tools(result("earlier"), assistant(call("blue")), result("blue"), result("later"));
  assert.deepEqual(
    rows.map((row) => [row.callId, row.input]),
    [
      ["s", undefined],
      ["s/1", "earlier"],
      ["s#2", "blue"],
      ["s#2/1", "blue"],
      ["s#3", undefined],
      ["s#3/1", "later"],
    ],
  );
});

await test("simultaneous duplicate call IDs give no unique input for either result", () => {
  const rows = tools(assistant(call("left"), call("right")), result("red"), result("blue"));
  assert.deepEqual(
    rows.map((row) => [row.callId, row.input, row.status]),
    [
      ["s", "left", "error"],
      ["s#2", "right", "error"],
      ["s#3", undefined, "success"],
      ["s#3/1", "red", "success"],
      ["s#4", undefined, "success"],
      ["s#4/1", "blue", "success"],
    ],
  );
});

await test("another parent's child cannot claim an output with the same relative ID", () => {
  const foreign = result("other", "b");
  const rows = tools(assistant(call("blue")), {
    ...result("blue"),
    nestedCalls: foreign.nestedCalls,
  });
  assert.deepEqual(
    rows.map((row) => row.callId),
    ["s"],
  );
});
