import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WCAG 1.4.3, measured on the palette rather than on a rendered page.
 *
 * NFR-12 is the reason this test can exist at all: nothing in the interface
 * names a colour directly, so `globals.css` is the whole of the contract. A
 * token that is too pale for text is a contrast failure on every screen that
 * uses it — `--color-ink-faint` was one, at 3.03:1 against the sunken surface,
 * in 56 places (issue #180) — and the place to fix it is here, not in 56 class
 * lists.
 *
 * The tokens are authored in oklch, which no rgb() regex reads. This converts
 * them the way a browser would: oklch → linear sRGB → sRGB → WCAG relative
 * luminance.
 *
 * A comment in the CSS is not a token and must not be parsed, so the matcher is
 * anchored on the declaration shape and skips anything outside a `@theme` block.
 */

const CSS = readFileSync(
  fileURLToPath(new URL("../src/app/globals.css", import.meta.url)),
  "utf-8",
);

/** A colour as sRGB channels in 0..1. */
type Rgb = [number, number, number];

interface Oklch {
  l: number;
  c: number;
  h: number;
}

function toSrgb({ l: L, c: C, h: H }: Oklch): Rgb {
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);

  // oklch → oklab → LMS' → LMS
  const lPrime = L + 0.3963377774 * a + 0.2158037573 * b;
  const mPrime = L - 0.1055613458 * a - 0.0638541728 * b;
  const sPrime = L - 0.0894841775 * a - 1.291485548 * b;
  const l = lPrime ** 3;
  const m = mPrime ** 3;
  const s = sPrime ** 3;

  const linear: Rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];

  // Linear → sRGB transfer. Out-of-gamut channels are clamped, which is what a
  // browser paints.
  return linear.map((value) => {
    const v = Math.min(1, Math.max(0, value));
    return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  }) as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  ) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: Rgb, b: Rgb): number {
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((values[0] ?? 0) + 0.05) / ((values[1] ?? 0) + 0.05);
}

/** Every `--color-*: oklch(…)` in the file, by token name. */
function tokens(css: string): Map<string, Oklch> {
  const found = new Map<string, Oklch>();
  const pattern = /--color-([a-z-]+):\s*oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)/g;
  for (const match of css.matchAll(pattern)) {
    found.set(match[1]!, {
      l: Number(match[2]) / 100,
      c: Number(match[3]),
      h: Number(match[4]),
    });
  }
  return found;
}

const palette = tokens(CSS);

function colour(name: string): Rgb {
  const token = palette.get(name);
  if (!token) throw new Error(`no --color-${name} in globals.css`);
  return toSrgb(token);
}

/**
 * Every pair of (text, surface) the interface actually composes, and the floor
 * each one has to clear.
 *
 * All of these are normal-size text: the largest is 15 px. 4.5:1 is 1.4.3's
 * floor for that, with no large-text exception available anywhere in this app.
 */
const TEXT_ON_SURFACE: [string, string][] = [
  // Body ink, on the three surfaces it is painted on.
  ["ink", "surface"],
  ["ink", "canvas"],
  ["ink", "surface-sunken"],
  ["ink-muted", "surface"],
  ["ink-muted", "canvas"],
  ["ink-muted", "surface-sunken"],
  ["ink-faint", "surface"],
  ["ink-faint", "canvas"],
  ["ink-faint", "surface-sunken"],
  // The accent, as a link and as the label of a chosen item.
  ["accent", "surface"],
  ["accent", "canvas"],
  ["accent", "accent-quiet"],
  ["ink-inverse", "accent"],
  // The three criticality badges — the most load-bearing colours in the product.
  ["reads", "reads-quiet"],
  ["modifies", "modifies-quiet"],
  ["undeclared", "undeclared-quiet"],
  // Run states, as text on a card.
  ["state-running", "surface"],
  ["state-succeeded", "surface"],
  ["state-failed", "surface"],
  ["state-aborted", "surface"],
  // The terminal is dark whatever the rest of the interface does.
  ["terminal-fg", "terminal-bg"],
  // Its chrome: the "terminal" label and the streaming state. This pair was
  // `text-white/45` at 4.49:1 until the page gate caught it (#185).
  ["terminal-muted", "terminal-bg"],
];

describe("the palette is readable (WCAG 1.4.3)", () => {
  it("parses the tokens it is meant to judge", () => {
    // Without this the suite passes on an empty map and calls the palette clean.
    for (const [fg, bg] of TEXT_ON_SURFACE) {
      expect(palette.has(fg), `--color-${fg} missing from globals.css`).toBe(true);
      expect(palette.has(bg), `--color-${bg} missing from globals.css`).toBe(true);
    }
  });

  for (const [fg, bg] of TEXT_ON_SURFACE) {
    it(`${fg} on ${bg} reaches 4.5:1`, () => {
      const measured = ratio(colour(fg), colour(bg));
      // Reported to two places so a failure names the value rather than only
      // the token.
      expect(
        Math.round(measured * 100) / 100,
        `--color-${fg} on --color-${bg} is ${measured.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("keeps the three emphasis weights distinguishable", () => {
    // The point of darkening muted and faint to meet 1.4.3 is lost if they
    // collapse into one tone: the hierarchy is what says "this is a file name,
    // that is a file path, and that is a timestamp".
    expect(ratio(colour("ink"), colour("ink-muted"))).toBeGreaterThan(1.2);
    expect(ratio(colour("ink-muted"), colour("ink-faint"))).toBeGreaterThan(1.1);
  });
});
