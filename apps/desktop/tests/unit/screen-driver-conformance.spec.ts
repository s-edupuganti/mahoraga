import { expect, test } from "@playwright/test";
import {
  HISTORIES,
  isAbout,
  screenDriverChecks,
  testScreenDriver,
} from "../helpers/screen-driver-conformance";
import { failures, KINDS, synthetic } from "../helpers/synthetic-screen-driver";

testScreenDriver("a correct driver", () => synthetic());
testScreenDriver("a correct driver that sends its lines together", () =>
  synthetic(undefined, { together: true }),
);
testScreenDriver("a correct driver that sends in the very turn of its approval", () =>
  synthetic(undefined, { approvalLast: "same turn" }),
);

for (const [does, kind] of Object.entries(KINDS))
  test(`a correct driver passes that ${does}`, async () => {
    const create = () => synthetic(undefined, kind);
    // Nothing of this depends on the route.
    for (const after of [undefined, ...HISTORIES]) {
      const checks = screenDriverChecks.filter((check) => isAbout(check, after));
      const { said } = await failures(create, "direct", checks, after);
      expect(said, after?.name ?? "fresh").toEqual({});
    }
  });
