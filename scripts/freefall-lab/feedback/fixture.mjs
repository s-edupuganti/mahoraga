import { compare } from "./score.mjs";

// A separate, deterministic producer. Everything here, including the clock,
// build identities, controller replies and fixture observations, is invented.
export function fixture(run = "A", offset = 0, suite = "first") {
  const identity = {
    run,
    suite,
    app: "app-" + run,
    controller: "controller-" + run,
    clock: "monotonic-ms-" + run,
  };
  const rows = [];
  for (const route of ["direct", "delegated"]) {
    for (const action of ["click", "insert"]) {
      for (let i = 1; i <= 20; i++) {
        const trial = rows.length + 1;
        const target = (action === "click" ? "button-" : "field-") + trial;
        const result = action === "click" ? "selected" : "exact-insertion";
        const id = { ...identity, trial, route, action, target, instance: run + "-" + trial };
        const at = (kind, ms) => ({ ...id, kind, ms: trial * 1000 + ms });
        const frame = (n, ms, state) => ({
          ...at("frame", ms),
          capturedMs: trial * 1000 + ms - 1,
          seq: trial * 10 + n,
          state,
        });
        const model = 40 + i + (route === "direct" ? 0 : 10);
        const visible = 150 + i + offset + (action === "click" ? 20 : 40);
        rows.push({
          trial,
          outcome: "ok",
          start: at("model-start", 0),
          end: at("model-end", model),
          before: frame(1, 140, "empty"),
          dispatch: at("dispatch", 150),
          frames: [frame(2, 152, "empty"), frame(3, visible, result)],
          ack: at("acknowledged", visible + 5),
          verify: {
            ...at("fixture", visible + 10),
            effectMs: trial * 1000 + 151,
            effects: 1,
            otherEffects: 0,
            state: result,
          },
        });
      }
    }
  }
  return { synthetic: true, superseded: false, ...identity, rows };
}

if (import.meta.main) {
  console.log(JSON.stringify(compare(fixture(), fixture("B", 4)), null, 2));
}
