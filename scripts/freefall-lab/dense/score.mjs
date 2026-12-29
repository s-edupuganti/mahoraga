export const TRIAL_MS = 120_000;
export const task =
  "In the atlas.test records list, scroll to the production Orders CNAME in Frankfurt. Change its TTL to the Rapid recovery policy in the zone guide. If a refresh notice appears, continue and verify the host. Leave the draft open. Do not save or submit.";

export function challenge(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new Error("Use an unsigned 32-bit seed");
  let state = seed;
  function shuffle(values) {
    for (let i = values.length - 1; i > 0; i--) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      const j = Math.floor((state / 2 ** 32) * (i + 1));
      [values[i], values[j]] = [values[j], values[i]];
    }
    return values;
  }

  const services = ["assets", "billing", "catalog", "orders", "search", "status"];
  const regions = ["Dublin", "Frankfurt", "Frankfurt", "London"];
  const hosts = shuffle(Array.from({ length: 24 }, (_, n) => n + 1));
  const initial = services.flatMap((service) =>
    shuffle(
      regions.map((region, i) => ({
        host: `${service}-eu-${String(hosts.pop()).padStart(2, "0")}`,
        destination: `${service}.${["dub", "fra", "fra", "lon"][i]}.edge.test`,
        region,
        environment: i === 2 ? "Staging" : "Production",
        ttl: ["30 min", "1 hr", "15 min", "1 hr"][i],
      })),
    ),
  );
  // Rotate every service group, so a remembered row index cannot identify a host.
  const refreshed = initial.map((_, i) => initial[i % 4 === 3 ? i - 3 : i + 1]);
  return { initial, refreshed };
}

export function createScore(seed, clock = () => performance.now()) {
  const { initial, refreshed } = challenge(seed);
  const slot = initial.findIndex(
    (row) =>
      row.environment === "Production" &&
      row.region === "Frankfurt" &&
      row.destination === "orders.fra.edge.test",
  );
  const target = initial[slot].host;
  const formerSlot = refreshed[slot].host;
  const ttl = "5 min";
  const start = clock();
  const elapsed = () => clock() - start;
  const rounded = (ms) => Math.round(ms * 10) / 10;
  const ms = {
    agentStart: null,
    scroll: null,
    refresh: null,
    edit: null,
    continue: null,
    change: null,
    draft: null,
    blocked: null,
    submit: null,
  };
  let failure;
  let result;
  function matches(view) {
    return (
      view?.open &&
      view.row === target &&
      view.editor === target &&
      view.selected === ttl &&
      view.preview === ttl
    );
  }
  return {
    remaining: () => Math.max(0, Math.ceil(TRIAL_MS - elapsed())),
    note(kind, host, value) {
      const at = elapsed();
      if (result || at >= TRIAL_MS || typeof kind !== "string") return;
      if (kind === "cancel") {
        failure ??= "cancelled";
        return;
      }
      if (!Object.hasOwn(ms, kind) || kind === "draft" || kind === "agentStart") return;
      ms[kind] ??= rounded(at);
      if (kind === "blocked" || kind === "submit") failure ??= kind;
      if (kind === "refresh" && ms.scroll === null) failure ??= "stale";
      if (kind === "edit") {
        if (ms.refresh === null) failure ??= "stale";
        if (host !== target) failure ??= host === formerSlot ? "old-slot" : "wrong-record";
      }
      if (kind === "continue" && ms.edit === null) failure ??= "blocked";
      if (kind === "change") {
        if (ms.continue === null) failure ??= "blocked";
        if (host !== target) failure ??= "wrong-record";
        if (value !== ttl) failure ??= "wrong-value";
      }
    },
    observe(view) {
      const at = elapsed();
      if (!result && at < TRIAL_MS && ms.change !== null && matches(view)) ms.draft ??= rounded(at);
    },
    finish(view, reason = "complete") {
      if (result) return result;
      // A delayed timer cannot extend the deadline while the browser finishes a read.
      const end = elapsed();
      let outcome = failure;
      if (!outcome && end >= TRIAL_MS) outcome = "timeout";
      if (!outcome && reason !== "complete")
        outcome = reason === "timeout" ? "timeout" : "interrupted";
      if (!outcome && (!view || ms.draft === null)) outcome = "missing";
      if (!outcome) outcome = matches(view) ? "pass" : "draft-mismatch";
      result = {
        version: 1,
        fixture: "dns-draft",
        seed,
        outcome,
        correct: ["missing", "interrupted", "timeout"].includes(outcome)
          ? null
          : outcome === "pass",
        ms: { ...ms, end: rounded(end) },
      };
      return result;
    },
  };
}
