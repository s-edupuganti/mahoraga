import type { PermissionLevel } from "../../contracts/mahoraga";
import { screenToolName } from "../../contracts/screen-tools";
import { decide } from "./levels";
import { MODE_KIND, SCREEN_MODES } from "./surface";

/** Sent in every thread without a screen, so it is short and asks for silence about it. */
const NOT_CONNECTED =
  "This Mac's screen is not connected, so you have no screen tools. Do not replace them with scripts or commands that click, type, control other apps' windows or capture the screen. If a task needs the screen, do the parts that do not, then say plainly what was not done, and that the person can connect the screen under Settings > General > Open setup. Otherwise do not mention the screen.";

const HOW_TO = `- Look first with freefall_observe, or screen_do with no lines. The reply names the mode Freefall is in, and the picture gives the pixel coordinates to use.
- The person picks that mode in Mahoraga's setup, and you work in it. Do not call freefall_set_mode to choose another: Freefall answers "mode unavailable on this client".
- To point something out, call freefall_act with the line \`point X Y "label"\`. It only draws, so it works in every mode.
- guide: you can only draw. Clicks are refused.
- background: freefall_act lines such as \`open "Calculator"\` and \`click X Y\` act inside windows you can see in the picture. An app you open stays behind the window in front, and nothing brings it forward in this mode.
- drive: the same lines use the real pointer and keyboard, and \`open "Name"\` brings that app to the front.
- dry-run: nothing really happens, even when a reply says ok. Never report a dry-run or simulated step as done.
- Prefer screen_do for act then check: it runs freefall_act \`lines\`, looks again, and returns the replies, the mode and a fresh picture in one result. Send a whole sequence as several lines in one call.
- If you have screen_task, it hands a job of many steps to Freefall, waits for it to end, and returns its outcome, notes and a picture. Only "completed" means done; with "needs_input", bring its question to the person. Never poll freefall_task_status and never wait with sleep in the shell.
- Use these tools, never scripts or commands such as osascript, cliclick or screencapture, to click, type, control other apps' windows or see the screen.
- Do the work yourself. Never ask the person to click, open or bring something forward for you. If the mode Freefall is in cannot do the job, or a call answers "drive requires explicit app consent", stop and say so once, naming the switch: Drive is turned on in Mahoraga, under Settings > General > Open setup > Turn on Drive. Never send the person to Freefall's own settings.`;

export function screenGuide(
  level: PermissionLevel,
  toolNames: readonly string[],
): string | undefined {
  if (!toolNames.some((name) => screenToolName(name) !== undefined)) {
    return level === "talk" ? undefined : NOT_CONNECTED;
  }
  if (level === "talk") {
    return "The screen is off: the person's Mahoraga permission level is talk.";
  }
  const modes = SCREEN_MODES.filter((mode) => decide(level, MODE_KIND[mode]) === "allow");
  const allowed = modes.length
    ? `looking at the screen, pointing in any mode, and other steps in these Freefall modes: ${modes.join(", ")}`
    : "looking at the screen, but not pointing or acting";
  return `You can use this Mac's screen through the Freefall tools (mcp__freefall__freefall_*, shortened below). The person's Mahoraga permission level is ${level}. It allows ${allowed}. For a step above it, make the call anyway: Mahoraga asks the person.
${HOW_TO}`;
}
