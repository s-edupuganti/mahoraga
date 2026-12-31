/**
 * The box after a message came back that was not sent: before what was written since, and once,
 * however often it is put back.
 */
export function withReturnedText(text: string, since: string): string {
  if (!text || !since) return text || since;
  return since === text || since.startsWith(`${text}\n\n`) ? since : `${text}\n\n${since}`;
}
