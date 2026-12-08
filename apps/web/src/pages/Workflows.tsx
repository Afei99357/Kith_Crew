import { PageHeader } from "../components/PageHeader.js";
import { WorkflowsView } from "../components/WorkflowsPanel.js";
import type { PageProps } from "../types.js";
import { EmptyState, Panel } from "../ui.js";

/** Every project's workflows: what is running, what needs you, and each one when opened. */
export function WorkflowsPage({
  data,
  navigate,
  workflowId,
  notice,
}: PageProps & { workflowId?: string; notice?: string }) {
  return (
    <div className="stack">
      <PageHeader
        title="Workflows"
        subtitle="Run a project's tasks in order: each starts when the tasks before it are done and their results are available"
      />
      {notice ? (
        <p className="created-notice" role="status">
          {notice}
        </p>
      ) : null}
      {data.projects.length === 0 ? (
        <Panel>
          <EmptyState>Add a project first; workflows run a project's tasks.</EmptyState>
        </Panel>
      ) : (
        <WorkflowsView
          workflows={data.workflows}
          projects={data.projects}
          tasks={data.tasks}
          needs={data.needs}
          held={data.held}
          navigate={navigate}
          initialWorkflowId={workflowId}
          refresh={data.refresh}
        />
      )}
    </div>
  );
}
