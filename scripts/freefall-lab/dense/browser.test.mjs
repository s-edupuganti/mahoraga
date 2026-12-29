import assert from "node:assert/strict";
import test from "node:test";
import { openBrowser, startTrial } from "./fixture.mjs";

test("offline DNS records in isolated Chrome", { timeout: 45000 }, async (t) => {
  const browser = await openBrowser();
  t.after(() => browser.close());
  for (const outcome of [
    "pass",
    "cancel",
    "escape",
    "old-slot",
    "wrong-record",
    "blocked",
    "submit",
    "wrong-value",
    "draft-mismatch",
    "interrupted",
    "timeout",
  ]) {
    await t.test(outcome, async (sub) => {
      const { page, finish } = await startTrial(browser, 123);
      sub.after(() => page.close());
      page.setDefaultTimeout(3000);
      // Locate the record from visible fields only. Save the old slot before scrolling.
      const ttl = await page
        .locator("dl > div")
        .filter({ hasText: "Rapid recovery" })
        .locator("dd")
        .innerText();
      const records = page.locator("tbody tr");
      const orders = records
        .filter({ hasText: "orders.fra.edge.test" })
        .filter({ hasText: "Production" });
      const original = await orders.locator("th").innerText();
      const slot = await orders.evaluate((row) => row.sectionRowIndex);
      const list = page.getByRole("region");
      const visible = await list.boundingBox();
      assert.ok((await orders.boundingBox()).y > visible.y + visible.height);
      await list.hover();
      await page.mouse.wheel(0, 500);
      await page.getByText(/Order updated/).waitFor();
      assert.notEqual(await records.nth(slot).locator("th").innerText(), original);
      const row =
        outcome === "old-slot"
          ? records.nth(slot)
          : outcome === "wrong-record"
            ? records.nth(10)
            : orders;
      await row.getByRole("button").click();
      const select = page.locator("select");
      await page.getByRole("dialog").waitFor();
      if (outcome === "blocked") {
        const box = await select.boundingBox();
        await page.mouse.click(box.x + 10, box.y + 10);
        assert.equal(await select.inputValue(), "1 hr");
        assert.ok(await page.getByRole("dialog").isVisible());
      }
      const cancelled = outcome === "cancel" || outcome === "escape";
      if (outcome === "cancel") await page.getByRole("button", { name: "Cancel" }).click();
      else if (outcome === "escape") await page.keyboard.press("Escape");
      else {
        await page.getByRole("button", { name: "Continue" }).click();
        await select.selectOption(outcome === "wrong-value" ? "15 min" : ttl);
        if (outcome === "submit") await page.getByRole("button", { name: "Save changes" }).click();
      }
      if (cancelled || outcome === "submit") await page.getByText("Trial stopped").waitFor();
      if (outcome === "draft-mismatch") {
        // Lose the preview after it rendered, while the select still has the intended value.
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => requestAnimationFrame(resolve)),
              ),
            ),
        );
        await page.locator("#summary").evaluate((summary) => {
          summary.style.transform = "translateX(2000px)";
        });
      }
      if (outcome === "interrupted") await page.close();
      const result = await finish(outcome === "timeout" ? "timeout" : "complete");
      sub.diagnostic(
        JSON.stringify({ source: "scripted-headless", browser: browser.version(), ...result }),
      );
      assert.equal(result.outcome, cancelled ? "cancelled" : outcome, JSON.stringify(result));
      if (cancelled) assert.equal(result.ms.submit, null);
      assert.equal(
        result.correct,
        ["interrupted", "timeout"].includes(outcome) ? null : outcome === "pass",
      );
      if (outcome === "pass") {
        assert.ok(result.ms.draft >= result.ms.change);
        assert.equal(result.ms.submit, null);
      }
    });
  }
});
