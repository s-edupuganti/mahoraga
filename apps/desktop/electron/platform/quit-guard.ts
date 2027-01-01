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
  /** How long it may take to end once it is done with saving. */
  readonly endingSeconds: number;
  /** The app's log, which gets a line when the app had to be ended. */
  readonly logFile: string;
  /** Gets what every thread of the app was doing when it did not come to the end of saving. */
  readonly stackFile: string;
  readonly onError: (error: Error) => void;
}

/**
 * $1 to $5: the app's process number, savingSeconds, endingSeconds, logFile, stackFile.
 * It ends only the app that started it, and only while that is still its parent: once the app is
 * gone, its number can be another one's. Chromium's helpers of that app go with it. They would go by
 * themselves, but as late as it would.
 * Writing the log comes last, and the stacks have a limit: the disk can be what the app waits for.
 */
const GUARD = `
PATH=/usr/bin:/bin:/usr/sbin:/sbin
trap '' HUP INT TERM
app=$1
[ "$app" -gt 1 ] && [ "$PPID" = "$app" ] || exit 0
read -r -t "$2" said
if [ -n "$said" ] || [ "$SECONDS" -lt "$2" ]; then
  turns=$(($3 * 5))
  while [ "$turns" -gt 0 ]; do
    kill -0 "$app" 2>/dev/null || exit 0
    sleep 0.2
    turns=$((turns - 1))
  done
elif [ -x /usr/bin/sample ] && [ "$(ps -o ppid= -p $$ | tr -d ' ')" = "$app" ]; then
  sample "$app" 1 -file "$5" >/dev/null 2>&1 &
  turns=50
  while [ "$turns" -gt 0 ] && kill -0 $! 2>/dev/null; do
    sleep 0.2
    turns=$((turns - 1))
  done
fi
targets=$(ps -axo pid=,ppid=,comm= | awk -v app="$app" -v guard=$$ '
  $2 == app && $1 == guard { isOurs = 1 }
  $2 == app && / Helper/ { helpers = helpers " " $1 }
  END { if (isOurs) print app helpers }')
[ -n "$targets" ] && kill -KILL $targets || exit 0
trap - HUP INT TERM
saved=false
[ "$said" = saved ] && saved=true
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) app.did-not-end saved=$saved" >>"$4"
`;

/**
 * Starts to count. Call what it returns once the app is done with saving, and say whether all of it
 * is known to be saved. Only the first call counts.
 */
export function startQuitGuard(options: QuitGuardOptions): (isSaved: boolean) => void {
  if (process.platform === "win32") return () => undefined;
  const { savingSeconds, endingSeconds, logFile, stackFile, onError } = options;
  const values = [process.pid, savingSeconds, endingSeconds].map(String);
  try {
    const guard = spawn("/bin/bash", ["-c", GUARD, "quit-guard", ...values, logFile, stackFile], {
      stdio: ["pipe", "ignore", "ignore"],
      // Nothing of the person's own: bash would run their BASH_ENV, and look at the app's folder,
      // which can be on the disk that does not answer.
      cwd: "/",
      env: {},
    });
    guard.on("error", onError);
    // It may have ended already, or been told before.
    guard.stdin.on("error", () => undefined);
    guard.unref();
    return (isSaved) => guard.stdin.end(isSaved ? "saved\n" : "incomplete\n");
  } catch (error) {
    // Without it the app still saves and quits, as long as nothing holds it.
    onError(error instanceof Error ? error : new Error(String(error)));
    return () => undefined;
  }
}
