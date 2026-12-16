import axe from "axe-core";
import { expect } from "vitest";

/**
 * axe, on a component, in jsdom (NFR-23).
 *
 * The static lint rules in `eslint.config.mjs` read the markup; this reads what
 * React actually rendered, which is where a wrong role, a missing name or an
 * aria reference to an id that does not exist shows up. It is the middle of the
 * three layers: lint (markup), this (rendered component), and
 * `e2e/tests/12-a11y.spec.ts` (a whole page in a real browser, including
 * contrast, which jsdom cannot compute).
 *
 * Two kinds of rule are switched off, and only these:
 *
 *  - `region` / `landmark-one-main` / `page-has-heading-one` are properties of a
 *    PAGE. A component rendered on its own is outside any landmark by
 *    construction, so leaving them on reports the same non-finding for every
 *    component and trains the reader to ignore the output.
 *  - `color-contrast` needs real layout and a canvas. jsdom reports it as
 *    "incomplete", which as a gate is worse than nothing — contrast is enforced
 *    from the tokens in `a11y.contrast.test.ts` and in the browser by the e2e
 *    gate.
 */
const NOT_APPLICABLE = {
  region: { enabled: false },
  "landmark-one-main": { enabled: false },
  "page-has-heading-one": { enabled: false },
  "color-contrast": { enabled: false },
};

/** Compact and greppable — the default axe dump is unreadable in a console. */
const format = (violations: axe.Result[]): string =>
  violations
    .map((violation) => {
      const nodes = violation.nodes
        .slice(0, 5)
        .map((node) => `    ${node.target.join(" ")}\n      ${(node.failureSummary ?? "").replace(/\s+/g, " ").slice(0, 160)}`)
        .join("\n");
      return `  [${violation.impact}] ${violation.id} — ${violation.help} (${violation.nodes.length} node(s))\n${nodes}`;
    })
    .join("\n\n");

/** Every violation axe finds inside `container`. */
export async function violations(container: Element): Promise<axe.Result[]> {
  const results = await axe.run(container, { rules: NOT_APPLICABLE });
  return results.violations;
}

/**
 * Fail unless `container` is clean, naming `where` so a failure says which
 * component rather than only which rule.
 */
export async function expectAccessible(container: Element, where: string): Promise<void> {
  const found = await violations(container);
  expect(found, `${where}\n${format(found)}`).toEqual([]);
}
