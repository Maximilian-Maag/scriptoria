"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";

/**
 * FA-03.3 — the two things an area holds: the scripts available in it, and what
 * has actually been run.
 *
 * They are separate routes rather than one page with a toggle, so each is a link
 * somebody can keep, send to a colleague, or come back to after the tab that
 * started the run is long closed. That is the whole point of the history
 * existing (FA-05.4).
 *
 * This is also where the page's `<h1>` lives, and it is here rather than in each
 * of the three pages for one reason: the area's NAME is the thing all three are
 * about, and the name comes from the same `["areas"]` query the shell already
 * holds. Three copies of that lookup would be three chances to disagree about
 * what the page is called.
 *
 * Before this the area pages had no heading at all — the tabs were the top of
 * the document, and the only heading on the scripts page belonged to whichever
 * script happened to be open. A screen reader landing on `/areas/x/runs` had
 * nothing to announce and nothing to navigate by (issue #179).
 */
export function AreaTabs({ areaId }: { areaId: string }) {
  const pathname = usePathname();
  const onRuns = pathname.endsWith("/runs");
  const onSchedules = pathname.endsWith("/schedules");

  // The shell's own query key: react-query serves this from the cache the
  // navigation populated, so the name is on screen at first paint in practice.
  // The generic fallback exists for the two moments it is not — a cold load
  // straight onto a deep link, and a failed areas read — because an EMPTY
  // heading is a defect of its own (axe `empty-heading`), and a heading that is
  // briefly generic is not.
  const areas = useQuery({ queryKey: ["areas"], queryFn: () => api.areas() });
  const area = areas.data?.find((item) => item.id === areaId) ?? null;

  return (
    <div>
      <h1 className="truncate text-[15px] font-semibold tracking-tight text-ink">
        {area?.name ?? "Area"}
      </h1>

      {/*
        A named navigation, and `aria-current` on the current one (WCAG 1.4.1,
        2.4.8, and `landmark-unique`): the shell's area tree is another <nav>,
        and two navigations that are both unnamed cannot be told apart in the
        landmark list.
      */}
      <nav aria-label="Area sections" className="mt-2 flex gap-1">
        <Tab href={`/areas/${areaId}`} active={!onRuns && !onSchedules}>
          Scripts
        </Tab>
        <Tab href={`/areas/${areaId}/runs`} active={onRuns}>
          Runs
        </Tab>
        {/* FA-03.3 names both halves of what an area holds: the scripts, and the
            jobs. This is the second half. */}
        <Tab href={`/areas/${areaId}/schedules`} active={onSchedules}>
          Schedules
        </Tab>
      </nav>
    </div>
  );
}

function Tab({
  href,
  active,
  children,
}: {
  href: string;
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      {...(active ? { "aria-current": "page" as const } : {})}
      className={`rounded-[var(--radius-control)] px-2.5 py-1 text-[13px] ${
        active
          ? "bg-accent-quiet font-medium text-accent"
          : "text-ink-muted hover:bg-surface-sunken hover:text-ink"
      }`}
    >
      {children}
    </Link>
  );
}
