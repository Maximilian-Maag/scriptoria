// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Run } from "@scriptoria/contracts";
import { StopDialog } from "../src/components/StopDialog";
import { ResultPreviewDialog } from "../src/components/ResultPreviewDialog";

/**
 * The three things a modal has to do (WCAG 2.4.3, 2.1.2), on the two dialogs
 * that are not native ones — issue #181.
 *
 * Both used to be `role="dialog" aria-modal="true"` and nothing else: focus
 * stayed on the button behind the overlay, Tab walked the page underneath, and
 * Escape did nothing. These tests are the contract; the browser behaviour they
 * stand in for is the one every keyboard user relies on.
 */

const RUN: Run = {
  id: "6f9a1c3e-1f2b-4a4c-9b1d-0d5c8e2f7a11",
  areaId: "b1e1f3a7-7a2d-4b74-8b6d-3b3e8b8f5f3f",
  scriptId: "3c2f5b7a-8d91-4e6f-a1b2-c3d4e5f60718",
  scriptFileName: "publish.sh",
  scriptTitle: "Publish",
  criticality: "read-only",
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

/** The control the dialog was opened from, and where focus has to come back to. */
function opener(): HTMLButtonElement {
  const button = document.createElement("button");
  button.textContent = "Stop";
  document.body.append(button);
  button.focus();
  return button;
}

function withClient(ui: React.ReactElement): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const press = (key: string, init: KeyboardEventInit = {}) =>
  document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));

describe("StopDialog — the confirmation that can destroy work", () => {
  it("takes focus into the dialog, and gives it back when it closes", () => {
    const previous = opener();
    const onCancel = vi.fn();

    const { unmount } = render(
      <StopDialog run={RUN} busy={false} error={null} onCancel={onCancel} onConfirm={() => {}} />,
    );

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog, "the dialog did not render").not.toBeNull();
    expect(dialog!.contains(document.activeElement)).toBe(true);

    // Read-only: the first stop in tab order is the way out of a destructive
    // confirmation, not the way through it.
    expect(document.activeElement?.textContent).toBe("Let it run");

    unmount();
    expect(document.activeElement).toBe(previous);
  });

  it("closes on Escape", () => {
    opener();
    const onCancel = vi.fn();

    render(<StopDialog run={RUN} busy={false} error={null} onCancel={onCancel} onConfirm={() => {}} />);
    press("Escape");

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("keeps Tab inside the dialog, in both directions", () => {
    opener();
    render(<StopDialog run={RUN} busy={false} error={null} onCancel={() => {}} onConfirm={() => {}} />);

    const stops = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"] button'));
    expect(stops).toHaveLength(2);

    const [cancelButton, confirmButton] = stops as [HTMLElement, HTMLElement];

    // Forward from the last stop wraps to the first, rather than into the page
    // the overlay is covering.
    confirmButton.focus();
    press("Tab");
    expect(document.activeElement).toBe(cancelButton);

    // And backward from the first.
    cancelButton.focus();
    press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(confirmButton);
  });

  it("leaves the cursor in the confirm field when the script modifies things", () => {
    opener();
    render(
      <StopDialog
        run={{ ...RUN, criticality: "modifying" }}
        busy={false}
        error={null}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );

    // The one dialog where the operator has to type the name: focus in the
    // field is the point of it, and the hook must not move it.
    expect(document.activeElement?.tagName).toBe("INPUT");
  });
});

describe("ResultPreviewDialog", () => {
  const PREVIEW = {
    path: "report.txt",
    contentType: "text/plain",
    content: "hello",
    truncated: false,
    sizeBytes: 5,
  };

  function answeringPreview(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(PREVIEW), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
  }

  it("takes focus in, closes on Escape, and restores focus to the opener", async () => {
    answeringPreview();
    const previous = opener();
    const onClose = vi.fn();

    const { unmount } = withClient(
      <ResultPreviewDialog runId={RUN.id} path="report.txt" onClose={onClose} />,
    );

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.contains(document.activeElement)).toBe(true);

    // The content arrived: this is the state the dialog exists for, and the
    // read that fills it is what the focus placement must not disturb.
    await waitFor(() => expect(screen.getByText("hello")).toBeTruthy());

    press("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    expect(document.activeElement).toBe(previous);
  });
});

describe("the copy confirmation", () => {
  it("leaves the button named, and announces the copy beside it", async () => {
    // The first attempt put `role="status"` inside the button. A live region
    // among a button's children takes its text out of the button's accessible
    // name, so the button ended up with NO name at all — the FA-09 end-to-end
    // spec caught it (`getByRole("button", { name: "Copy" })` matched nothing),
    // and it is a worse defect than the silence it was fixing.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              path: "report.txt",
              contentType: "text/plain",
              content: "hello",
              truncated: false,
              sizeBytes: 5,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });

    withClient(<ResultPreviewDialog runId={RUN.id} path="report.txt" onClose={() => {}} />);

    // Named, before and after the click. This is the assertion that would have
    // failed on the version CI caught.
    const copy = (await screen.findByRole("button", { name: "Copy" })) as HTMLButtonElement;
    // Disabled until the preview arrives, and a click on a disabled button is
    // deliberately inert.
    await waitFor(() => expect(copy.disabled).toBe(false));
    copy.click();

    // The state change lands after the clipboard promise resolves.
    await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy());
    expect(screen.getByRole("status").textContent).toBe("Copied to the clipboard");
  });
});
