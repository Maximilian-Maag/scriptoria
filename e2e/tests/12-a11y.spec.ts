/**
 * NFR-23 — the accessibility gate, over whole pages in a real browser.
 *
 * The other two layers cover different ground and neither replaces this one:
 * `eslint.config.mjs` reads the markup as written, and
 * `apps/frontend/test/a11y.axe.test.tsx` reads the rendered component. What
 * neither can do is judge the page a person actually gets — one document, every
 * section on it, and **contrast computed against the real layout and the real
 * palette**, which jsdom cannot measure at all.
 *
 * The tags asked for are WCAG 2.1 A and AA, plus `best-practice`. The last is
 * not a softer class of finding: it is the structural half nothing else checks
 * — `heading-order`, `page-has-heading-one`, the landmark rules, `skip-link`,
 * `tabindex`. Every one of those is a defect #179 fixed by hand.
 *
 * Contrasts are measured by axe here, not by hand from the tokens: the token
 * arithmetic in `apps/frontend/test/a11y.contrast.test.ts` proves the palette,
 * and this proves what the browser painted.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "../src/test";
import { ACCOUNTS, REFERENCE_AREA, SCRIPTS } from "../src/env";
import { openArea, selectScript, signIn, startSelectedScript, waitForRun } from "../src/ui";

const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

type Violations = Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"];

/** Compact and greppable — the default axe dump is unreadable in a CI log. */
const format = (violations: Violations): string =>
  violations
    .map((violation) => {
      const nodes = violation.nodes
        .slice(0, 5)
        .map(
          (node) =>
            `      ${node.target.join(" ")}\n        ${(node.failureSummary ?? "").replace(/\s+/g, " ").slice(0, 160)}`,
        )
        .join("\n");
      return `  [${violation.impact}] ${violation.id} — ${violation.help} (${violation.nodes.length} node(s))\n${nodes}\n    ${violation.helpUrl}`;
    })
    .join("\n\n");

/**
 * Wait for the page to be the page before judging it.
 *
 * These routes fetch after hydration, so a scan taken on `load` would judge a
 * shell with no rows, no controls and no text to fail contrast on — the gate
 * would report clean and mean nothing. The heading is the signal that the page
 * has rendered, because #179 made every page have one.
 */
async function scan(page: import("@playwright/test").Page, where: string): Promise<void> {
  await expect(page.locator("main h1").first()).toBeVisible({ timeout: 30_000 });
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  expect(violations, `${where}\n${format(violations)}`).toEqual([]);

  /*
   * Then the one thing WCAG 2.2 asks for that axe leaves switched off.
   *
   * `target-size` is 2.5.8: a target is 24×24 CSS px, or near enough that a
   * 24px circle centred on it does not overlap another target's circle. It ships
   * disabled because the spacing exception makes it expensive to compute — it
   * measures boxes, which is exactly why nothing else here can check it. The
   * 24px row controls in `runs` and `schedules` were a class and a reviewer's
   * word until this ran; now they are a measurement.
   */
  const sizes = await new AxeBuilder({ page }).withRules(["target-size"]).analyze();
  expect(sizes.violations, `${where} — target sizes\n${format(sizes.violations)}`).toEqual([]);
}

test.describe("accessibility — the pages (NFR-23)", () => {
  test("the login page is clean, signed out", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await scan(page, "/login");
  });

  test("the landing page and its navigation are clean", async ({ page }) => {
    await signIn(page);
    await scan(page, "/");
  });

  test("an area's three pages are clean", async ({ page }) => {
    await signIn(page);
    await openArea(page, REFERENCE_AREA.name);
    await scan(page, "area — scripts");

    await page.getByRole("link", { name: "Runs" }).click();
    await expect(page).toHaveURL(/\/runs$/);
    await scan(page, "area — runs");

    await page.getByRole("link", { name: "Schedules" }).click();
    await expect(page).toHaveURL(/\/schedules$/);
    await scan(page, "area — schedules");
  });

  test("the console of a finished run is clean", async ({ page }) => {
    await signIn(page);
    await openArea(page, REFERENCE_AREA.name);
    await selectScript(page, SCRIPTS.inventory.fileName);
    const runId = await startSelectedScript(page);
    await waitForRun(page, runId);

    // The results panel is the point of waiting: it is where the repeated
    // Open/Download controls live, and they only exist once the run has
    // collected something. The heading is not enough — it renders before the
    // file list, so waiting on it would scan a panel with no controls in it.
    await expect(page.getByRole("button", { name: /^Open / }).first()).toBeVisible({
      timeout: 30_000,
    });
    await scan(page, "console of a finished run");
  });

  test("the result preview dialog is clean once it is open", async ({ page }) => {
    await signIn(page);
    await openArea(page, REFERENCE_AREA.name);
    await selectScript(page, SCRIPTS.inventory.fileName);
    const runId = await startSelectedScript(page);
    await waitForRun(page, runId);

    const panel = page.locator("aside");
    await panel
      .getByRole("button", { name: /^Open / })
      .first()
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("device,interface,status", { timeout: 30_000 });

    // Scanned with the dialog OPEN: a modal is the state a page scan never sees,
    // and it is where the focus trap and the close controls live.
    await scan(page, "result preview dialog");
  });

  test("the stop confirmation is clean, for a read-only and a modifying script", async ({
    page,
  }) => {
    await signIn(page);
    await openArea(page, REFERENCE_AREA.name);

    /*
     * Both runs are stopped in a `finally`, because a scan that fails throws and
     * this spec is the only thing that would have ended them. O-7 is one run at
     * a time per script VM: a run left going queues the retry behind it, so the
     * failure would land on the *next* wait — reported as an API timeout ninety
     * seconds later, on a test that had not failed yet.
     */
    // `exact: true` throughout: Playwright's name matching is a substring match
    // by default, so `name: "Stop"` also matches "Stop it" — and with a dialog
    // open both are on the page, which is a strictness error rather than a click.
    const started: string[] = [];
    const stopEverything = async (): Promise<void> => {
      for (const runId of started) {
        try {
          const dialog = page.getByRole("dialog");
          // The dialog may still be open from the scan that failed, in which
          // case pressing Stop again would find nothing to press: the button
          // behind a modal is covered. Open it only if it is not already there.
          if (!(await dialog.isVisible().catch(() => false))) {
            await page.getByRole("button", { name: "Stop", exact: true }).click({ timeout: 5_000 });
          }
          if (await dialog.isVisible().catch(() => false)) {
            const field = dialog.getByRole("textbox");
            if (await field.isVisible().catch(() => false)) {
              await field.fill(SCRIPTS.rollout.fileName);
            }
            await dialog
              .getByRole("button", { name: "Stop it", exact: true })
              .click({ timeout: 5_000 });
          }
          await waitForRun(page, runId).catch(() => {});
        } catch {
          // Best effort: the assertion that failed is the one worth reporting,
          // and a cleanup failure here would replace it with a worse message.
        }
      }
    };

    try {
      // Read-only first: no confirm field, so this is the shape whose focus
      // placement #181 had to fix.
      await selectScript(page, SCRIPTS.watch.fileName);
      const runId = await startSelectedScript(page);
      started.push(runId);
      await waitForRun(page, runId, { until: ["running"] });
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      const readOnlyDialog = page.getByRole("dialog");
      await expect(readOnlyDialog).toBeVisible();
      await scan(page, "stop dialog — read-only");

      // Escape closes it, which is the keyboard exit #181 added and the reason
      // the scrim's click is a convenience rather than the only way out.
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      // Then stop it for real before the next one starts.
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Stop it", exact: true }).click();
      await waitForRun(page, runId);
      started.pop();

      // And the modifying one, which carries the confirm field and the two
      // paragraphs of consequence text.
      await openArea(page, REFERENCE_AREA.name);
      await selectScript(page, SCRIPTS.rollout.fileName);
      const second = await startSelectedScript(page);
      started.push(second);
      await waitForRun(page, second, { until: ["running"] });
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await scan(page, "stop dialog — modifying");

      // Leave nothing running behind the spec — and for a modifying script that
      // means naming it first, because the button is disabled until the typed
      // name matches (FA-08.3). A click on it with nothing typed waits for ever.
      await page.getByRole("dialog").getByRole("textbox").fill(SCRIPTS.rollout.fileName);
      await page.getByRole("dialog").getByRole("button", { name: "Stop it", exact: true }).click();
      await waitForRun(page, second);
      started.pop();
    } finally {
      await stopEverything();
    }
  });
});

test.describe("accessibility — the administration screens (NFR-23)", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, ACCOUNTS.root);
  });

  test("the areas screen is clean", async ({ page }) => {
    await page.goto("/admin/areas");
    await scan(page, "/admin/areas");
  });

  test("the audit log is clean", async ({ page }) => {
    await page.goto("/admin/audit");
    // The heading renders at once and the rows only after the entries query,
    // so "loaded" is the subtitle stopping being a loading placeholder. An
    // audit screen with no table on it would pass a scan and prove nothing.
    await expect(page.getByText("Loading…")).toHaveCount(0, { timeout: 30_000 });
    await expect(
      page.getByRole("list", { name: "Audit entries" }).getByRole("listitem").first(),
    ).toBeVisible();
    await scan(page, "/admin/audit");
  });
});
