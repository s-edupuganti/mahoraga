import type { PermissionLevel } from "../../contracts/mahoraga";
import { screenToolName } from "../../contracts/screen-tools";
import { decide } from "./levels";
import { MODE_KIND, SCREEN_MODES } from "./surface";

const HOW_TO = `- Look first with freefall_observe, or screen_do with no lines. The reply names the mode Freefall is in, and the picture gives the pixel coordinates to use.
- The person picks that mode in Freefall's own menu, and you work in it. Do not call freefall_set_mode to choose another: Freefall answers "mode unavailable on this client".
- guide: you can only draw. Call freefall_act with the line \`point X Y "label"\`. Clicks are refused.
- background: freefall_act lines such as \`open "Calculator"\` and \`click X Y\` act inside windows you can see in the picture. An app you open stays behind the window in front, and nothing brings it forward in this mode.
- drive: the same lines use the real pointer and keyboard, and \`open "Name"\` brings that app to the front.
- dry-run: nothing really happens, even when a reply says ok. Never report a dry-run or simulated step as done.
- Prefer screen_do for act then check: it runs freefall_act \`lines\`, looks again, and returns the replies, the mode and a fresh picture in one result. Send a whole sequence as several lines in one call.
- screen_task hands a job of many steps to Freefall, waits for it to end, and returns its outcome, notes and a picture. Only "completed" means done; with "needs_input", bring its question to the person. Never poll freefall_task_status and never wait with sleep in the shell.
- Do the work yourself. Never ask the person to click, open or bring something forward for you. If the mode Freefall is in cannot do the job, or a call answers "drive requires explicit app consent", stop and say so once, naming the switch: Drive is picked from Freefall's menu-bar icon, after Allow Drive mode is turned on in Freefall's Settings.
- Do not use freefall_point to point at a place. It hands a step to a separate pointing model, which is usually not set up, and it can click.`;

export function screenGuide(
  level: PermissionLevel,
  toolNames: readonly string[],
): string | undefined {
  if (!toolNames.some((name) => screenToolName(name) !== undefined)) return undefined;
  if (level === "talk") {
    return "The screen is off: the person's Mahoraga permission level is talk.";
  }
  const modes = SCREEN_MODES.filter((mode) => decide(level, MODE_KIND[mode]) === "allow");
  const allowed = modes.length
    ? `looking at the screen and these Freefall modes: ${modes.join(", ")}`
    : "looking at the screen, but no mode that points or acts";
  return `You can use this Mac's screen through the Freefall tools (mcp__freefall__freefall_*, shortened below). The person's Mahoraga permission level is ${level}. It allows ${allowed}. For a step above it, make the call anyway: Mahoraga asks the person.
${HOW_TO}`;
}
