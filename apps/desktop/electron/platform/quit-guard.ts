/**
 * Sees to it that the app ends once it was told to quit, also when its own code no longer runs.
 *
 * After its last JavaScript, Chromium still waits for work it began on threads of the lowest
 * priority. macOS gives those no processor while all cores are busy, so that can take minutes, and
 * nothing in the app can look at a clock any more. So a small shell beside it does.
 */
import { spawn } from "node:child_process";

export interface QuitGuardOptions {
  /** How long the app may take to save. The app keeps its own, shorter limits for each part. */
  readonly savingSeconds: number;
  /** How long it may take to end once everything is saved. */
  readonly endingSeconds: number;
  /** The app's log, which gets a line when the app had to be ended. */
  readonly logFile: string;
  /** Gets what every thread of the app was doing when it did not come to the end of saving. */
  readonly stackFile: string;
  readonly onError: (error: Error) => void;
}

/**
 * $1 to $4: savingSeconds, endingSeconds, logFile, stackFile.
 * It ends only the process it was started by: once that is gone, its own parent is another one.
 * Chromium's helpers of that app go with it. They would go by themselves, but as late as it would.
 */
const GUARD = `
PATH=/usr/bin:/bin:/usr/sbin:/sbin
trap '' HUP INT TERM
runs() { [ "$(ps -o ppid= -p $$ | tr -d ' ')" = "$PPID" ]; }
read -r -t "$1" said
saved=false
if [ -n "$said" ] || [ "$SECONDS" -lt "$1" ]; then
  saved=true
  turns=$(($2 * 5))
  while [ "$turns" -gt 0 ]; do
    kill -0 "$PPID" 2>/dev/null || exit 0
    sleep 0.2
    turns=$((turns - 1))
  done
fi
runs || exit 0
if [ "$saved" = false ] && [ -x /usr/bin/sample ]; then
  sample "$PPID" 1 -file "$4" >/dev/null 2>&1 &
  turns=50
  while [ "$turns" -gt 0 ] && kill -0 $! 2>/dev/null; do
    sleep 0.2
    turns=$((turns - 1))
  done
fi
runs || exit 0
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) app.did-not-end saved=$saved" >>"$3"
helpers=$(ps -axo pid=,ppid=,comm= | awk -v app="$PPID" '$2 == app && / Helper/ { print $1 }')
kill -KILL "$PPID" $helpers
`;

/** Starts to count. Call what it returns once everything is saved. */
export function startQuitGuard(options: QuitGuardOptions): () => void {
  if (process.platform === "win32") return () => undefined;
  const { savingSeconds, endingSeconds, logFile, stackFile, onError } = options;
  const limits = [savingSeconds, endingSeconds].map(String);
  try {
    const guard = spawn("/bin/bash", ["-c", GUARD, "quit-guard", ...limits, logFile, stackFile], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    guard.on("error", onError);
    // It may have ended already.
    guard.stdin.on("error", () => undefined);
    guard.unref();
    return () => guard.stdin.end("saved\n");
  } catch (error) {
    // Without it the app still saves and quits, as long as nothing holds it.
    onError(error instanceof Error ? error : new Error(String(error)));
    return () => undefined;
  }
}
