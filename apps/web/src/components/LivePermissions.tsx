import { PERMISSION_LEVELS, type PermissionLevel, permissionLabel } from "@kith/contracts";
import { useRef, useState } from "react";
import { api, errorMessage } from "../api.js";
import {
  LIVE_PERMISSION_NOTE,
  type PermissionConfirmation,
  permissionConfirmation,
  permissionHint,
  permissionMenuHint,
  permissionNote,
  type TaskPlace,
} from "../permissions.js";
import { ErrorText, Modal } from "../ui.js";

/** Asks before a running task's permissions loosen: light for Auto-approve, strong for Full access. */
export function PermissionChangeDialog({
  confirmation,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  confirmation: PermissionConfirmation;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const strong = confirmation.strength === "strong";
  return (
    <Modal title={confirmation.title} onClose={onCancel} dismissible>
      <div className="stack permission-change">
        {confirmation.text ? <p>{confirmation.text}</p> : null}
        {strong ? (
          <div className="permission-change-warning" role="alert">
            {confirmation.warning.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        ) : null}
        <p className="muted small">{confirmation.running}</p>
        <ErrorText error={error} />
        <div className="row permission-change-actions">
          <button type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className={strong ? "danger-fill" : "primary"}
            onClick={onConfirm}
            disabled={busy}
          >
            {confirmation.confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * Changing a running task's permission level, as the header's Permissions menu or the Settings
 * tab's Permissions card. Both ask the same questions and make the same call.
 */
export function LivePermissions({
  taskId,
  level,
  place,
  variant,
  onChanged,
}: {
  taskId: string;
  level: PermissionLevel;
  place: TaskPlace;
  variant: "menu" | "field";
  onChanged: () => void | Promise<void>;
}) {
  const [confirming, setConfirming] = useState<{
    to: PermissionLevel;
    confirmation: PermissionConfirmation;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const menu = useRef<HTMLDetailsElement>(null);

  const apply = async (to: PermissionLevel) => {
    setBusy(true);
    setError(null);
    try {
      await api.changeLeadPermission(taskId, to);
      setConfirming(null);
      await onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  const choose = (to: PermissionLevel) => {
    menu.current?.removeAttribute("open");
    if (to === level) return;
    const confirmation = permissionConfirmation(level, to, place);
    if (confirmation) setConfirming({ to, confirmation });
    else void apply(to);
  };
  const dialog = confirming ? (
    <PermissionChangeDialog
      confirmation={confirming.confirmation}
      busy={busy}
      error={error}
      onConfirm={() => void apply(confirming.to)}
      onCancel={() => setConfirming(null)}
    />
  ) : null;

  if (variant === "menu")
    return (
      <>
        <details className="menu permission-menu" ref={menu} data-dropdown>
          <summary
            className={`permission-badge ${level}`}
            title={permissionHint[level]}
            aria-label={`Permissions: ${permissionLabel[level]}. Change`}
          >
            Permissions: {permissionLabel[level]} ▾
          </summary>
          <div className="menu-panel permission-menu-panel" role="menu">
            {PERMISSION_LEVELS.map((option) => (
              <button
                key={option}
                type="button"
                role="menuitemradio"
                aria-checked={option === level}
                className={option === level ? "current" : ""}
                disabled={busy}
                onClick={() => choose(option)}
              >
                <strong>
                  {option === level ? "✓ " : ""}
                  {permissionLabel[option]}
                </strong>
                <span className="muted small">{permissionMenuHint(option, place)}</span>
              </button>
            ))}
            <p className="permission-menu-note muted small">{LIVE_PERMISSION_NOTE}</p>
          </div>
        </details>
        {error && !confirming ? <ErrorText error={error} onDismiss={() => setError(null)} /> : null}
        {dialog}
      </>
    );

  return (
    <fieldset
      className={`field field-group exec-permission${level === "full" ? " danger" : ""}`}
      aria-label="Permissions"
    >
      <span>
        <strong>Permissions</strong>
        <span className="permission-live-tag small">can change while running</span>
      </span>
      <div className="segmented">
        {PERMISSION_LEVELS.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === level}
            className={option === level ? "active" : ""}
            disabled={busy}
            onClick={() => choose(option)}
          >
            {permissionLabel[option]}
          </button>
        ))}
      </div>
      <small className="muted">{permissionHint[level]}</small>
      <small className={level === "full" ? "warn-text" : "muted"}>{permissionNote(level)}</small>
      {error && !confirming ? <ErrorText error={error} onDismiss={() => setError(null)} /> : null}
      {dialog}
    </fieldset>
  );
}
