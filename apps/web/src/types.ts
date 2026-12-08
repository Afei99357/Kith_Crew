import type {
  EventEnvelope,
  Interaction,
  NeedItem,
  Project,
  RuntimeInventory,
  RuntimeName,
  Task,
  TaskWorkflow,
} from "@kith/contracts";
import type { TaskFilter } from "./taskFilters.js";

export type ProjectTab =
  | "overview"
  | "tasks"
  | "workflows"
  | "agents"
  | "worktrees"
  | "webhooks"
  | "skills"
  | "settings";

export type View =
  | { name: "dashboard" }
  | { name: "projects" }
  /** `tab` opens that section of the project, e.g. Skills from the New task form. */
  | { name: "project"; id: string; tab?: ProjectTab; provider?: RuntimeName }
  | { name: "tasks"; filters?: TaskFilter[] }
  | { name: "task"; id: string }
  | { name: "pages" }
  /** `request` carries what was typed in the list's "What should Kith make?" box. */
  | { name: "page-new"; projectId?: string; request?: string; resume?: boolean }
  /** `section` opens the page scrolled to that section (a step's "❏ <section>" tag). */
  | { name: "page"; id: string; section?: string }
  | { name: "usage" }
  /** `notice` confirms what just happened, e.g. a workflow created from Linear issues. */
  | { name: "workflows"; id?: string; notice?: string }
  | { name: "skills" }
  /**
   * `provider` opens that provider in Settings → Providers; `library` opens Pages → Libraries
   * with that library highlighted (an agent asked for it).
   */
  | { name: "settings"; provider?: RuntimeName; tab?: "resources" | "pages"; library?: string };

export interface AppData {
  projects: Project[];
  tasks: Task[];
  inventory: RuntimeInventory | null;
  pending: Interaction[];
  /** What waits on the user, by task id: the one source for badges, lists and the Dashboard. */
  needs: Record<string, NeedItem[]>;
  /** Tasks Kith is holding back, with why: e.g. "Waiting for an OpenCode session (…)". */
  held: Record<string, string>;
  workflows: TaskWorkflow[];
  eventsByTask: Map<string, EventEnvelope[]>;
  /** Counts the times the live stream may have missed events (a warning or a reconnect). */
  streamGaps: number;
  recent: EventEnvelope[];
  connected: boolean;
  refresh: () => void;
}

export type Navigate = (view: View) => void;

export interface PageProps {
  data: AppData;
  navigate: Navigate;
}
