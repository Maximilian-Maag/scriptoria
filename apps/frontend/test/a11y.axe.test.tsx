// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Run, SessionUser } from "@scriptoria/contracts";
import { AppShell } from "../src/components/AppShell";
import { CriticalityBadge } from "../src/components/CriticalityBadge";
import { ResultPreviewDialog } from "../src/components/ResultPreviewDialog";
import { ResultPanel } from "../src/components/ResultPanel";
import { StatusLine } from "../src/components/StatusLine";
import { StopDialog } from "../src/components/StopDialog";
import { expectAccessible, violations } from "./axe";

/**
 * NFR-23's middle gate: axe over the components, as rendered.
 *
 * `eslint.config.mjs` reads the markup and `e2e/tests/12-a11y.spec.ts` reads a
 * whole page in a browser; neither can see what React produced for a component
 * in a state the page never shows — a dialog open, a badge in its third value,
 * the status line for each run state. This does, in about a second.
 */

const AREA_ID = "b1e1f3a7-7a2d-4b74-8b6d-3b3e8b8f5f3f";

const USER: SessionUser = {
  username: "jdoe",
  displayName: "Jane Doe",
  role: "root",
  groups: ["scriptoria-operators"],
  areaIds: [AREA_ID],
  expiresAt: "2026-09-24T04:05:06.000Z",
};

const RUN: Run = {
  id: "6f9a1c3e-1f2b-4a4c-9b1d-0d5c8e2f7a11",
  areaId: AREA_ID,
  scriptId: "3c2f5b7a-8d91-4e6f-a1b2-c3d4e5f60718",
  scriptFileName: "publish.sh",
  scriptTitle: "Publish",
  criticality: "modifying",
  status: "running",
  trigger: "manual",
  startedBy: "jdoe",
  host: "script-vm",
  queuedAt: "2026-09-24T09:00:00.000Z",
  startedAt: "2026-09-24T09:00:01.000Z",
  finishedAt: null,
  exitCode: null,
  failureReason: null,
  lastStreamId: "1-1",
  resultCount: null,
  collectedAt: null,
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

function withClient(ui: React.ReactElement): HTMLElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>).container;
}

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => `/areas/${AREA_ID}`,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the gate itself", () => {
  it("finds a violation when there is one", async () => {
    // Without this the whole file is a rubber stamp over a helper that never
    // ran — the failure mode the infra shelf calls "a green over an empty list".
    const { container } = render(
      <div>
        <input type="text" />
      </div>,
    );
    const found = await violations(container);
    expect(found.map((violation) => violation.id)).toContain("label");
  });
});

describe("AppShell", () => {
  it("is clean with an area open", async () => {
    answering({
      "/auth/session": { user: USER },
      "/areas": [{ id: AREA_ID, name: "Core network", description: "", category: "recurring" }],
    });

    const container = withClient(
      <AppShell>
        <h1>Core network</h1>
      </AppShell>,
    );

    // The links arrive after the areas read, and they are the point of the
    // scan: a navigation with no accessible name or a list with a stray role
    // only exists once there is something in it. The heading above says "Core
    // network" too, so it is the *link* that is waited for — otherwise a failed
    // areas request would leave the scan clean over an empty navigation.
    expect(await screen.findByRole("link", { name: "Core network" })).toBeTruthy();
    await expectAccessible(container, "AppShell");
  });
});

describe("ResultPanel", () => {
  const finished: Run = {
    ...RUN,
    status: "succeeded",
    finishedAt: "2026-09-24T09:02:00.000Z",
    exitCode: 0,
    resultCount: 2,
  };

  const listing = {
    runId: RUN.id,
    directory: "/opt/scriptoria/export",
    totalBytes: 4096,
    partial: false,
    files: [
      {
        path: "sites/alpha.conf",
        name: "alpha.conf",
        sizeBytes: 2048,
        modifiedAt: "2026-09-24T09:02:00.000Z",
        contentType: "text/plain",
        previewable: true,
      },
      {
        path: "sites/beta.tar.gz",
        name: "beta.tar.gz",
        sizeBytes: 2048,
        modifiedAt: "2026-09-24T09:02:00.000Z",
        contentType: "application/gzip",
        previewable: false,
      },
    ],
  };

  it("names every file's controls, and is otherwise clean", async () => {
    answering({ "/auth/session": { user: USER }, [`/runs/${RUN.id}/results`]: listing });
    const container = withClient(<ResultPanel run={finished} />);

    // Two files, so "Open" and "Download" appear twice. Named per file they
    // are four controls; without the label they are two controls each said
    // twice, which is what a screen reader's control list would show.
    expect(await screen.findByRole("button", { name: "Open alpha.conf" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download alpha.conf" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download beta.tar.gz" })).toBeTruthy();
    // beta.tar.gz is not previewable, so it has no Open — and that is the
    // reason the loop above is written per file rather than per count.
    expect(screen.queryByRole("button", { name: /^Open beta/ })).toBeNull();

    await expectAccessible(container, "ResultPanel");
  });
});

describe("CriticalityBadge", () => {
  // FA-03.5's three states, plus the override marker: the label is the only
  // thing telling an operator that a script will change infrastructure.
  for (const criticality of ["read-only", "modifying", "unknown"] as const) {
    it(`is clean as ${criticality}`, async () => {
      const { container } = render(<CriticalityBadge criticality={criticality} />);
      await expectAccessible(container, `CriticalityBadge (${criticality})`);
    });
  }

  it("is clean with the override marker", async () => {
    const { container } = render(<CriticalityBadge criticality="modifying" overridden />);
    await expectAccessible(container, "CriticalityBadge (overridden)");
  });
});

describe("StatusLine", () => {
  // Every run state, because the label and its colour change with them and the
  // page gate only ever catches whichever one it happened to load.
  for (const status of [
    "queued",
    "starting",
    "running",
    "succeeded",
    "failed",
    "aborted",
  ] as const) {
    it(`is clean while ${status}`, async () => {
      const { container } = render(<StatusLine run={{ ...RUN, status }} onStop={() => {}} />);
      await expectAccessible(container, `StatusLine (${status})`);
    });
  }

  it("is clean for a run with no exit code and a failure reason", async () => {
    const { container } = render(
      <StatusLine
        run={{ ...RUN, status: "failed", failureReason: "connection_lost" }}
        onStop={() => {}}
      />,
    );
    await expectAccessible(container, "StatusLine (failed, no exit code)");
  });
});

describe("the dialogs", () => {
  it("StopDialog is clean in both of its shapes", async () => {
    for (const criticality of ["read-only", "modifying"] as const) {
      const { container, unmount } = render(
        <StopDialog
          run={{ ...RUN, criticality }}
          busy={false}
          error={null}
          onCancel={() => {}}
          onConfirm={() => {}}
        />,
      );
      await expectAccessible(container, `StopDialog (${criticality})`);
      unmount();
    }
  });

  it("StopDialog is clean while it is reporting a failure", async () => {
    const { container } = render(
      <StopDialog
        run={RUN}
        busy={false}
        error="The stop was refused"
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    await expectAccessible(container, "StopDialog (error)");
  });

  it("ResultPreviewDialog is clean, content and truncation notice included", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              path: "2026-09-24/report.txt",
              contentType: "text/plain",
              content: "device,interface,status\nsw-alpha-01,Gi0/1,up",
              truncated: true,
              sizeBytes: 900_000,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    const container = withClient(
      <ResultPreviewDialog runId={RUN.id} path="2026-09-24/report.txt" onClose={() => {}} />,
    );

    await vi.waitFor(() => expect(container.textContent).toContain("sw-alpha-01"));
    await expectAccessible(container, "ResultPreviewDialog");
  });
});
