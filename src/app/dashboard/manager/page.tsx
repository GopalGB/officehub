import { assignablePeopleWhere } from "@/lib/project-people";
import { HelpTip } from "@/components/ui/help-tip";
import {
  weekStart,
  addDays,
  dateKey,
  localToday,
  fiscalLabel,
} from "@/lib/fiscal";
import { dayLoad } from "@/lib/planning";
import { summarizePeopleProjects } from "@/lib/project-summary";
import { HealthBadge } from "@/components/project/HealthBadge";
import { loadSchedules } from "@/lib/schedule-data";
import { projectHealth } from "@/lib/schedule-metrics";
import { ProjectStatusEnum } from "@/lib/validation";
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ProjectStatus } from "@prisma/client";
import { auth } from "../../../../auth";
import { db } from "@/lib/db";
import { isManagerOrAbove } from "@/lib/rbac";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  PriorityBadge,
  ProjectStatusBadge,
  PROJECT_STATUS_OPTIONS,
} from "@/components/project/StatusBadge";
import { Select } from "@/components/ui/select";
import { formatDate, timeAgo } from "@/lib/utils";

const STATUS_TILES: { label: string; key: ProjectStatus; tone: string }[] = [
  {
    label: "Planning",
    key: "PLANNING",
    tone: "bg-secondary text-brand-navy",
  },
  {
    label: "In Progress",
    key: "IN_PROGRESS",
    tone: "bg-brand-blue/10 text-brand-link",
  },
  {
    label: "Blocked",
    key: "BLOCKED",
    tone: "bg-red-50 text-red-700",
  },
  {
    label: "On Hold",
    key: "ON_HOLD",
    tone: "bg-brand-tint text-brand-navy",
  },
  {
    label: "Completed",
    key: "COMPLETED",
    tone: "bg-emerald-50 text-emerald-800",
  },
];

/** Guard before querying team work; the aggregate and detailed views share that boundary. */
export default async function ManagerPage({
  searchParams,
}: {
  searchParams: Promise<{
    status?: string;
    owner?: string;
    q?: string;
    day?: string;
  }>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if (!isManagerOrAbove(session.user.role)) redirect("/dashboard");

  const { status, owner, q, day } = await searchParams;
  const summaryDay = localToday();

  const parsedStatus = ProjectStatusEnum.safeParse(status);
  const where = {
    ...(parsedStatus.success ? { status: parsedStatus.data } : {}),
    ...(owner && owner !== "ALL" ? { ownerId: owner } : {}),
    ...(q
      ? {
          OR: [
            { title: { contains: q, mode: "insensitive" as const } },
            { summary: { contains: q, mode: "insensitive" as const } },
          ],
        }
      : {}),
  };

  const [projects, owners, counts, overdueCount] = await Promise.all([
    db.project.findMany({
      where,
      include: { owner: { select: { id: true, name: true } } },
      orderBy: [
        { status: "asc" },
        { targetDate: "asc" },
        { updatedAt: "desc" },
      ],
      take: 200,
    }),
    db.user.findMany({
      where: assignablePeopleWhere,
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    db.project.groupBy({
      by: ["status"],
      _count: { status: true },
    }),
    db.project.count({
      where: {
        targetDate: { lt: summaryDay },
        status: { in: ["PLANNING", "IN_PROGRESS", "BLOCKED", "ON_HOLD"] },
      },
    }),
  ]);

  const selectedDay =
    day &&
    /^\d{4}-\d\d-\d\d$/.test(day) &&
    !Number.isNaN(new Date(day).getTime())
      ? new Date(day)
      : null;
  const today = selectedDay ?? localToday();
  const start = weekStart(today);
  const [
    people,
    plans,
    portfolioProjects,
    openReports,
    pendingRequests,
    configs,
    weekLeaves,
    notActive,
    openHelp,
    schedules,
  ] = await Promise.all([
    // Admins are not assignable, but if one owns open work it must still
    // appear here, or that work is invisible on the manager's page.
    db.user.findMany({
      where: {
        OR: [
          assignablePeopleWhere,
          {
            active: true,
            notActive: false,
            OR: [
              { ownedProjects: { some: { status: { notIn: ["ARCHIVED", "COMPLETED"] } } } },
              { coOwnedProjects: { some: { status: { notIn: ["ARCHIVED", "COMPLETED"] } } } },
            ],
          },
        ],
      },
      select: { id: true, name: true, role: true },
      orderBy: { name: "asc" },
    }),
    db.workPlan.findMany({
      where: { weekStart: start },
      include: { overrides: true, project: { select: { title: true } } },
    }),
    db.project.findMany({
      where: { status: { not: "ARCHIVED" } },
      select: {
        id: true,
        title: true,
        ownerId: true,
        coOwnerId: true,
        status: true,
        targetDate: true,
        members: { select: { id: true } },
      },
    }),
    db.task.findMany({
      where: { status: { not: "DONE" } },
      select: { id: true, title: true, assigneeId: true },
    }),
    db.projectRequest.count({ where: { status: "PENDING" } }),
    db.fiscalYearConfig.findMany(),
    db.leave.findMany({
      where: { startDate: { lte: addDays(start, 6) }, endDate: { gte: start } },
      select: { userId: true, personName: true, type: true, startDate: true, endDate: true },
    }),
    db.user.findMany({
      where: { active: true, notActive: true, role: { not: "ADMIN" } },
      select: { id: true, name: true, team: true },
      orderBy: { name: "asc" },
    }),
    db.helpRequest.count({ where: { status: "OPEN" } }),
    loadSchedules({ status: { notIn: ["ARCHIVED", "COMPLETED"] } }, 1000),
  ]);
  // Same health rule as every other screen, keyed by project.
  const healthById = new Map(
    schedules.map((r) => [r.id, projectHealth({ status: r.status, summary: r.summary, today: summaryDay })]),
  );
  const leaveOn = (person: { id: string; name: string }, date: Date) =>
    weekLeaves.find(
      (l) =>
        (l.userId === person.id || l.personName.trim().toLowerCase() === person.name.trim().toLowerCase()) &&
        l.startDate <= date &&
        l.endDate >= date,
    );
  const activeProjects = portfolioProjects.filter(
    (project) => project.status !== "COMPLETED",
  );
  const peopleSummary = summarizePeopleProjects(
    people,
    portfolioProjects,
    summaryDay,
  );
  const projectNames = Object.fromEntries(
    activeProjects.map((p) => [p.id, p.title]),
  );
  const byStatus = Object.fromEntries(
    counts.map((c) => [c.status, c._count.status]),
  );

  return (
    <div className="min-w-0 max-w-full space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight flex flex-wrap items-center gap-2">Team overview<HelpTip label="About this page">See who is working on what, today and throughout the fiscal week. All
          projects and reports are visible to managers and administrators.</HelpTip></h1>
      </header>

      <section className="surface min-w-0 space-y-4 !p-0">
        <div className="flex flex-wrap items-end justify-between gap-3 px-5 pt-5">
          <div>
            <h2 className="section-title">Team this week</h2>
            <p className="mt-1 text-xs text-slate-500">{fiscalLabel(today, configs)}</p>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            <form className="flex items-center gap-2">
              <input
                type="date"
                name="day"
                aria-label="View work for"
                defaultValue={dateKey(today)}
                className="h-8 rounded-md border border-slate-200 px-2"
              />
              <button className="h-8 rounded-md border border-slate-200 px-2.5 font-medium" type="submit">
                View
              </button>
            </form>
            <Link className="text-link" href="/dashboard/requests">
              New requests · {pendingRequests}
            </Link>
            <Link className="text-link" href="/dashboard/help">
              Help pool · {openHelp}
            </Link>
            <Link className="text-link" href="/dashboard/leaves">
              On leave · {new Set(weekLeaves.map((l) => l.personName)).size}
            </Link>
          </div>
        </div>
        <div className="max-w-full overflow-x-auto">
          <table className="min-w-[760px] w-full text-sm">
            <thead className="border-y border-slate-200 bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-2.5 font-medium">Person</th>
                <th className="px-3 py-2.5 text-right font-medium">Active</th>
                <th className="px-3 py-2.5 text-right font-medium">Late</th>
                <th className="px-3 py-2.5 text-right font-medium">Open reports</th>
                {["Mon", "Tue", "Wed", "Thu", "Fri"].map((d) => (
                  <th key={d} className="w-12 px-1 py-2.5 text-center font-medium">
                    {d}
                  </th>
                ))}
                <th className="px-5 py-2.5 font-medium">Today</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {people.map((person) => {
                const own = plans.filter((p) => p.userId === person.id);
                const todayLoad = dayLoad(own, today);
                const summary = peopleSummary.find((r) => r.id === person.id);
                const theirs = activeProjects.filter(
                  (p) => p.ownerId === person.id || p.coOwnerId === person.id || p.members.some((m) => m.id === person.id),
                );
                const late = theirs.filter((p) => {
                  const key = healthById.get(p.id)?.key;
                  return key === "OVERDUE" || key === "DELAYED" || key === "BLOCKED";
                }).length;
                const reports = openReports.filter((r) => r.assigneeId === person.id);
                const todayLeave = leaveOn(person, today);
                return (
                  <tr key={person.id} className="align-top hover:bg-slate-50/60">
                    <td className="px-5 py-3">
                      <details>
                        <summary className="cursor-pointer list-none font-medium text-slate-900 [&::-webkit-details-marker]:hidden">
                          {person.name}
                          <span className="ml-1 text-xs font-normal text-slate-400">▾</span>
                        </summary>
                        <ul className="mt-2 space-y-1.5 text-xs">
                          {theirs.map((p) => {
                            const h = healthById.get(p.id);
                            return (
                              <li key={p.id} className="flex items-center gap-2">
                                {h && <HealthBadge health={h} />}
                                <Link className="text-link truncate" href={`/dashboard/projects/${p.id}`}>
                                  {p.title}
                                </Link>
                              </li>
                            );
                          })}
                          {reports.map((r) => (
                            <li key={r.id}>
                              <Link className="text-link" href={`/dashboard/reports/${r.id}`}>
                                {r.title}
                              </Link>{" "}
                              <span className="text-slate-400">· report</span>
                            </li>
                          ))}
                          {!theirs.length && !reports.length && <li className="text-slate-500">No active work.</li>}
                        </ul>
                      </details>
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">{summary?.remaining ?? theirs.length}</td>
                    <td className={`px-3 py-3 text-right tabular-nums ${late ? "font-semibold text-red-700" : "text-slate-400"}`}>
                      {late}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {reports.length}
                    </td>
                    {[1, 2, 3, 4, 5].map((i) => {
                      const date = addDays(start, i);
                      const leave = leaveOn(person, date);
                      const blocks = dayLoad(own, date).entries.length;
                      return (
                        <td key={i} className="px-1 py-3 text-center">
                          <span
                            title={leave ? leave.type : `${blocks} focus block${blocks === 1 ? "" : "s"}`}
                            className={`inline-flex h-6 w-9 items-center justify-center rounded text-[11px] ${leave ? "bg-brand-tint font-medium text-brand-orange" : blocks ? "bg-blue-50 font-medium text-brand-navy" : "bg-slate-50 text-slate-300"}`}
                          >
                            {leave ? "Off" : blocks || "–"}
                          </span>
                        </td>
                      );
                    })}
                    <td className="px-5 py-3 text-xs text-slate-700">
                      {todayLeave ? (
                        <span className="text-brand-orange">{todayLeave.type}</span>
                      ) : todayLoad.entries.length ? (
                        todayLoad.entries.slice(0, 2).map((e) => (
                          <span key={e.planId} className="block truncate">
                            {e.title}
                            <span className="text-slate-400">
                              {" "}
                              · {projectNames[e.projectId] ?? own.find((p) => p.projectId === e.projectId)?.project.title ?? "Project"}
                            </span>
                          </span>
                        ))
                      ) : (
                        <span className="text-slate-400">No focus planned</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {notActive.length > 0 && (
          <p className="px-5 pb-4 text-xs text-slate-500">
            Not active (not offered for new work):{" "}
            {notActive.map((p) => p.name + (p.team ? ` (${p.team})` : "")).join(", ")}
          </p>
        )}
        {!notActive.length && <div className="pb-1" />}
      </section>
      <details
        className="disclosure"
        open={!!(q || (owner && owner !== "ALL") || parsedStatus.success)}
      >
        <summary>Portfolio details & filters</summary>
        <div className="disclosure-body">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
            {STATUS_TILES.map((s) => (
              <Card key={s.key}>
                <CardHeader className="pb-1">
                  <CardTitle className="text-xs font-medium text-slate-500">
                    {s.label}
                  </CardTitle>
                </CardHeader>
                <CardContent className="pt-0">
                  <p
                    className={`inline-block rounded px-2 py-0.5 text-xl font-semibold ${s.tone}`}
                  >
                    {byStatus[s.key] ?? 0}
                  </p>
                </CardContent>
              </Card>
            ))}
            <Card>
              <CardHeader className="pb-1">
                <CardTitle className="text-xs font-medium text-slate-500">
                  Overdue
                </CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <p className="inline-block rounded bg-red-50 px-2 py-0.5 text-xl font-semibold text-red-700">
                  {overdueCount}
                </p>
              </CardContent>
            </Card>
          </div>

          <form
            className="flex flex-wrap gap-3 rounded-md border border-slate-200 bg-white p-3"
            method="get"
          >
            <input
              name="q"
              defaultValue={q ?? ""}
              placeholder="Search title or summary…"
              className="h-9 min-w-[200px] flex-1 rounded border border-slate-200 px-3 text-sm focus:outline-none focus:ring-2 focus:ring-slate-300"
            />
            <Select
              name="status"
              defaultValue={status ?? "ALL"}
              className="h-9 w-[160px]"
            >
              <option value="ALL">All statuses</option>
              {PROJECT_STATUS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
            <Select
              name="owner"
              defaultValue={owner ?? "ALL"}
              className="h-9 w-[200px]"
            >
              <option value="ALL">All owners</option>
              {owners.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </Select>
            <button
              type="submit"
              className="h-9 rounded-lg bg-brand-navy px-4 text-sm font-semibold text-white hover:bg-brand-navy/90"
            >
              Apply
            </button>
            <Link
              href="/dashboard/manager"
              className="flex h-9 items-center text-sm text-slate-500 hover:text-slate-900"
            >
              Reset
            </Link>
          </form>

          <div className="overflow-x-auto rounded-md border border-slate-200 bg-white">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Project</th>
                  <th className="px-4 py-3">Owner</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Priority</th>
                  <th className="px-4 py-3">Target</th>
                  <th className="px-4 py-3">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {projects.length === 0 && (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-8 text-center text-sm text-slate-400"
                    >
                      No projects match these filters.
                    </td>
                  </tr>
                )}
                {projects.map((p) => {
                  const isOverdue =
                    p.targetDate &&
                    new Date(p.targetDate) < new Date() &&
                    !["COMPLETED", "ARCHIVED"].includes(p.status);
                  return (
                    <tr key={p.id} className="hover:bg-slate-50">
                      <td className="px-4 py-3">
                        <Link
                          href={`/dashboard/projects/${p.id}`}
                          className="font-medium hover:underline"
                        >
                          {p.title}
                        </Link>
                        {p.summary && (
                          <p className="line-clamp-1 text-xs text-slate-500">
                            {p.summary}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3 text-black">{p.owner.name}</td>
                      <td className="px-4 py-3">
                        <ProjectStatusBadge status={p.status} />
                      </td>
                      <td className="px-4 py-3">
                        <PriorityBadge priority={p.priority} />
                      </td>
                      <td
                        className={`px-4 py-3 text-sm ${isOverdue ? "font-semibold text-black underline decoration-2 underline-offset-2 dark:text-white" : "text-neutral-700 dark:text-neutral-300"}`}
                      >
                        {formatDate(p.targetDate)}
                        {isOverdue && (
                          <span className="ml-1 text-xs">(overdue)</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500">
                        {timeAgo(p.updatedAt)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>
  );
}
