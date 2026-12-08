import { builtInKind, type Skill, type SkillDetail, type SkillRole } from "@kith/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../api.js";
import { PageHeader } from "../components/PageHeader.js";
import { DirectoryPicker } from "../DirectoryPicker.js";
import { SkillEditor, type SkillFormValue, SkillImporter } from "../SkillEditor.js";
import type { PageProps } from "../types.js";
import { EmptyState, ErrorText, Panel } from "../ui.js";

export function SkillsPage({ data }: PageProps) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [blocked, setBlocked] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<SkillDetail | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (search = query) => {
      try {
        const list = await api.skills(search);
        setSkills(list.skills);
        setBlocked(list.blockedBuiltIns ?? []);
        setError(null);
      } catch (caught) {
        setError(errorMessage(caught));
      }
    },
    [query],
  );

  useEffect(() => {
    void load(query);
  }, [load, query]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const save = async (value: SkillFormValue) => {
    if (editing) await api.updateSkill(editing.id, value);
    else await api.createSkill(value);
    setEditing(null);
    setCreateOpen(false);
    await load();
    data.refresh();
  };

  return (
    <div className="stack">
      <PageHeader
        title="Skills"
        subtitle="Global skill packages managed by Kith and available to every project."
        actions={
          <>
            <button type="button" className="ghost" onClick={() => setImportOpen(true)}>
              Import
            </button>
            <button type="button" className="primary" onClick={() => setCreateOpen(true)}>
              New skill
            </button>
          </>
        }
      />
      <Panel>
        <div className="row">
          <input
            placeholder="Search by name or description…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="button" className="ghost" onClick={() => void load()} disabled={busy}>
            Refresh
          </button>
        </div>
        <ErrorText error={error} />
        <BlockedBuiltInsNotice names={blocked} />
        {skills.length === 0 ? (
          <EmptyState>No global skills. Create one or import an existing skill folder.</EmptyState>
        ) : (
          <SkillsTable
            skills={skills}
            busy={busy}
            onEdit={(skill) => run(async () => setEditing(await api.getSkill(skill.id)))}
            onDuplicate={(skill) =>
              run(async () => {
                const copy = await api.duplicateSkill(skill.id);
                await load();
                setEditing(await api.getSkill(copy.id));
              })
            }
            onDelete={(skill) => {
              if (
                !window.confirm(
                  `Delete global skill "${skill.name}"? Existing task snapshots are kept.`,
                )
              )
                return;
              void run(async () => {
                await api.deleteSkill(skill.id);
                await load();
              });
            }}
          />
        )}
      </Panel>

      {createOpen ? (
        <SkillEditor title="New global skill" onSave={save} onClose={() => setCreateOpen(false)} />
      ) : null}
      {editing ? (
        <SkillEditor
          title={`Edit ${editing.name}`}
          initial={editing}
          onSave={save}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {importOpen ? (
        <SkillImporter
          title="Import global skill"
          onBrowse={() => setBrowseOpen(true)}
          onImport={async (path) => {
            await api.importSkill(path);
            setImportOpen(false);
            await load();
          }}
          onClose={() => setImportOpen(false)}
        />
      ) : null}
      {browseOpen ? (
        <DirectoryPicker
          title="Choose a skill folder"
          selectLabel="Use this folder"
          onSelect={(path) => {
            setBrowseOpen(false);
            void api
              .importSkill(path)
              .then(async () => {
                setImportOpen(false);
                await load();
              })
              .catch((caught) => setError(errorMessage(caught)));
          }}
          onClose={() => setBrowseOpen(false)}
        />
      ) : null}
    </div>
  );
}

/** What marks a built-in skill: it comes with Kith and is ticked for new pages. */
export const BUILT_IN_BADGE = "Built-in · Pages: on by default";
/** A built-in skill the project unticked for its new pages. */
export const BUILT_IN_OFF_BADGE = "Built-in · Pages: off in this project";

/** A built-in task skill: it comes with Kith and is preselected for new tasks. */
export const BUILT_IN_TASK_BADGE = "Built-in · Tasks: on by default";
/** A built-in task skill the project unticked for its new tasks. */
export const BUILT_IN_TASK_OFF_BADGE = "Built-in · Tasks: off in this project";

const ROLE_ORDER: SkillRole[] = ["lead", "worker", "helper"];

/** "Every role", or the roles a skill is for in lead, worker, helper order ("Lead, worker"). */
export function rolesLabel(roles: SkillRole[] | null | undefined): string {
  if (!roles || roles.length === 0) return "Every role";
  const names = ROLE_ORDER.filter((role) => roles.includes(role));
  const text = names.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** One line naming built-in skills kept out by the user's own skill of the same name. */
export function BlockedBuiltInsNotice({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <p className="muted small" role="status">
      Kith’s built-in {names.length === 1 ? "skill" : "skills"}{" "}
      {names.map((name, i) => (
        <span key={name}>
          {i > 0 ? ", " : ""}
          <code>{name}</code>
        </span>
      ))}{" "}
      {names.length === 1 ? "is" : "are"} not in use: your own skill has that name. Rename or delete
      yours to get Kith’s.
    </p>
  );
}

/**
 * The skills ticked for new pages: the project's own list when it has one, else the built-in
 * page skills (also for a page with no project). The built-in task skills are never among them.
 */
export function pageDefaultIds(stored: string[] | null | undefined, skills: Skill[]): string[] {
  return (
    stored ?? skills.filter((skill) => builtInKind(skill) === "pages").map((skill) => skill.id)
  );
}

/**
 * The global skills. A built-in skill is not edited in place: it offers Duplicate to edit, which
 * makes the user's copy and opens it.
 */
export function SkillsTable({
  skills,
  busy,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  skills: Skill[];
  busy: boolean;
  onEdit: (skill: Skill) => void;
  onDuplicate: (skill: Skill) => void;
  onDelete: (skill: Skill) => void;
}) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Description</th>
          <th>Updated</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {skills.map((skill) => (
          <tr key={skill.id}>
            <td>
              <code>{skill.name}</code>
              {skill.builtIn ? (
                <div>
                  <span className="badge badge-info">
                    {builtInKind(skill) === "tasks" ? BUILT_IN_TASK_BADGE : BUILT_IN_BADGE}
                  </span>
                </div>
              ) : null}
              <div className="muted small">{rolesLabel(skill.roles)}</div>
            </td>
            <td>{skill.description}</td>
            <td className="muted small">{new Date(skill.updatedAt).toLocaleString()}</td>
            <td>
              <div className="row end">
                {skill.builtIn ? (
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => onDuplicate(skill)}
                  >
                    Duplicate to edit
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => onEdit(skill)}
                  >
                    Edit
                  </button>
                )}
                <button
                  type="button"
                  className="danger ghost"
                  disabled={busy}
                  onClick={() => onDelete(skill)}
                >
                  Delete
                </button>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
