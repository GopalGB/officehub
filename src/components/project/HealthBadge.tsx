import {
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  Clock,
  OctagonX,
  PauseCircle,
  Archive,
} from "lucide-react";
import type { Health, HealthTone } from "@/lib/schedule-metrics";

// Status palette steps; colour is always paired with an icon and a label.
const TONE: Record<HealthTone, string> = {
  critical: "border-red-200 bg-red-50 text-red-800",
  serious: "border-orange-200 bg-orange-50 text-orange-900",
  warning: "border-amber-200 bg-amber-50 text-amber-900",
  good: "border-emerald-200 bg-emerald-50 text-emerald-800",
  info: "border-blue-200 bg-blue-50 text-brand-navy",
  neutral: "border-slate-200 bg-slate-50 text-slate-700",
};
const ICON: Record<string, typeof Clock> = {
  BLOCKED: OctagonX,
  OVERDUE: AlertTriangle,
  DELAYED: AlertTriangle,
  DUE_SOON: Clock,
  ON_HOLD: PauseCircle,
  NO_DATE: CircleDashed,
  ON_TRACK: CheckCircle2,
  DONE: CheckCircle2,
  DONE_LATE: CheckCircle2,
  ARCHIVED: Archive,
};

export function HealthBadge({
  health,
  className = "",
}: {
  health: Health;
  className?: string;
}) {
  const Icon = ICON[health.key] ?? Clock;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium ${TONE[health.tone]} ${className}`}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {health.label}
    </span>
  );
}
