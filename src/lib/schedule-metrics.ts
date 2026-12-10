import { z } from "zod";
import { localToday } from "@/lib/fiscal";

/** Why a delivery date moved. Kept short so managers can compare across projects. */
export const SCHEDULE_REASONS = [
  { value: "SCOPE", label: "Scope change / new requirement" },
  { value: "ENHANCEMENT", label: "Enhancement added" },
  { value: "DEPENDENCY", label: "Waiting on data or another team" },
  { value: "RESOURCE", label: "People unavailable / leave" },
  { value: "PRIORITY", label: "Priority changed" },
  { value: "REQUIREMENT", label: "Requirement unclear" },
  { value: "TECHNICAL", label: "Technical issue" },
  { value: "EARLIER", label: "Finishing earlier than planned" },
  { value: "OTHER", label: "Other" },
] as const;
export const ScheduleReasonEnum = z.enum([
  "SCOPE",
  "ENHANCEMENT",
  "DEPENDENCY",
  "RESOURCE",
  "PRIORITY",
  "REQUIREMENT",
  "TECHNICAL",
  "EARLIER",
  "OTHER",
]);
export type ScheduleReason = z.infer<typeof ScheduleReasonEnum>;

export function reasonLabel(value: string | null | undefined) {
  if (!value) return "Reason not recorded";
  return SCHEDULE_REASONS.find((r) => r.value === value)?.label ?? value;
}

/** Calendar-day key: dates are stored at UTC midnight. */
export function dayKey(date: Date | string | null | undefined) {
  if (!date) return null;
  const d = new Date(date);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

export function daysBetween(from: Date | string, to: Date | string) {
  return Math.round((Date.parse(dayKey(to)!) - Date.parse(dayKey(from)!)) / 86_400_000);
}

export type ChangeRow = {
  field: string;
  fromDate: Date | null;
  toDate: Date | null;
  enhancementId: string | null;
  createdAt: Date;
};

export type ScheduleSummary = {
  baselineTarget: Date | null;
  currentTarget: Date | null;
  slipDays: number;
  reschedules: number;
  completedAt: Date | null;
  lateVsBaseline: number | null;
  lateVsTarget: number | null;
  deliveryWithEnhancements: Date | null;
  enhancementExtensionDays: number;
  /** Days past the current target while not delivered (0 when not overdue). */
  overdueDays: number;
  state: "UNSCHEDULED" | "ON_PLAN" | "SLIPPED" | "PULLED_IN" | "OVERDUE" | "DONE_ON_TIME" | "DONE_LATE";
};

/**
 * Baseline = the first target the project ever had (the "from" of its first
 * target change, or the current target if it never moved). Enhancements never
 * rewrite the original delivery; they are reported as an extension beyond it.
 */
export function scheduleSummary(input: {
  targetDate: Date | null;
  actualEndDate: Date | null;
  status: string;
  changes: ChangeRow[];
  enhancements: { targetDate: Date | null; completedAt: Date | null; status: string }[];
  today?: Date;
}): ScheduleSummary {
  const today = input.today ?? localToday();
  const projectTargetChanges = input.changes
    .filter((c) => c.field === "TARGET" && !c.enhancementId)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const firstSet = projectTargetChanges.find((c) => c.fromDate);
  const baselineTarget = firstSet?.fromDate ?? input.targetDate ?? projectTargetChanges.find((c) => c.toDate)?.toDate ?? null;
  const currentTarget = input.targetDate;
  const reschedules = projectTargetChanges.filter((c) => c.fromDate && dayKey(c.fromDate) !== dayKey(c.toDate)).length;
  const slipDays = baselineTarget && currentTarget ? daysBetween(baselineTarget, currentTarget) : 0;
  const done = input.status === "COMPLETED";
  const completedAt = done ? input.actualEndDate : null;
  const lateVsBaseline = completedAt && baselineTarget ? daysBetween(baselineTarget, completedAt) : null;
  const lateVsTarget = completedAt && currentTarget ? daysBetween(currentTarget, completedAt) : null;

  const projectEnd = completedAt ?? currentTarget;
  const enhancementEnds = input.enhancements
    .filter((e) => e.status !== "REJECTED")
    .map((e) => e.completedAt ?? e.targetDate)
    .filter((d): d is Date => !!d);
  const latest = [projectEnd, ...enhancementEnds]
    .filter((d): d is Date => !!d)
    .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  const enhancementExtensionDays = latest && projectEnd ? Math.max(0, daysBetween(projectEnd, latest)) : 0;

  // A passed target that is not delivered is the most urgent state, whether or
  // not the date was ever moved; archived work is closed, not overdue.
  const open = !done && input.status !== "ARCHIVED";
  const overdueDays = open && currentTarget ? Math.max(0, daysBetween(currentTarget, today)) : 0;
  const state: ScheduleSummary["state"] = !currentTarget && !completedAt
    ? "UNSCHEDULED"
    : done
      ? lateVsTarget !== null && lateVsTarget > 0
        ? "DONE_LATE"
        : "DONE_ON_TIME"
      : overdueDays > 0
        ? "OVERDUE"
        : slipDays > 0
          ? "SLIPPED"
          : slipDays < 0
            ? "PULLED_IN"
            : "ON_PLAN";

  return {
    baselineTarget,
    currentTarget,
    slipDays,
    reschedules,
    completedAt,
    lateVsBaseline,
    lateVsTarget,
    deliveryWithEnhancements: latest,
    enhancementExtensionDays,
    overdueDays,
    state,
  };
}

export const STATE_LABEL: Record<ScheduleSummary["state"], string> = {
  UNSCHEDULED: "No target date",
  ON_PLAN: "On original plan",
  SLIPPED: "Delayed",
  PULLED_IN: "Ahead of original plan",
  OVERDUE: "Overdue",
  DONE_ON_TIME: "Delivered on time",
  DONE_LATE: "Delivered late",
};

export type HealthTone = "critical" | "serious" | "warning" | "good" | "info" | "neutral";
export type Health = { key: string; label: string; tone: HealthTone; rank: number };

/**
 * One answer to "how is this project doing?" for every screen.
 * Order of precedence: Blocked, Overdue, Delayed, Due soon, On hold, On track.
 * `rank` sorts the most urgent first.
 */
export function projectHealth(input: { status: string; summary: ScheduleSummary; today?: Date }): Health {
  const s = input.summary;
  const today = input.today ?? localToday();
  if (input.status === "ARCHIVED") return { key: "ARCHIVED", label: "Archived", tone: "neutral", rank: 9 };
  if (s.state === "DONE_LATE")
    return { key: "DONE_LATE", label: `Delivered ${s.lateVsTarget}d late`, tone: "neutral", rank: 8 };
  if (s.state === "DONE_ON_TIME") return { key: "DONE", label: "Delivered", tone: "good", rank: 8 };
  if (input.status === "BLOCKED")
    return { key: "BLOCKED", label: s.overdueDays > 0 ? `Blocked · overdue ${s.overdueDays}d` : "Blocked", tone: "critical", rank: 0 };
  if (s.state === "OVERDUE") return { key: "OVERDUE", label: `Overdue ${s.overdueDays}d`, tone: "critical", rank: 1 };
  if (s.state === "SLIPPED") return { key: "DELAYED", label: `Delayed +${s.slipDays}d`, tone: "serious", rank: 2 };
  const dueIn = s.currentTarget ? daysBetween(today, s.currentTarget) : null;
  if (input.status === "ON_HOLD") return { key: "ON_HOLD", label: "On hold", tone: "neutral", rank: 5 };
  if (dueIn !== null && dueIn <= 7)
    return { key: "DUE_SOON", label: dueIn === 0 ? "Due today" : `Due in ${dueIn}d`, tone: "warning", rank: 3 };
  if (!s.currentTarget) return { key: "NO_DATE", label: "No target date", tone: "neutral", rank: 6 };
  return { key: "ON_TRACK", label: "On track", tone: "good", rank: 4 };
}
