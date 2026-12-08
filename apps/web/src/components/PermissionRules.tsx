import type { PermissionRule, PermissionRuleKey } from "@kith/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "../api.js";
import { ErrorText } from "../ui.js";
import { UiIcon } from "./Icons.js";

const KIND_LABEL: Record<PermissionRule["kind"], string> = {
  site: "Website",
  folder: "Folder",
  file: "Secret file",
};

/** Where a list of saved rules is read and changed: a project's, or Settings → Pages'. */
export interface RuleSource {
  load(): Promise<PermissionRule[]>;
  add(rule: PermissionRule): Promise<PermissionRule[]>;
  remove(key: PermissionRuleKey): Promise<PermissionRule[]>;
}

/** Project settings: the saved "Always…" answers for websites and folders, with remove and add. */
export function PermissionRules({ projectId }: { projectId: string }) {
  const source = useMemo<RuleSource>(
    () => ({
      load: () => api.permissionRules(projectId),
      add: (rule) => api.addPermissionRule(projectId, rule),
      remove: (key) => api.removePermissionRule(projectId, key),
    }),
    [projectId],
  );
  return (
    <RuleList
      source={source}
      title="Permission rules"
      intro={
        'Rules for websites, folders, and secret files. Saved when you answer "Always for this project" or "Always deny".'
      }
      kinds={["site", "folder"]}
    />
  );
}

/** Settings → Pages: the "Always" answers of pages with no project, websites or folders. */
export function PageRules({ kind }: { kind: "site" | "folder" }) {
  const source = useMemo<RuleSource>(() => {
    const only = (rules: PermissionRule[]) => rules.filter((rule) => rule.kind === kind);
    return {
      load: () => api.pageRules().then(only),
      add: (rule) => api.addPageRule(rule).then(only),
      remove: (key) => api.removePageRule(key).then(only),
    };
  }, [kind]);
  return (
    <RuleList
      source={source}
      title={
        kind === "site" ? "Websites for pages with no project" : "Folders for pages with no project"
      }
      intro={
        kind === "site"
          ? 'Saved when you answer "Allow always" or "Deny always" about a website on a page with no project. A page with a project keeps them in its project\'s settings.'
          : 'Folders the agents of pages with no project may read (never write), or are refused. Saved when you answer "Allow always" or "Deny always" about a folder.'
      }
      kinds={[kind]}
    />
  );
}

/** A list of saved rules, each with Remove, and a form to add one of `kinds`. */
export function RuleList({
  source,
  title,
  intro,
  kinds,
}: {
  source: RuleSource;
  title: string;
  intro: string;
  kinds: ReadonlyArray<"site" | "folder">;
}) {
  const [rules, setRules] = useState<PermissionRule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<PermissionRule["kind"]>(kinds[0] ?? "site");
  const [value, setValue] = useState("");
  const [action, setAction] = useState<PermissionRule["action"]>("allow");
  const [busy, setBusy] = useState(false);

  const act = useCallback(async (fn: () => Promise<PermissionRule[]>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      setRules(await fn());
      return true;
    } catch (caught) {
      setError(errorMessage(caught));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void act(() => source.load());
  }, [source, act]);

  return (
    <section className="settings-card">
      <div className="settings-card-head">
        <UiIcon name="key" size={22} />
        <h3>{title}</h3>
      </div>
      <p className="muted small">{intro}</p>
      {rules === null ? (
        <p className="muted small">Loading…</p>
      ) : rules.length === 0 ? (
        <p className="muted small">No saved rules yet.</p>
      ) : (
        <ul className="permission-rule-list">
          {rules.map((rule) => (
            <li key={`${rule.kind}:${rule.value}`} className="permission-rule">
              <span className={`badge ${rule.action === "allow" ? "badge-ok" : "badge-warn"}`}>
                {rule.action === "allow" ? "Allow" : "Deny"}
              </span>
              <span className="muted small">
                {KIND_LABEL[rule.kind]}
                {rule.access === "read" ? " (read only)" : ""}
              </span>
              <code>{rule.value}</code>
              <button
                type="button"
                className="ghost small"
                disabled={busy}
                onClick={() =>
                  void act(() => source.remove({ kind: rule.kind, value: rule.value }))
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="permission-rule-form row wrap"
        onSubmit={(event) => {
          event.preventDefault();
          void act(() => source.add({ kind, value: value.trim(), action })).then((ok) => {
            if (ok) setValue("");
          });
        }}
      >
        {kinds.length > 1 ? (
          <select
            aria-label="Rule type"
            value={kind}
            onChange={(event) => setKind(event.target.value as PermissionRule["kind"])}
          >
            {kinds.map((entry) => (
              <option key={entry} value={entry}>
                {KIND_LABEL[entry]}
              </option>
            ))}
          </select>
        ) : null}
        <input
          aria-label="Website or folder"
          value={value}
          placeholder={
            kind === "site"
              ? "pypi.org or *.example.com"
              : kind === "file"
                ? ".env"
                : "/path/to/folder"
          }
          onChange={(event) => setValue(event.target.value)}
        />
        <select
          aria-label="Allow or deny"
          value={action}
          onChange={(event) => setAction(event.target.value as PermissionRule["action"])}
        >
          <option value="allow">Allow</option>
          <option value="deny">Deny</option>
        </select>
        <button type="submit" disabled={busy || !value.trim()}>
          Add rule
        </button>
      </form>
      <ErrorText error={error} />
    </section>
  );
}
