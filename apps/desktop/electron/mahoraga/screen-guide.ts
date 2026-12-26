import type { PermissionLevel } from "../../contracts/mahoraga";
import { screenToolName } from "../../contracts/screen-tools";
import { decide } from "./levels";
import { MODE_KIND, SCREEN_MODES } from "./surface";

const HOW_TO = `- Look first with freefall_observe. Its reply names the current mode, and its picture gives the pixel coordinates to use.
- To point at a place without acting: set guide mode, then call freefall_act with the line \`point X Y "label"\`.
- To open an app or click: set background or drive mode, then call freefall_act with lines such as \`open "Calculator"\` and \`click X Y\`. Look again to check the result.
- Do not use freefall_point to point at a place. It hands a step to a separate pointing model, which is usually not set up, and it can click.
- If freefall_set_mode answers "mode unavailable on this client", Freefall is using its Demo model and can only practise. Tell the person that, and ask them to choose a real model from Freefall's menu-bar icon. Do not ask for a consent in Mahoraga that they have already given.
- If it answers "drive requires explicit app consent", the person has to turn Drive on inside Freefall.
- In dry-run nothing really happens, even when a reply says ok. Never report a dry-run or simulated step as done.`;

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
    ? `looking at the screen and these Freefall modes: ${modes.join(", ")}. Within the level, switch mode yourself with freefall_set_mode, without asking them`
    : "looking at the screen, but no mode that points or acts";
  return `You can use this Mac's screen through the Freefall tools (mcp__freefall__freefall_*, shortened below). The person's Mahoraga permission level is ${level}. It allows ${allowed}. For a step above it, make the call anyway: Mahoraga asks the person.
${HOW_TO}`;
}
