// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Run, SessionUser } from "@scriptoria/contracts";
import { AppShell } from "../src/components/AppShell";
import { AreaTabs } from "../src/components/AreaTabs";
import { StatusLine } from "../src/components/StatusLine";

/**
 * The page structure issue #179 is about: a heading per page, a navigation that
 * can be named, a location a screen reader can hear, and a way past the sidebar.
 *
 * Every assertion here is one that fails on the code the issue was filed
 * against, and each names the criterion it is standing in for — these are the
 * four things axe's `best-practice` set and WCAG 1.4.1 / 2.4.1 / 2.4.8 ask for,
 * checked at the component level rather than in a browser, so a regression is
 * caught in a second instead of in a CI shard.
 *
 * Real React and real react-query on jsdom; the wire is faked at `fetch`, the
 * same way `appShell.test.tsx` does it.
 */

const AREA_ID = "b1e1f3a7-7a2d-4b74-8b6d-3b3e8b8f5f3f";
const pathname = vi.hoisted(() => ({ current: "/" }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => pathname.current,
}));

const USER: SessionUser = {
  username: "jdoe",
  displayName: "Jane Doe",
  role: "root",
  groups: ["scriptoria-operators"],
  areaIds: [AREA_ID],
  expiresAt: "2026-09-24T04:05:06.000Z",
};

const AREA = {
  id: AREA_ID,
  name: "Core network",
  description: "",
  category: "recurring" as const,
};

function answering(routes: Record<string, unknown>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input).replace(/^\/api\/proxy/, "");
      if (!(path in routes)) return new Response("", { status: 404 });
      return new Response(JSON.stringify(routes[path]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

function renderWith(ui: React.ReactElement): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  pathname.current = "/";
});

describe("the shell — WCAG 2.4.1 and named navigation", () => {
  it("offers a skip link first, and the main region it points at can take focus", async () => {
    answering({
      "/auth/session": { user: USER },
      "/areas": [AREA],
    });

    renderWith(
      <AppShell>
        <p>the page</p>
      </AppShell>,
    );

    const skip = await screen.findByRole("link", { name: "Skip to content" });
    expect(skip.getAttribute("href")).toBe("#main");

    // The target really exists, and it is focusable: a fragment target that
    // cannot take focus moves the viewport and leaves the focus where it was.
    const main = document.querySelector("main#main");
    expect(main, "no <main id=\"main\"> for the skip link to reach").not.toBeNull();
    expect(main?.getAttribute("tabindex")).toBe("-1");
  });

  it("names both of its navigations, so the landmark list can tell them apart", async () => {
    answering({ "/auth/session": { user: USER }, "/areas": [AREA] });

    renderWith(
      <AppShell>
        <p>the page</p>
      </AppShell>,
    );

    // The area tree, and — for a root account — the administration links.
    // Two unnamed <nav>s fail axe's `landmark-unique`; naming one of them only
    // half-fixes it.
    expect(await screen.findByRole("navigation", { name: "Areas" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Administration" })).toBeTruthy();
  });

  it("marks the area being read as the current page, and only that one", async () => {
    pathname.current = `/areas/${AREA_ID}`;
    answering({ "/auth/session": { user: USER }, "/areas": [AREA] });

    renderWith(
      <AppShell>
        <p>the page</p>
      </AppShell>,
    );

    const current = await screen.findByRole("link", { name: "Core network" });
    expect(current.getAttribute("aria-current")).toBe("page");

    // WCAG 1.4.1: nothing else may claim to be current, or the attribute says
    // nothing.
    expect(document.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  });

  it("groups the areas without inventing a heading level", async () => {
    answering({ "/auth/session": { user: USER }, "/areas": [AREA] });

    renderWith(
      <AppShell>
        <p>the page</p>
      </AppShell>,
    );

    // The old markup put <h2>Recurring scripts</h2> in the sidebar, which
    // precedes <main>'s h1 in document order — every page read 2 → 1
    // (axe `heading-order`). The label is a group name, not a heading.
    await screen.findByRole("link", { name: "Core network" });
    expect(screen.queryByRole("heading", { name: /scripts/i })).toBeNull();
    expect(screen.getByRole("group", { name: "Recurring scripts" })).toBeTruthy();
  });
});

describe("an area page — WCAG 1.3.1 and 2.4.8", () => {
  it("has an h1 that says which area it is, and marks the open tab", async () => {
    pathname.current = `/areas/${AREA_ID}/runs`;
    answering({ "/areas": [AREA] });

    renderWith(<AreaTabs areaId={AREA_ID} />);

    expect(await screen.findByRole("heading", { level: 1, name: "Core network" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Area sections" })).toBeTruthy();

    const runs = screen.getByRole("link", { name: "Runs" });
    expect(runs.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Scripts" }).getAttribute("aria-current")).toBeNull();
  });

  it("still has a heading when the areas read has not answered", () => {
    pathname.current = `/areas/${AREA_ID}`;
    // No route answers: the query is pending for the whole test. An empty
    // heading is its own defect (`empty-heading`), so a generic one is the
    // fallback rather than nothing.
    answering({});

    renderWith(<AreaTabs areaId={AREA_ID} />);

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Area");
  });
});

describe("the console — one run, one h1", () => {
  it("takes its heading from the script the run is of", () => {
    const run: Run = {
      id: "6f9a1c3e-1f2b-4a4c-9b1d-0d5c8e2f7a11",
      areaId: AREA_ID,
      scriptId: "3c2f5b7a-8d91-4e6f-a1b2-c3d4e5f60718",
      scriptFileName: "inventory.ps1",
      scriptTitle: "Inventory",
      criticality: "read-only",
      status: "failed",
      trigger: "manual",
      startedBy: "jdoe",
      host: "script-vm",
      queuedAt: "2026-09-24T09:00:00.000Z",
      startedAt: "2026-09-24T09:00:01.000Z",
      finishedAt: "2026-09-24T09:00:09.000Z",
      exitCode: 1,
      failureReason: null,
      lastStreamId: "1-1",
      resultCount: 4,
      collectedAt: "2026-09-24T09:00:10.000Z",
    };

    render(<StatusLine run={run} onStop={() => {}} />);

    // Before this the page had no h1 at all: the only heading was the Results
    // panel's h2, above nothing.
    expect(screen.getByRole("heading", { level: 1, name: "Inventory" })).toBeTruthy();
  });
});
