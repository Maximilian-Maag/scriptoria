"use client";

import { use, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { collectionSettled } from "@scriptoria/core";
import { ApiFailure, api } from "@/lib/api";
import { StatusLine } from "@/components/StatusLine";
import { TerminalView, isLive } from "@/components/TerminalView";
import { ResultPanel } from "@/components/ResultPanel";
import { StopDialog } from "@/components/StopDialog";

/**
 * The console: NFR-13's layout, with the three things it names in the places it
 * names them. Status line at the top, terminal in the middle, results to the
 * right.
 *
 * The run record is polled while the run is live, and the terminal bytes arrive
 * on their own socket. Those are two channels on purpose (FA-07): the status
 * line is *about* the run, the terminal *is* the process.
 */
export default function RunPage({ params }: { params: Promise<{ runId: string }> }) {
  const { runId } = use(params);
  const client = useQueryClient();

  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);

  const run = useQuery({
    queryKey: ["run", runId],
    queryFn: () => api.run(runId),
    /**
     * The console's own record decides which source feeds the terminal (below),
     * so opening the console fetches it. The interface's ten-second cache is
     * longer than a run takes to finish, so a record served from it can say
     * `running` about a run that ended before the page opened — and that is
     * what FA-07.2's read-back depends on not happening (issue #83).
     */
    refetchOnMount: "always",
    refetchInterval: (query) => {
      const current = query.state.data;
      // Polled while it is live, and for as long after as the collector might
      // still report: a terminal status is not the end of the record, because
      // `resultCount` arrives after the process exits. Once that has settled the
      // run does not change again, and a page that kept asking would keep asking
      // for as long as somebody left the tab open.
      return current && collectionSettled(current) ? false : 2_000;
    },
  });

  /**
   * Whether this run was already over when the page opened.
   *
   * It decides where the terminal's content comes from, and the two sources
   * must never both be used: a run watched from its start has every byte from
   * the socket already, and writing the transcript in afterwards would print
   * the whole run a second time under itself.
   *
   * It is decided once, and from a record fetched *for this page* — never from
   * one the cache was already holding. That record is the one written by the
   * visit that watched this run start, and it says `running`: deciding from it
   * means attaching to the live stream of a run that is over, which puts the
   * capped stream that expires where the durable copy that does not belongs.
   * `isFetchedAfterMount` is the difference, and it stays false until the fetch
   * above lands. A refresh that failed falls back to the record we do have
   * rather than leaving the console with no source at all.
   */
  const openedFinished = useRef<boolean | null>(null);
  if (openedFinished.current === null && run.data && (run.isFetchedAfterMount || run.isError)) {
    openedFinished.current = !isLive(run.data.status);
  }

  /**
   * The socket is the source for a run this page is watching live — and only
   * once the record says that is what it is. Until the decision is made neither
   * source is used, so a run that turns out to be over never attaches to a
   * stream at all.
   */
  const live = openedFinished.current === false && run.data ? isLive(run.data.status) : false;

  // FA-07.2 — a run that is already over is read back from the durable copy of
  // its terminal. The live stream is capped and expires; this does not.
  const transcript = useQuery({
    queryKey: ["transcript", runId],
    queryFn: () => api.transcript(runId),
    enabled: openedFinished.current === true,
  });

  const bytes = useMemo(() => {
    const encoded = transcript.data?.contentBase64;
    if (!encoded) return null;
    const binary = atob(encoded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }, [transcript.data?.contentBase64]);

  const abort = useMutation({
    mutationFn: (confirmScriptName: string | undefined) =>
      api.abortRun(runId, confirmScriptName ? { confirmScriptName } : {}),
    onSuccess: async () => {
      setStopping(false);
      setStopError(null);
      await client.invalidateQueries({ queryKey: ["run", runId] });
    },
    onError: (cause) =>
      setStopError(cause instanceof ApiFailure ? cause.message : "Could not stop the run"),
  });

  if (run.isError) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <p className="text-[13px] text-ink-muted">
          {run.error instanceof ApiFailure ? run.error.message : "This run is not available."}
        </p>
      </div>
    );
  }

  if (!run.data) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <p className="text-[13px] text-ink-faint">Opening the run…</p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <StatusLine run={run.data} onStop={() => setStopping(true)} />

      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 p-4">
          {/**
           * O-5 / ADR-014 — a transcript past its retention window is gone, and the
           * terminal below would otherwise look exactly like a script that printed
           * nothing (FA-07.5). Only one of those is the platform's doing, so it says
           * which. The size still comes back, so the line can name what was there.
           */}
          {transcript.data?.expired ? (
            <p className="mb-3 border-l-2 border-line-strong pl-3 text-[13px] text-ink-muted">
              This run&apos;s terminal output was deleted after the retention period
              {transcript.data.sizeBytes > 0
                ? ` (${Math.round(transcript.data.sizeBytes / 1024)} KB)`
                : ""}
              . The run record and its results are kept.
            </p>
          ) : null}
          <TerminalView
            runId={runId}
            live={live}
            transcript={bytes}
            label={`${run.data.scriptTitle} — terminal output`}
            onStatus={() => void client.invalidateQueries({ queryKey: ["run", runId] })}
          />
        </div>

        <ResultPanel run={run.data} />
      </div>

      {stopping ? (
        <StopDialog
          run={run.data}
          busy={abort.isPending}
          error={stopError}
          onCancel={() => {
            setStopping(false);
            setStopError(null);
          }}
          onConfirm={(name) => abort.mutate(name)}
        />
      ) : null}
    </div>
  );
}
