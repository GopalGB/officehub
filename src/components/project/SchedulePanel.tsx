import type { ReactNode } from "react";
import { HelpTip } from "@/components/ui/help-tip";
import { HealthBadge } from "@/components/project/HealthBadge";
import {
  ScheduleGantt,
  type GanttRow,
  type GanttState,
} from "@/components/project/ScheduleGantt";
import { toGanttRow, ganttRange } from "@/lib/gantt";
import {
  reasonLabel,
  STATE_LABEL,
  dayKey,
  daysBetween,
  projectHealth,
} from "@/lib/schedule-metrics";
import type { ScheduleRow } from "@/lib/schedule-data";
import type { FiscalConfig } from "@/lib/fiscal";
import { localToday } from "@/lib/fiscal";
import { formatDate, formatDateTime } from "@/lib/utils";

type Change = {
  id: string;
  field: string;
  fromDate: Date | null;
  toDate: Date | null;
  reasonCategory: string | null;
  note: string | null;
  source: string;
  authorName: string;
  createdAt: Date;
  enhancementId: string | null;
};

const SHOWN_CHANGES = 3;

/** Simple state for rows that have no change history of their own. */
function itemState(
  done: boolean,
  end: Date | null,
  today: Date,
  lateDone = false,
): GanttState {
  if (done) return lateDone ? "DONE_LATE" : "DONE_ON_TIME";
  if (end && dayKey(end)! < dayKey(today)!) return "OVERDUE";
  return end ? "ON_PLAN" : "UNSCHEDULED";
}

/** The project's one timeline: is it late, by how much, why, and what else
 * (enhancements, linked projects, milestones) extends delivery. */
export function SchedulePanel({
  row,
  changes,
  configs,
  linked = [],
  milestones = [],
  stageProgress,
  controls,
}: {
  row: ScheduleRow;
  changes: Change[];
  configs: FiscalConfig[];
  linked?: {
    id: string;
    title: string;
    status: string;
    startDate: Date | null;
    targetDate: Date | null;
    actualEndDate: Date | null;
  }[];
  milestones?: {
    id: string;
    title: string;
    dueDate: Date | null;
    completed: boolean;
  }[];
  stageProgress?: { done: number; total: number };
  controls?: ReactNode;
}) {
  const s = row.summary;
  const today = localToday();
  const health = projectHealth({ status: row.status, summary: s, today });
  const projectRow = toGanttRow({ ...row, title: "Original delivery" });
  projectRow.href = undefined;
  projectRow.subtitle = undefined;

  const enhancementRows: GanttRow[] = row.enhancements
    .filter(
      (e) =>
        e.status !== "REJECTED" &&
        (e.targetDate || e.startDate || e.completedAt),
    )
    .map((e) => {
      const end = e.completedAt ?? e.targetDate;
      const firstMove = changes.find(
        (c) => c.enhancementId === e.id && c.field === "TARGET" && c.fromDate,
      );
      const baseline = firstMove?.fromDate ?? e.targetDate;
      const slip =
        baseline && e.targetDate ? daysBetween(baseline, e.targetDate) : 0;
      const done = e.status === "DONE";
      let state = itemState(
        done,
        e.targetDate,
        today,
        !!(e.completedAt && e.targetDate && e.completedAt > e.targetDate),
      );
      if (state === "ON_PLAN" && slip > 0) state = "SLIPPED";
      return {
        id: e.id,
        title: e.title,
        href: `?tab=enhancements#enhancement-${e.id}`,
        subtitle: "Enhancement",
        start: dayKey(e.startDate),
        end: dayKey(end),
        baseline: dayKey(baseline),
        extensionEnd: null,
        state,
        stateLabel: STATE_LABEL[state],
        slipDays: slip,
        extensionDays: 0,
        reschedules: changes.filter(
          (c) => c.enhancementId === e.id && c.field === "TARGET" && c.fromDate,
        ).length,
      };
    });

  const linkedRows: GanttRow[] = linked
    .filter((p) => p.status !== "ARCHIVED")
    .map((p) => {
      const done = p.status === "COMPLETED";
      const end = done ? (p.actualEndDate ?? p.targetDate) : p.targetDate;
      const state = itemState(
        done,
        p.targetDate,
        today,
        !!(
          done &&
          p.actualEndDate &&
          p.targetDate &&
          p.actualEndDate > p.targetDate
        ),
      );
      return {
        id: p.id,
        title: p.title,
        href: `/dashboard/projects/${p.id}`,
        subtitle: "Linked project",
        start: dayKey(p.startDate),
        end: dayKey(end),
        baseline: null,
        extensionEnd: null,
        state,
        stateLabel: STATE_LABEL[state],
        slipDays: 0,
        extensionDays: 0,
        reschedules: 0,
      };
    });

  const milestoneRows: GanttRow[] = milestones
    .filter((m) => m.dueDate)
    .map((m) => {
      const state = itemState(m.completed, m.dueDate, today);
      return {
        id: m.id,
        title: m.title,
        subtitle: "Milestone",
        start: null,
        end: dayKey(m.dueDate),
        baseline: null,
        extensionEnd: null,
        state,
        stateLabel: m.completed ? "Done" : STATE_LABEL[state],
        slipDays: 0,
        extensionDays: 0,
        reschedules: 0,
      };
    });

  const rows = [
    projectRow,
    ...enhancementRows,
    ...linkedRows,
    ...milestoneRows,
  ];
  const range = ganttRange(rows, today, configs);
  const moves = changes.filter((c) => c.fromDate || c.field === "TARGET");
  const names = Object.fromEntries(
    row.enhancements.map((e) => [e.id, e.title]),
  );

  // One readable line instead of a wall of tiles.
  const facts: ReactNode[] = [];
  if (s.completedAt)
    facts.push(
      <span key="done">
        Delivered{" "}
        <strong className="text-slate-900">{formatDate(s.completedAt)}</strong>
        {s.lateVsTarget
          ? ` (${s.lateVsTarget > 0 ? `${s.lateVsTarget}d late` : `${-s.lateVsTarget}d early`})`
          : ""}
      </span>,
    );
  else if (s.currentTarget)
    facts.push(
      <span key="target">
        Target{" "}
        <strong className="text-slate-900">
          {formatDate(s.currentTarget)}
        </strong>
      </span>,
    );
  else facts.push(<span key="none">No target date yet</span>);
  if (s.slipDays !== 0 && s.baselineTarget)
    facts.push(
      <span key="base">
        originally {formatDate(s.baselineTarget)} ({s.slipDays > 0 ? "+" : ""}
        {s.slipDays}d)
      </span>,
    );
  if (s.reschedules)
    facts.push(<span key="res">rescheduled {s.reschedules}×</span>);
  if (s.enhancementExtensionDays)
    facts.push(
      <span key="enh">
        with enhancements {formatDate(s.deliveryWithEnhancements)} (+
        {s.enhancementExtensionDays}d)
      </span>,
    );
  if (stageProgress && stageProgress.total > 1)
    facts.push(
      <span key="stages">
        {stageProgress.done} of {stageProgress.total} stages done
      </span>,
    );

  const changeItem = (c: Change) => {
    const delta =
      c.fromDate && c.toDate ? daysBetween(c.fromDate, c.toDate) : null;
    return (
      <li
        key={c.id}
        className="border-l-2 pl-3 text-xs"
        style={{ borderLeftColor: delta && delta > 0 ? "#f18a59" : "#cbd5e1" }}
      >
        <p className="text-slate-900">
          <span className="font-medium">
            {c.enhancementId
              ? `“${names[c.enhancementId] ?? "Removed change"}”`
              : "Project"}{" "}
            {c.field === "TARGET" ? "target" : "start"}
          </span>{" "}
          {c.fromDate ? `${formatDate(c.fromDate)} → ` : "set to "}
          {c.toDate ? formatDate(c.toDate) : "removed"}
          {delta ? (
            <span className="text-slate-500">
              {" "}
              ({delta > 0 ? "+" : ""}
              {delta}d)
            </span>
          ) : null}
        </p>
        {c.fromDate && (
          <p className="mt-0.5 text-slate-700">
            {reasonLabel(c.reasonCategory)}
            {c.note ? (
              <span className="text-slate-500"> — {c.note}</span>
            ) : null}
          </p>
        )}
        <p className="mt-0.5 text-[11px] text-slate-500">
          {c.authorName} · {formatDateTime(c.createdAt)}
        </p>
      </li>
    );
  };

  return (
    <section id="schedule" className="surface min-w-0 space-y-4 scroll-mt-24">
      <div className="space-y-2">
        <h2 className="section-title flex items-center gap-2">
          Timeline
          <HelpTip>
            Blue is the plan, orange is time added beyond the original target,
            red is time past the target while still open. The dashed diamond
            marks the original target; hatching shows how far enhancements
            extend delivery.
          </HelpTip>
        </h2>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600">
          <HealthBadge health={health} />
          {facts}
        </div>
      </div>
      {rows.some((r) => r.start || r.end) ? (
        <ScheduleGantt
          rows={rows}
          min={range.min}
          max={range.max}
          ticks={range.ticks}
          today={dayKey(today)!}
          labelWidth={180}
        />
      ) : (
        <p className="rounded-lg bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">
          Add a start and target date to see the timeline.
        </p>
      )}
      {controls}
      {moves.length > 0 && (
        <div className="space-y-2 border-t border-slate-100 pt-4">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Why dates moved
          </h3>
          <ol className="space-y-3">
            {moves.slice(0, SHOWN_CHANGES).map(changeItem)}
          </ol>
          {moves.length > SHOWN_CHANGES && (
            <details className="group">
              <summary className="cursor-pointer text-xs text-brand-link">
                Show all {moves.length} date changes
              </summary>
              <ol className="mt-3 space-y-3">
                {moves.slice(SHOWN_CHANGES).map(changeItem)}
              </ol>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
