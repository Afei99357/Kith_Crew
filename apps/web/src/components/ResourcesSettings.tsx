import type { DiskUsage, ExecutionSettings, GpuInfo, ResourceSnapshot } from "@kith/contracts";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api.js";
import type { PageProps } from "../types.js";
import { bytes, EmptyState, ErrorText, Field, formatTime, Panel } from "../ui.js";
import { ringState, swapWarn } from "../usageRing.js";

/** Disk bar colours: the first four projects, then the rest folded, then Kith's own files. */
const PROJECT_COLOURS = ["#3987e5", "#d95926", "#199e70", "#c98500"];
const OTHER_PROJECTS = "#d55181";
const KITH_FILES = "#5d6680";

function UsageRing({
  percent,
  value,
  detail,
  label,
  warnText,
}: {
  percent: number;
  value: string;
  detail: string;
  label: string;
  warnText: string;
}) {
  const r = 46;
  const circumference = 2 * Math.PI * r;
  const { warn } = ringState(percent, 100);
  const length = percent <= 0 ? 0 : Math.max(1, percent) * (circumference / 100);
  return (
    <div className={`usage-ring${warn ? " warn" : ""}`}>
      <svg
        width="120"
        height="120"
        viewBox="0 0 120 120"
        role="img"
        aria-label={`${label}: ${value} ${detail}`}
      >
        <title>{`${label}: ${value} ${detail}`}</title>
        <circle className="usage-ring-track" cx="60" cy="60" r={r} />
        {length > 0 ? (
          <circle
            className="usage-ring-fill"
            cx="60"
            cy="60"
            r={r}
            strokeDasharray={`${length} ${circumference}`}
            transform="rotate(-90 60 60)"
          />
        ) : null}
        <text className="usage-ring-value" x="60" y="60" textAnchor="middle">
          {value}
        </text>
        <text className="usage-ring-detail" x="60" y="77" textAnchor="middle">
          {detail}
        </text>
      </svg>
      <span className="muted small">
        {warn ? <strong className="usage-warn">{warnText}</strong> : label}
      </span>
    </div>
  );
}

const gib = (value: number) => {
  const size = value / 1024 ** 3;
  return size >= 10 ? size.toFixed(1) : size >= 1 ? size.toFixed(1) : size.toFixed(2);
};

function GpuCard({ gpu }: { gpu: GpuInfo }) {
  const hasMemory = gpu.memoryUsedBytes !== null && gpu.memoryTotalBytes !== null;
  const subtitle = [
    "GPU",
    gpu.memoryTotalBytes ? `${bytes(gpu.memoryTotalBytes)} video memory` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Panel title={gpu.name} className="device-card device-card-wide">
      <p className="muted small device-sub">{subtitle}</p>
      <div className="device-rings">
        {gpu.busyPercent !== null ? (
          <UsageRing
            percent={gpu.busyPercent}
            value={`${Math.round(gpu.busyPercent)}%`}
            detail="busy"
            label="Busy"
            warnText="Very busy"
          />
        ) : null}
        {hasMemory ? (
          <UsageRing
            percent={ringState(gpu.memoryUsedBytes!, gpu.memoryTotalBytes!).percent}
            value={`${gib(gpu.memoryUsedBytes!)} GiB`}
            detail={`of ${gib(gpu.memoryTotalBytes!)}`}
            label="Video memory"
            warnText="Video memory nearly full"
          />
        ) : null}
      </div>
      {gpu.note ? <p className="muted small device-note">{noteText(gpu.note)}</p> : null}
    </Panel>
  );
}

function noteText(note: string): string {
  if (note === "no driver") return "No driver loaded: nothing can use this GPU yet.";
  if (note === "usage not available") return "Kith can't read this GPU's usage.";
  if (note === "memory shared with RAM") return "Video memory is shared with RAM.";
  return note;
}

function DiskPanel({
  disk,
  onMeasure,
  measuring,
}: {
  disk: DiskUsage | null;
  onMeasure: () => void;
  measuring: boolean;
}) {
  if (!disk || disk.measuredAt === null)
    return (
      <Panel title="Kith's disk use">
        <EmptyState>Measuring…</EmptyState>
      </Panel>
    );
  const shown = disk.projects.slice(0, PROJECT_COLOURS.length);
  const folded = disk.projects.slice(PROJECT_COLOURS.length);
  const kithBytes = disk.databaseBytes + disk.backups.bytes + disk.otherBytes;
  const segments = [
    ...shown.map((project, index) => ({
      key: project.projectId,
      label: project.name,
      bytes: project.bytes,
      colour: PROJECT_COLOURS[index]!,
    })),
    ...(folded.length
      ? [
          {
            key: "other",
            label: `${folded.length} other project(s)`,
            bytes: folded.reduce((sum, project) => sum + project.bytes, 0),
            colour: OTHER_PROJECTS,
          },
        ]
      : []),
    { key: "kith", label: "Kith's own files", bytes: kithBytes, colour: KITH_FILES },
  ].filter((segment) => segment.bytes > 0);
  const colourOf = (projectId: string) => {
    const index = shown.findIndex((project) => project.projectId === projectId);
    return index >= 0 ? PROJECT_COLOURS[index]! : OTHER_PROJECTS;
  };
  const swatch = (colour: string) => (
    <span className="disk-swatch" style={{ background: colour }} />
  );
  return (
    <Panel
      title="Kith's disk use"
      actions={<span className="muted">{bytes(disk.totalBytes)} in total</span>}
    >
      <p className="muted small">Grey is Kith's own files: the database, its backups and logs.</p>
      <div className="disk-bar" role="img" aria-label="Disk use by project and Kith's own files">
        {segments.map((segment) => (
          <div
            key={segment.key}
            className="disk-bar-segment"
            title={`${segment.label}: ${bytes(segment.bytes)}`}
            style={{ flexGrow: segment.bytes, background: segment.colour }}
          />
        ))}
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>What</th>
            <th>Count</th>
            <th>Size</th>
          </tr>
        </thead>
        <tbody>
          {disk.projects.map((project) => (
            <tr key={project.projectId}>
              <td>
                {swatch(colourOf(project.projectId))}Task folders · <strong>{project.name}</strong>
              </td>
              <td>{project.folders}</td>
              <td>{bytes(project.bytes)}</td>
            </tr>
          ))}
          <tr>
            <td>{swatch(KITH_FILES)}Database</td>
            <td className="muted">—</td>
            <td>{bytes(disk.databaseBytes)}</td>
          </tr>
          <tr>
            <td>{swatch(KITH_FILES)}Database backups</td>
            <td>{disk.backups.count}</td>
            <td>{bytes(disk.backups.bytes)}</td>
          </tr>
          <tr>
            <td>{swatch(KITH_FILES)}Logs and other</td>
            <td className="muted">—</td>
            <td>{bytes(disk.otherBytes)}</td>
          </tr>
        </tbody>
      </table>
      <div className="row spread wrap">
        <p className="muted small">
          Measured {formatTime(disk.measuredAt)}, and every few minutes.
        </p>
        <button type="button" className="ghost small" disabled={measuring} onClick={onMeasure}>
          {measuring ? "Measuring…" : "Measure now"}
        </button>
      </div>
    </Panel>
  );
}

/** Settings → Resources: this machine's CPU, memory and GPUs, Kith's disk use and its limits. */
export function ResourcesSettings({ data }: Pick<PageProps, "data">) {
  const [snapshot, setSnapshot] = useState<ResourceSnapshot | null>(null);
  const [disk, setDisk] = useState<DiskUsage | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState<ExecutionSettings | null>(null);
  const [saved, setSaved] = useState<"idle" | "saving" | "saved">("idle");
  const saveTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    api
      .settings()
      .then(setSettings)
      .catch(() => {});
  }, []);
  const update = (patch: Partial<ExecutionSettings>) => {
    setSettings((current) => (current ? { ...current, ...patch } : current));
    setSaved("idle");
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(async () => {
      setSaved("saving");
      try {
        setSettings(await api.updateSettings(patch));
        setSaved("saved");
      } catch (caught) {
        setError(errorMessage(caught));
        setSaved("idle");
      }
    }, 600);
  };

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const next = await api.resources();
        if (!active) return;
        setSnapshot(next);
      } catch (caught) {
        if (active) setError(errorMessage(caught));
      }
    };
    const loadDisk = async () => {
      try {
        const next = await api.diskUsage();
        if (active) setDisk(next);
      } catch {
        /* the next poll tries again */
      }
    };
    void load();
    void loadDisk();
    const timer = setInterval(load, 2000);
    const diskTimer = setInterval(loadDisk, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
      clearInterval(diskTimer);
    };
  }, []);

  const measureNow = async () => {
    setMeasuring(true);
    try {
      setDisk(await api.diskUsage(true));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setMeasuring(false);
    }
  };

  const swapUsed = snapshot ? snapshot.swapTotalBytes - snapshot.swapFreeBytes : 0;
  return (
    <div className="stack">
      <div>
        <h2>This machine</h2>
        <p className="muted">
          {data.connected ? "Live" : "Disconnected"} ·{" "}
          {snapshot ? formatTime(snapshot.sampledAt) : "loading"}
        </p>
      </div>
      <ErrorText error={error} />
      {!snapshot ? (
        <EmptyState>Waiting for the first sample…</EmptyState>
      ) : (
        <>
          <div className="device-grid">
            <Panel title="CPU" className="device-card">
              <p className="muted small device-sub">{snapshot.cpuCount} cores</p>
              <div className="device-rings">
                <UsageRing
                  percent={snapshot.cpuPercent}
                  value={`${snapshot.cpuPercent.toFixed(1)}%`}
                  detail="busy"
                  label="In use"
                  warnText="Very busy"
                />
              </div>
            </Panel>
            <Panel title="Memory" className="device-card">
              <p className="muted small device-sub">{bytes(snapshot.memoryTotalBytes)}</p>
              <div className="device-rings">
                <UsageRing
                  percent={ringState(snapshot.memoryUsedBytes, snapshot.memoryTotalBytes).percent}
                  value={`${gib(snapshot.memoryUsedBytes)} GiB`}
                  detail={`of ${gib(snapshot.memoryTotalBytes)}`}
                  label="In use"
                  warnText="Nearly full"
                />
              </div>
              {/* macOS makes swap only when it needs it, so none at all is normal there. */}
              <p className={`small device-note ${swapWarn(swapUsed) ? "usage-warn" : "muted"}`}>
                {snapshot.swapTotalBytes > 0
                  ? `Swap ${bytes(swapUsed)} of ${bytes(snapshot.swapTotalBytes)}`
                  : "Swap: none in use"}
                {swapWarn(swapUsed) ? ": memory is running short" : ""}
              </p>
            </Panel>
            {(snapshot.gpus ?? []).map((gpu) => (
              <GpuCard key={gpu.slot} gpu={gpu} />
            ))}
          </div>
          <div className="stat-grid">
            <div className="stat">
              <span>Load average</span>
              <strong>{snapshot.loadAverage.map((value) => value.toFixed(2)).join(" / ")}</strong>
            </div>
            <div className="stat">
              <span>Active tasks</span>
              <strong>{snapshot.activeTasks}</strong>
              <small className="muted">queued {snapshot.queuedTasks}</small>
            </div>
          </div>
        </>
      )}

      <DiskPanel disk={disk} onMeasure={measureNow} measuring={measuring} />

      {settings ? (
        <Panel
          title="Limits"
          actions={
            <span className="muted small autosave-status">
              {saved === "saving" ? "Saving…" : saved === "saved" ? "Saved" : ""}
            </span>
          }
        >
          <div className="grid-2">
            <Field
              label="Task folders to keep per project"
              hint="When a new task folder is made, older finished ones beyond this are removed. A project can set its own number in its Worktrees tab."
            >
              <input
                className="keep-input"
                type="number"
                min={0}
                max={100}
                value={settings.worktreeRetention}
                onChange={(event) =>
                  update({
                    worktreeRetention: Math.min(100, Math.max(0, Number(event.target.value) || 0)),
                  })
                }
              />
            </Field>
            <Field
              label="Memory to keep free (MB)"
              hint={`Kith waits to start new agents while free memory is below this.${
                snapshot ? ` Free now: ${bytes(snapshot.memoryAvailableBytes)}.` : ""
              }`}
            >
              <input
                className="keep-input"
                type="number"
                min={0}
                step={256}
                value={settings.memoryReserveMb}
                onChange={(event) =>
                  update({ memoryReserveMb: Math.max(0, Number(event.target.value) || 0) })
                }
              />
            </Field>
          </div>
          <details className="small limits-details">
            <summary className="muted">What's never removed</summary>
            <p className="muted small">
              Tasks that are running, stopped, need you, or are in review; folders with uncommitted
              changes; and tasks whose results haven't reached your project yet. Removed tasks keep
              their branches, so committed work can still be recovered; branches of merged tasks are
              deleted.
            </p>
          </details>
        </Panel>
      ) : null}

      {snapshot ? (
        <Panel title="Processes">
          {snapshot.processesAvailable === false ? (
            <EmptyState>Kith can list its processes on Linux only.</EmptyState>
          ) : snapshot.processes.length === 0 ? (
            <EmptyState>No Kith or agent processes.</EmptyState>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>PID</th>
                  <th>Name</th>
                  <th>CPU</th>
                  <th>RSS</th>
                  <th>Task</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.processes.map((entry) => (
                  <tr key={entry.pid}>
                    <td>{entry.pid}</td>
                    <td>
                      <code>{entry.name}</code>
                    </td>
                    <td>{entry.cpuPercent}%</td>
                    <td>{bytes(entry.rssBytes)}</td>
                    <td className="muted">{entry.taskId ?? "Kith"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      ) : null}
    </div>
  );
}
