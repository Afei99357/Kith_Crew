import type { PageLibraryInfo, PageLibraryUpload, RemovePageLibraryResult } from "@kith/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api.js";
import { bytes, EmptyState, ErrorText, Field, Panel } from "../ui.js";

/** A staged file of Add from file, with the name it had on disk (shown only). */
export type StagedLibraryFile = PageLibraryUpload & { name: string };

/** Add from file (or Replace from file): what the user entered and the files staged so far. */
export interface LibraryFileForm {
  /** Replace: the library the files replace. */
  replaces: PageLibraryInfo | null;
  name: string;
  version: string;
  license: string;
  use: string;
  script: StagedLibraryFile | null;
  style: StagedLibraryFile | null;
}

export interface PageLibraryActions {
  toggle(library: PageLibraryInfo, enabled: boolean): void;
  /** Add an Available library: Kith's server downloads it. */
  add(library: PageLibraryInfo): void;
  replace(library: PageLibraryInfo): void;
  remove(library: PageLibraryInfo): void;
  openFileForm(replaces?: PageLibraryInfo): void;
  setForm(patch: Partial<LibraryFileForm>): void;
  chooseFile(kind: "script" | "style", file: File): void;
  confirmFile(): void;
  cancelForm(): void;
}

/** What Settings says after Remove. */
export function removeNotice(name: string, result: RemovePageLibraryResult): string {
  if (result.removed) return `${name} is removed.`;
  const versions = `${result.versions} page ${result.versions === 1 ? "version uses" : "versions use"}`;
  return `${name} is hidden from new pages. ${versions} it, so Kith keeps its files for them.`;
}

/** The id Kith gives a library added from a file (the server's rule, for the marker shown). */
export function libraryIdFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
    .replace(/-+$/g, "");
  return /^[a-z]/.test(slug) ? slug : `lib-${slug}`.replace(/-+$/g, "");
}

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

function sourceLabel(library: PageLibraryInfo): string {
  if (library.source === "npm") return `Downloaded from npm (${library.packages.join(", ")})`;
  if (library.source === "file") return "Added from a file";
  return "Built in";
}

function Files({ files }: { files: PageLibraryInfo["files"] }) {
  if (!files.length) return null;
  return (
    <ul className="library-files">
      {files.map((file) => (
        <li key={file.file}>
          <code>{file.file}</code> · {bytes(file.bytes)} ·{" "}
          <span className="muted small library-hash">sha256 {file.sha256}</span>
        </li>
      ))}
    </ul>
  );
}

function LibraryRow({
  library,
  highlight,
  busy,
  actions,
}: {
  library: PageLibraryInfo;
  highlight: boolean;
  busy: boolean;
  actions: PageLibraryActions;
}) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (highlight) ref.current?.scrollIntoView?.({ block: "center" });
  }, [highlight]);
  const user = library.source === "npm" || library.source === "file";
  return (
    <li
      ref={ref}
      className={`library-row${highlight ? " library-highlight" : ""}`}
      data-library={library.id}
    >
      <div className="library-main">
        <strong>{library.name}</strong>
        {library.version ? <span className="muted"> {library.version}</span> : null}
        <span className="muted small"> · {library.license}</span>
        <p className="muted small">{library.use}</p>
        {library.installed ? (
          <p className="muted small">
            {sourceLabel(library)} · marker{" "}
            <code>{`<script data-kith-lib="${library.id}"></script>`}</code>
          </p>
        ) : (
          <p className="muted small">npm: {library.packages.join(", ")}</p>
        )}
        {user && library.versions > 0 ? (
          <p className="muted small">
            {library.versions} page {library.versions === 1 ? "version uses" : "versions use"} it
          </p>
        ) : null}
        {user ? <Files files={library.files} /> : null}
      </div>
      <div className="library-actions">
        {library.installed ? (
          <label className="library-toggle">
            <input
              type="checkbox"
              aria-label={`${library.name} on`}
              checked={library.enabled}
              disabled={busy}
              onChange={(event) => actions.toggle(library, event.currentTarget.checked)}
            />
            On
          </label>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => actions.add(library)}
          >
            {busy ? "Adding…" : "Add"}
          </button>
        )}
        {user ? (
          <>
            <button type="button" disabled={busy} onClick={() => actions.replace(library)}>
              Replace
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => actions.remove(library)}
            >
              Remove
            </button>
          </>
        ) : null}
      </div>
    </li>
  );
}

function StagedFile({ file }: { file: StagedLibraryFile | null }) {
  if (!file) return null;
  return (
    <p className="small library-staged">
      <code>{file.name}</code> · {bytes(file.bytes)} ·{" "}
      <span className="muted library-hash">sha256 {file.sha256}</span>
    </p>
  );
}

function FileForm({
  form,
  busy,
  actions,
}: {
  form: LibraryFileForm;
  busy: boolean;
  actions: PageLibraryActions;
}) {
  const id = form.replaces?.id ?? (form.name.trim() ? libraryIdFromName(form.name.trim()) : "");
  const ready =
    !busy && form.script !== null && form.name.trim() !== "" && VERSION.test(form.version.trim());
  return (
    <div className="library-form stack">
      <h3>{form.replaces ? `Replace ${form.replaces.name} from a file` : "Add from file"}</h3>
      <p className="muted small">
        A browser build of the library (one .js file, and its .css if it has one). Kith checks that
        it can go inline in a page and keeps it as it is. Check the size and sha256 below against
        the file you meant to add before you add it.
      </p>
      <Field label="Script (.js)">
        <input
          type="file"
          accept=".js,text/javascript"
          disabled={busy}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) actions.chooseFile("script", file);
          }}
        />
      </Field>
      <StagedFile file={form.script} />
      <Field label="Styles (.css, optional)">
        <input
          type="file"
          accept=".css,text/css"
          disabled={busy}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) actions.chooseFile("style", file);
          }}
        />
      </Field>
      <StagedFile file={form.style} />
      <Field label="Name">
        <input
          value={form.name}
          disabled={busy || form.replaces !== null}
          onChange={(event) => actions.setForm({ name: event.currentTarget.value })}
        />
      </Field>
      <Field label="Version" hint="As the library names it, e.g. 1.2.0.">
        <input
          value={form.version}
          disabled={busy}
          onChange={(event) => actions.setForm({ version: event.currentTarget.value })}
        />
      </Field>
      <Field label="License (optional)">
        <input
          value={form.license}
          disabled={busy}
          onChange={(event) => actions.setForm({ license: event.currentTarget.value })}
        />
      </Field>
      <Field label="What it is for (optional)" hint="Told to the page agent, e.g. how to call it.">
        <input
          value={form.use}
          disabled={busy}
          onChange={(event) => actions.setForm({ use: event.currentTarget.value })}
        />
      </Field>
      {id ? (
        <p className="muted small">
          Pages use it with <code>{`<script data-kith-lib="${id}"></script>`}</code>
        </p>
      ) : null}
      <div className="row">
        <button type="button" className="primary" disabled={!ready} onClick={actions.confirmFile}>
          {form.replaces ? "Replace library" : "Add library"}
        </button>
        <button type="button" disabled={busy} onClick={actions.cancelForm}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Settings → Pages → Libraries, as shown (the state lives in `PageLibrariesSettings`). */
export function PageLibrariesView({
  libraries,
  highlight,
  busy,
  notice,
  form,
  actions,
}: {
  libraries: PageLibraryInfo[] | null;
  /** The library an agent asked for (from the Chat's Add <name>). */
  highlight?: string | undefined;
  /** The library being worked on, or "form" for Add from file. */
  busy: string | null;
  notice: string | null;
  form: LibraryFileForm | null;
  actions: PageLibraryActions;
}) {
  if (!libraries)
    return (
      <Panel title="Libraries">
        <EmptyState>Loading libraries…</EmptyState>
      </Panel>
    );
  const asked = highlight ? libraries.find((library) => library.id === highlight) : undefined;
  const group = (title: string, list: PageLibraryInfo[], note?: string) => (
    <div className="library-group">
      <h3>{title}</h3>
      {note ? <p className="muted small">{note}</p> : null}
      {list.length ? (
        <ul className="library-list">
          {list.map((library) => (
            <LibraryRow
              key={library.id}
              library={library}
              highlight={library.id === highlight}
              busy={busy !== null}
              actions={actions}
            />
          ))}
        </ul>
      ) : (
        <EmptyState>None yet.</EmptyState>
      )}
    </div>
  );
  return (
    <Panel
      title="Libraries"
      actions={
        <button
          type="button"
          disabled={busy !== null || form !== null}
          onClick={() => actions.openFileForm()}
        >
          Add from file
        </button>
      }
    >
      <p className="muted small">
        Pages load nothing from the internet. When a page's agent writes a library's marker, Kith
        puts its copy of the library in the page, and each page version keeps the library version it
        was made with. Off: the agent is not told about the library; pages that use it keep working.
        Only you add a library; an agent that wants one asks in the page's Chat.
      </p>
      {asked ? (
        <p className="library-asked">
          An agent asked for {asked.name}.{" "}
          {asked.installed ? "It is added already." : "Add it below if you want pages to use it."}
        </p>
      ) : null}
      {notice ? <p className="library-notice">{notice}</p> : null}
      {form ? <FileForm form={form} busy={busy !== null} actions={actions} /> : null}
      {group(
        "Built in",
        libraries.filter((library) => library.source === "built-in"),
      )}
      {group(
        "Added by you",
        libraries.filter((library) => library.source === "npm" || library.source === "file"),
      )}
      {group(
        "Available",
        libraries.filter((library) => library.source === "available"),
        "Add downloads the library once from the npm registry (registry.npmjs.org) by Kith's own server, not by an agent: the newest release published at least 14 days ago, checked against the integrity hash the registry lists. Kith keeps only the library's browser file; nothing in the package runs.",
      )}
    </Panel>
  );
}

const EMPTY_FORM: LibraryFileForm = {
  replaces: null,
  name: "",
  version: "",
  license: "",
  use: "",
  script: null,
  style: null,
};

/** Settings → Pages → Libraries. */
export function PageLibrariesSettings({ highlight }: { highlight?: string | undefined }) {
  const [libraries, setLibraries] = useState<PageLibraryInfo[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<LibraryFileForm | null>(null);

  const reload = useCallback(async () => {
    try {
      setLibraries(await api.pageLibraries());
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const run = async (key: string, fn: () => Promise<string | null | undefined>) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const said = await fn();
      if (said) setNotice(said);
      await reload();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };

  const actions: PageLibraryActions = {
    toggle: (library, enabled) =>
      void run(library.id, async () => {
        await api.setPageLibraryEnabled(library.id, enabled);
        return null;
      }),
    add: (library) =>
      void run(library.id, async () => {
        const added = await api.downloadPageLibrary(library.id);
        return `${added.name} ${added.version} is added.`;
      }),
    replace: (library) => {
      if (library.source === "file") {
        setForm({ ...EMPTY_FORM, replaces: library, name: library.name, license: library.license });
        return;
      }
      if (!window.confirm(`Download the newest ${library.name} allowed (14 days old or more)?`))
        return;
      void run(library.id, async () => {
        const added = await api.downloadPageLibrary(library.id);
        return added.version === library.version
          ? `${added.name} ${added.version} is the newest version allowed already.`
          : `${added.name} is now ${added.version}. Page versions made before keep ${library.version}.`;
      });
    },
    remove: (library) => {
      if (!window.confirm(`Remove ${library.name}?`)) return;
      void run(library.id, async () =>
        removeNotice(library.name, await api.removePageLibrary(library.id)),
      );
    },
    openFileForm: (replaces) => setForm({ ...EMPTY_FORM, ...(replaces ? { replaces } : {}) }),
    setForm: (patch) => setForm((current) => (current ? { ...current, ...patch } : current)),
    chooseFile: (kind, file) =>
      void run("form", async () => {
        const staged = await api.uploadPageLibraryFile(kind, file);
        setForm((current) =>
          current ? { ...current, [kind]: { ...staged, name: file.name } } : current,
        );
        return null;
      }),
    confirmFile: () => {
      const current = form;
      if (!current?.script) return;
      void run("form", async () => {
        const added = await api.addPageLibraryFromFile({
          name: current.name.trim(),
          version: current.version.trim(),
          script: current.script!.id,
          ...(current.style ? { style: current.style.id } : {}),
          ...(current.license.trim() ? { license: current.license.trim() } : {}),
          ...(current.use.trim() ? { use: current.use.trim() } : {}),
          ...(current.replaces ? { replaces: current.replaces.id } : {}),
        });
        setForm(null);
        return current.replaces
          ? `${added.name} is now ${added.version}. Page versions made before keep ${current.replaces.version}.`
          : `${added.name} ${added.version} is added.`;
      });
    },
    cancelForm: () => setForm(null),
  };

  return (
    <div className="stack">
      <ErrorText error={error} onDismiss={() => setError(null)} />
      <PageLibrariesView
        libraries={libraries}
        highlight={highlight}
        busy={busy}
        notice={notice}
        form={form}
        actions={actions}
      />
    </div>
  );
}
