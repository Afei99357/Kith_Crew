import {
  type Interaction,
  type InteractionResponse,
  PermissionCommandSchema,
} from "@kith/contracts";
import { responseChoices, sandboxQuestion } from "../permissions.js";
import { CommandSuggestion } from "./CommandSuggestion.js";

/** The box for a sandbox website or folder question: plain wording and the allowed answers. */
export function SandboxQuestion({
  interaction,
  busy,
  onRespond,
  answerable = true,
}: {
  /** A task's interaction, or a page's question (the same shape, without a task). */
  interaction: Pick<
    Interaction,
    "kind" | "operation" | "resource" | "details" | "allowedResponses"
  >;
  busy?: boolean;
  onRespond: (response: InteractionResponse) => void;
  answerable?: boolean;
}) {
  const info = sandboxQuestion(interaction);
  if (!info) return null;
  const command = PermissionCommandSchema.safeParse(interaction.details.permissionCommand).data;
  return (
    <div className="sandbox-question stack">
      <p>
        {info.lead} {info.subjects.length === 1 ? <strong>{info.subjects[0]}</strong> : null}
        {info.tail ? ` ${info.tail}` : ""}
      </p>
      {info.subjects.length > 1 || info.kind === "folder" ? (
        <ul className="sandbox-folders">
          {info.subjects.map((folder) => (
            <li key={folder}>
              <code>{folder}</code>
            </li>
          ))}
        </ul>
      ) : null}
      {command ? <CommandSuggestion {...command} /> : null}
      {answerable ? (
        <div className="row wrap">
          {responseChoices(
            interaction.allowedResponses,
            interaction.details.internet === true,
            interaction.details.page === true,
          ).map((choice) => (
            <button
              key={choice.response}
              type="button"
              className={
                (interaction.details.internet === true
                  ? choice.response === "task"
                  : choice.response === "once") ||
                (choice.response === "task" && !interaction.allowedResponses.includes("once"))
                  ? "primary"
                  : choice.response === "deny" || choice.response === "always_deny"
                    ? "danger"
                    : ""
              }
              disabled={busy}
              onClick={() => onRespond({ response: choice.response })}
            >
              {choice.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
