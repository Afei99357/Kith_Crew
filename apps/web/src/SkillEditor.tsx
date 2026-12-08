import type { SkillDetail, SkillRole } from "@kith/contracts";
import { useState } from "react";
import { errorMessage } from "./api.js";
import { ErrorText, Field, Modal } from "./ui.js";

export interface SkillFormValue {
  name: string;
  description: string;
  body: string;
  /** The roles it is for; null: every role. */
  roles: SkillRole[] | null;
}

const ROLES: { role: SkillRole; label: string }[] = [
  { role: "lead", label: "Lead" },
  { role: "worker", label: "Worker" },
  { role: "helper", label: "Helper" },
];

export function SkillEditor({
  title,
  initial,
  onSave,
  onClose,
}: {
  title: string;
  initial?: SkillDetail | null;
  onSave: (value: SkillFormValue) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [body, setBody] = useState(initial?.body ?? "");
  const [roles, setRoles] = useState<SkillRole[]>(initial?.roles ?? ROLES.map((r) => r.role));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (roles.length === 0) {
      setError("Choose at least one role.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave({
        name: name.trim(),
        description: description.trim(),
        body: body.trim(),
        roles: roles.length === ROLES.length ? null : roles,
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={title} onClose={onClose} wide>
      <div className="stack">
        <Field label="Name" hint="Lowercase kebab-case, e.g. python-testing.">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="python-testing"
          />
        </Field>
        <Field label="Description">
          <input
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Guidelines for implementing and testing Python code."
          />
        </Field>
        <Field label="Instructions (Markdown)">
          <textarea
            rows={12}
            className="mono"
            value={body}
            onChange={(event) => setBody(event.target.value)}
            placeholder={"# Python Testing\n\n- Prefer pytest.\n- Do not weaken tests."}
          />
        </Field>
        <Field
          label="Used by"
          group
          hint="Which agents get this skill: the lead, the workers, the helpers. All three means every role."
        >
          <div className="row">
            {ROLES.map(({ role, label }) => (
              <label key={role} className="checkbox">
                <input
                  type="checkbox"
                  checked={roles.includes(role)}
                  onChange={(event) =>
                    setRoles(
                      ROLES.map((r) => r.role).filter((r) =>
                        r === role ? event.target.checked : roles.includes(r),
                      ),
                    )
                  }
                />
                {label}
              </label>
            ))}
          </div>
        </Field>
        <ErrorText error={error} />
        <div className="row end">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={busy} onClick={submit}>
            {busy ? "Saving…" : "Save skill"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function SkillImporter({
  title,
  onImport,
  onClose,
  onBrowse,
}: {
  title: string;
  onImport: (path: string) => Promise<void>;
  onClose: () => void;
  onBrowse: () => void;
}) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <Modal title={title} onClose={onClose} wide>
      <div className="stack">
        <Field
          label="Skill folder or SKILL.md path"
          hint="Absolute host path. The folder may include references/ or other supporting files."
        >
          <div className="row">
            <input
              value={path}
              onChange={(event) => setPath(event.target.value)}
              placeholder="/home/me/skills/python-testing"
              spellCheck={false}
            />
            <button type="button" className="ghost" onClick={onBrowse}>
              Browse…
            </button>
          </div>
        </Field>
        <ErrorText error={error} />
        <div className="row end">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !path.trim()}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await onImport(path.trim());
              } catch (caught) {
                setError(errorMessage(caught));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Importing…" : "Import skill"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
