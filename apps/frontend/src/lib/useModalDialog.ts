"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * What a modal dialog has to do to be a modal dialog (WCAG 2.4.3, 2.1.2).
 *
 * Both dialogs in this interface are hand-rolled `role="dialog"
 * aria-modal="true"` containers — the rest of the app is native elements, and
 * these two were the exception. Without this:
 *
 *  - focus stayed on the control that opened the dialog, behind the overlay;
 *  - Tab walked out of the dialog and into the page underneath it, which the
 *    overlay covers but assistive technology does not know about;
 *  - Escape did nothing, so a keyboard user had to hunt for a button to get out;
 *  - closing left focus nowhere, which puts the reader back at the top of the
 *    document rather than where they were.
 *
 * The three parts are one effect on purpose: they are one behaviour, and the
 * defects above came from doing one of them and not the others.
 *
 * The close callback is read through a ref so the effect can run once. Were it
 * a dependency, every parent render would re-run it — and re-place focus while
 * somebody was typing into the confirm field.
 */
export function useModalDialog(
  container: RefObject<HTMLElement | null>,
  onClose: () => void,
  /**
   * Where focus belongs, when the dialog has an opinion.
   *
   * The stop confirmation's confirm field is the case: the operator has to type
   * a file name there, and landing on "Let it run" instead would make the safest
   * control look like the intended one. Passing it here rather than using
   * `autoFocus` keeps the rule honest — `jsx-a11y/no-autofocus` is right that a
   * component which grabs focus on mount is usually a defect, and this is the
   * exception, so the exception is stated once, in the one place that does all
   * the focus work.
   */
  initialFocus?: RefObject<HTMLElement | null>,
): void {
  const closeRef = useRef(onClose);

  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const root = container.current;
    if (!root) return;

    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    /**
     * What can be reached with Tab, in document order.
     *
     * Deliberately not filtered on visibility: jsdom reports every element as
     * unrendered, so a visibility filter would leave the trap asserting over an
     * empty list. A hidden focusable is a different defect, and `display: none`
     * already takes it out of the tab order.
     */
    const focusable = (): HTMLElement[] =>
      Array.from(
        root.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );

    // Placement. An element that already took focus inside the dialog keeps it,
    // and a caller that named a control gets that control; otherwise the first
    // stop in tab order, which is the one least likely to be destructive.
    if (!root.contains(document.activeElement)) {
      const named = initialFocus?.current;
      const first = focusable()[0];
      if (named) named.focus();
      else if (first) first.focus();
      else root.focus();
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;

      const stops = focusable();
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;

      // Wrap in both directions, and pull focus back in when it has escaped —
      // which is what happens once it reaches the browser's own chrome.
      const active = document.activeElement;
      const inside = active instanceof Node && root.contains(active);
      if (event.shiftKey && (active === first || !inside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !inside)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      // Restore only if the opener is still on the page: a dialog can close
      // *because* the page navigated away.
      if (opener?.isConnected) opener.focus();
    };
  }, [container, initialFocus]);
}
