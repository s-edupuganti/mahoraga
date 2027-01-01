import { builtInScreenTool, isRecord } from "../../contracts/screen-driver-tools";
import type { Message } from "./captures";

const AIM = ["session", "pid", "window_id", "scope", "target", "delivery_mode"];
const PLACE = [...AIM, "element_token", "x", "y"];

/**
 * What a model is told of the driver's largest tools: the fields the screen guide uses, those that
 * decide a step's level or its words, and a few a task can need, such as a click with a key held or
 * small text read at full size. The driver still takes the others.
 */
export const OFFERED_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  [
    "get_window_state",
    [
      ...["session", "pid", "window_id", "query", "since", "screenshot_out_file"],
      ...["include_screenshot", "include_accessibility_tree", "region", "max_image_dimension"],
    ],
  ],
  ["get_desktop_state", ["session", "display_id", "screenshot_out_file"]],
  ["click", [...PLACE, "button", "count", "modifier", "action"]],
  ["hover", [...AIM, "x", "y"]],
  ["drag", [...AIM, "from_x", "from_y", "to_x", "to_y", "modifier"]],
  ["scroll", [...PLACE, "direction", "amount", "by"]],
  ["type_text", [...PLACE, "text"]],
  ["press_key", [...PLACE, "key", "modifiers"]],
]);

type Tool = NonNullable<Extract<Message, { role: "system" }>["toolsAdded"]>[number];

function shortened(tool: Tool): Tool {
  const fields = OFFERED_FIELDS.get(builtInScreenTool(tool.name) ?? "");
  const schema: unknown = tool.parameters;
  if (!fields || !isRecord(schema) || !isRecord(schema.properties)) return tool;
  const required: readonly unknown[] = Array.isArray(schema.required) ? schema.required : [];
  const properties = Object.fromEntries(
    Object.entries(schema.properties).filter(
      ([name]) => fields.includes(name) || required.includes(name),
    ),
  );
  return { ...tool, parameters: { ...tool.parameters, properties } as Tool["parameters"] };
}

/** Only what a request says changes. Pi checks and runs a call by the driver's own list. */
export function shortenScreenTools(messages: readonly Message[]): Message[] {
  return messages.map((message) =>
    message.role === "system" && message.toolsAdded
      ? { ...message, toolsAdded: message.toolsAdded.map(shortened) }
      : message,
  );
}
