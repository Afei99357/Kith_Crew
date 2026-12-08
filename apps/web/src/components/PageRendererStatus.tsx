import type { PageRendererStatus } from "@kith/contracts";
import { useEffect, useState } from "react";
import { api } from "../api.js";
import { Panel } from "../ui.js";

/**
 * Settings → Pages → Page previews: whether Kith has its browser (Chromium), and why not. null:
 * still checking; "failed": the check itself failed.
 */
export function PageRendererView({ status }: { status: PageRendererStatus | "failed" | null }) {
  return (
    <Panel title="Page previews">
      {status === null ? (
        <p className="muted small">Checking for Chromium…</p>
      ) : status === "failed" ? (
        <p className="muted small">Kith could not check for Chromium.</p>
      ) : status.available ? (
        <p className="muted small">
          Chromium is ready. Page agents can look at a page before you see it, Kith refuses a page
          that scrolls sideways, splits words in a table or has a script error, and cards show a
          picture of the page.
        </p>
      ) : (
        <p className="muted small">
          Chromium is not available: {status.detail ?? ""} Page agents cannot preview their pages,
          those three checks are skipped, and cards show a text preview. To install it, run{" "}
          <code>kithcrew install-chromium</code> (from a clone of the repository:{" "}
          <code>just setup</code>, answering yes to Chromium).
        </p>
      )}
    </Panel>
  );
}

/** Asks the server once, when Settings → Pages opens. */
export function PageRendererPanel() {
  const [status, setStatus] = useState<PageRendererStatus | "failed" | null>(null);
  useEffect(() => {
    let live = true;
    api
      .pageRenderer()
      .then((next) => live && setStatus(next))
      .catch(() => live && setStatus("failed"));
    return () => {
      live = false;
    };
  }, []);
  return <PageRendererView status={status} />;
}
