import {
  type Interaction,
  type InteractionResponse,
  PermissionCommandSchema,
} from "@kith/contracts";
import { useState } from "react";
import { CodeSnippet } from "./components/CodeSnippet.js";
import { CommandSuggestion } from "./components/CommandSuggestion.js";
import { SandboxQuestion } from "./components/SandboxQuestion.js";
import { providerChoices, sandboxQuestion } from "./permissions.js";
import { ErrorText, Modal } from "./ui.js";

interface QuestionShape {
  id?: string;
  header?: string;
  question?: string;
  options?: Array<{ label: string; description?: string }>;
}

export function InteractionModal({
  interaction,
  onRespond,
  onClose,
  busy,
  error,
}: {
  interaction: Interaction;
  onRespond: (response: InteractionResponse) => void;
  onClose: () => void;
  busy?: boolean;
  error?: string | null;
}) {
  const questions = Array.isArray(interaction.details.questions)
    ? (interaction.details.questions as QuestionShape[])
    : [];
  const [answers, setAnswers] = useState<string[]>(questions.map(() => ""));
  const command =
    typeof interaction.details.command === "string" ? interaction.details.command : null;
  const suggestion = PermissionCommandSchema.safeParse(interaction.details.permissionCommand).data;
  const patterns = Array.isArray(interaction.details.patterns)
    ? (interaction.details.patterns as string[])
    : [];
  const broad =
    patterns.some((pattern) => pattern.includes("/**") || pattern.includes("*")) ||
    (interaction.resource ?? "").includes("/home");

  if (sandboxQuestion(interaction))
    return (
      <Modal title="Permission requested" onClose={onClose} wide>
        <div className="stack">
          <SandboxQuestion interaction={interaction} busy={busy} onRespond={onRespond} />
          <ErrorText error={error ?? null} />
          <div className="row">
            <button type="button" className="ghost" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </Modal>
    );

  return (
    <Modal
      title={interaction.kind === "permission" ? "Permission requested" : "Agent question"}
      onClose={onClose}
      wide
    >
      <div className="stack">
        <p>{interaction.displaySummary}</p>
        <div className="kv">
          <span>Operation</span>
          <code>{interaction.operation}</code>
          {interaction.resource && interaction.resource !== command ? (
            <>
              <span>Resource</span>
              <code>{interaction.resource}</code>
            </>
          ) : null}
          <span>Task</span>
          <code>{interaction.taskId}</code>
        </div>
        {command && !suggestion ? <CodeSnippet title="Requested command" text={command} /> : null}
        {suggestion ? <CommandSuggestion {...suggestion} /> : null}
        {broad ? (
          <p className="warn-text">
            This request grants broad access. Review the path or command before allowing it.
          </p>
        ) : null}
        {interaction.kind === "question" ? (
          <div className="stack">
            {questions.map((question, index) => (
              <label className="field" key={question.id ?? index}>
                <span>{question.header ?? `Question ${index + 1}`}</span>
                <span className="muted">{question.question}</span>
                <input
                  value={answers[index] ?? ""}
                  onChange={(event) => {
                    const next = [...answers];
                    next[index] = event.target.value;
                    setAnswers(next);
                  }}
                  placeholder={question.options?.map((option) => option.label).join(" / ")}
                />
              </label>
            ))}
          </div>
        ) : null}
        <ErrorText error={error ?? null} />
        <div className="row">
          {interaction.kind === "question" ? (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() =>
                onRespond({ response: "answer", answers: answers.map((answer) => [answer]) })
              }
            >
              Send answer
            </button>
          ) : null}
          {providerChoices(
            interaction.kind === "question"
              ? interaction.allowedResponses.filter((r) => r === "reject")
              : interaction.allowedResponses,
          ).map((choice) => (
            <button
              key={choice.response}
              type="button"
              className={choice.tone === "plain" ? undefined : choice.tone}
              disabled={busy}
              onClick={() =>
                onRespond(
                  choice.response === "reject"
                    ? { response: "reject", message: "Denied in Kith Crew" }
                    : { response: choice.response },
                )
              }
            >
              {choice.label}
            </button>
          ))}
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
