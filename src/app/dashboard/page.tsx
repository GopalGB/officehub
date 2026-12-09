import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "../../../auth";
import { db } from "@/lib/db";
import { isManagerOrAbove, projectAccessWhere } from "@/lib/rbac";
import { Button } from "@/components/ui/button";
import { TodayFocus } from "@/components/dashboard/TodayFocus";
import { RemindersPanel } from "@/components/dashboard/RemindersPanel";
import { ActivityFeed } from "@/components/dashboard/ActivityFeed";
import { HealthBadge } from "@/components/project/HealthBadge";
import { loadSchedules } from "@/lib/schedule-data";
import { projectHealth, daysBetween, type Health } from "@/lib/schedule-metrics";
import { addDays, localToday } from "@/lib/fiscal";
import { formatDate } from "@/lib/utils";

type AttentionItem = { key: string; title: string; href: string; context: string; health: Health; sort: number };

/** Home: what needs me now, my projects, and (for managers) team health. */
export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const session = await auth();
  if (!session?.user) return null;
  const { q } = await searchParams;
  if (q) redirect(`/dashboard/projects?q=${encodeURIComponent(q.slice(0, 200))}`);

  const manager = isManagerOrAbove(session.user.role);
  const today = localToday();
  const week = addDays(today, 7);
  // "Mine" means owned, sub-owned or joined, even for managers.
  const mineWhere = projectAccessWhere({ id: session.user.id, role: "MEMBER" });

  const [myProjects, favorites, myReports, milestones, updates, comments, enhancements, team, openHelp, pendingIntake] =
    await Promise.all([
      loadSchedules({ AND: [mineWhere, { status: { not: "ARCHIVED" } }] }, 200),
      db.project.findMany({
        where: { favoritedBy: { some: { id: session.user.id } } },
        select: { id: true },
      }),
      db.task.findMany({
        where: { assigneeId: session.user.id, status: { not: "DONE" }, dueDate: { not: null, lte: week } },
        select: { id: true, title: true, dueDate: true, project: { select: { title: true } } },
        orderBy: { dueDate: "asc" },
        take: 20,
      }),
      db.milestone.findMany({
        where: { project: mineWhere, completed: false, dueDate: { not: null, lte: week } },
        select: { id: true, title: true, dueDate: true, projectId: true, project: { select: { title: true } } },
        orderBy: { dueDate: "asc" },
        take: 20,
      }),
      db.projectUpdate.findMany({
        where: { project: mineWhere },
        orderBy: { createdAt: "desc" },
        take: 5,
        include: { author: { select: { name: true } }, project: { select: { id: true, title: true } } },
      }),
      db.comment.findMany({
        where: { project: mineWhere },
        orderBy: { createdAt: "desc" },
        take: 5,
        include: { author: { select: { name: true } }, project: { select: { id: true, title: true } } },
      }),
      db.enhancement.findMany({
        where: { project: mineWhere },
        orderBy: { createdAt: "desc" },
        take: 5,
        include: { author: { select: { name: true } }, project: { select: { id: true, title: true } } },
      }),
      manager ? loadSchedules({ status: { notIn: ["ARCHIVED", "COMPLETED"] } }, 500) : Promise.resolve([]),
      manager ? db.helpRequest.count({ where: { status: "OPEN" } }) : Promise.resolve(0),
      manager ? db.projectRequest.count({ where: { status: "PENDING" } }) : Promise.resolve(0),
    ]);

  const pinned = new Set(favorites.map((f) => f.id));
  const projects = myProjects
    .map((p) => ({ ...p, health: projectHealth({ status: p.status, summary: p.summary, today }) }))
    .sort(
      (a, b) =>
        Number(pinned.has(b.id)) - Number(pinned.has(a.id)) ||
        a.health.rank - b.health.rank ||
        (a.summary.currentTarget?.getTime() ?? Infinity) - (b.summary.currentTarget?.getTime() ?? Infinity),
    );

  const dueHealth = (due: Date): Health => {
    const days = daysBetween(today, due);
    return days < 0
      ? { key: "OVERDUE", label: `Overdue ${-days}d`, tone: "critical", rank: 1 }
      : { key: "DUE_SOON", label: days === 0 ? "Due today" : `Due in ${days}d`, tone: "warning", rank: 3 };
  };
  const attention: AttentionItem[] = [
    ...projects
      .filter((p) => p.health.rank <= 3)
      .map((p) => ({
        key: `p-${p.id}`,
        title: p.title,
        href: `/dashboard/projects/${p.id}`,
        context: `Project${p.summary.currentTarget ? ` · target ${formatDate(p.summary.currentTarget)}` : ""}`,
        health: p.health,
        sort: p.health.rank * 1000 + (p.summary.currentTarget ? daysBetween(today, p.summary.currentTarget) : 0),
      })),
    ...myReports.map((r) => {
      const health = dueHealth(r.dueDate!);
      return {
        key: `r-${r.id}`,
        title: r.title,
        href: `/dashboard/reports/${r.id}`,
        context: `Report · ${r.project.title}`,
        health,
        sort: health.rank * 1000 + daysBetween(today, r.dueDate!),
      };
    }),
    ...milestones.map((m) => {
      const health = dueHealth(m.dueDate!);
      return {
        key: `m-${m.id}`,
        title: m.title,
        href: `/dashboard/projects/${m.projectId}`,
        context: `Milestone · ${m.project.title}`,
        health,
        sort: health.rank * 1000 + daysBetween(today, m.dueDate!),
      };
    }),
  ].sort((a, b) => a.sort - b.sort);

  const activity = [
    ...updates.map((u) => ({
      id: u.id,
      kind: "update" as const,
      projectId: u.project.id,
      projectTitle: u.project.title,
      authorName: u.author.name,
      summary: firstLine(u.content),
      createdAt: u.createdAt,
    })),
    ...comments.map((c) => ({
      id: c.id,
      kind: "comment" as const,
      projectId: c.project.id,
      projectTitle: c.project.title,
      authorName: c.author.name,
      summary: c.content.slice(0, 120),
      createdAt: c.createdAt,
    })),
    ...enhancements.map((e) => ({
      id: e.id,
      kind: "enhancement" as const,
      projectId: e.project.id,
      projectTitle: e.project.title,
      authorName: e.author.name,
      summary: e.title,
      createdAt: e.createdAt,
    })),
  ]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, 5);

  const teamHealth = team.map((p) => projectHealth({ status: p.status, summary: p.summary, today }));
  const strip: [number, string, string, string][] = [
    [teamHealth.filter((h) => h.key === "OVERDUE").length, "Overdue", "/dashboard/projects/timeline?state=SLIPPED", "text-red-700"],
    [teamHealth.filter((h) => h.key === "DELAYED").length, "Delayed", "/dashboard/projects/timeline?state=SLIPPED", "text-orange-700"],
    [teamHealth.filter((h) => h.key === "BLOCKED").length, "Blocked", "/dashboard/projects?focus=attention", "text-red-700"],
    [teamHealth.filter((h) => h.key === "DUE_SOON").length, "Due this week", "/dashboard/projects?focus=attention", "text-amber-700"],
    [openHelp, "Help requests", "/dashboard/help", "text-brand-navy"],
    [pendingIntake, "New requests", "/dashboard/requests", "text-brand-navy"],
  ];
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">
            {greeting}, {session.user.name.split(" ")[0]}
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            {today.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" })}
          </p>
        </div>
        <Button asChild>
          <Link href="/dashboard/projects/new">New project</Link>
        </Button>
      </header>

      {manager && (
        <nav aria-label="Team health" className="grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 md:grid-cols-6">
          {strip.map(([n, label, href, tone]) => (
            <Link key={label} href={href} className="bg-white px-4 py-3 hover:bg-slate-50">
              <span className={`block text-xl font-semibold ${n ? tone : "text-slate-300"}`}>{n}</span>
              <span className="text-xs text-slate-500">{label}</span>
            </Link>
          ))}
        </nav>
      )}

      <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-6">
          <section className="surface !p-0">
            <h2 className="section-title px-5 pt-5">Needs your attention</h2>
            <ul className="mt-2 divide-y divide-slate-100">
              {attention.slice(0, 12).map((item) => (
                <li key={item.key}>
                  <Link href={item.href} className="flex items-center gap-3 px-5 py-3 hover:bg-slate-50">
                    <HealthBadge health={item.health} className="w-[7.5rem] justify-center" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-slate-900">{item.title}</span>
                      <span className="block truncate text-xs text-slate-500">{item.context}</span>
                    </span>
                  </Link>
                </li>
              ))}
              {!attention.length && (
                <li className="px-5 py-8 text-center text-sm text-slate-500">
                  All clear. Nothing of yours is late or due this week.
                </li>
              )}
            </ul>
          </section>

          <section className="surface !p-0">
            <div className="flex items-center justify-between px-5 pt-5">
              <h2 className="section-title">My projects</h2>
              <Link href="/dashboard/projects" className="text-link text-xs">
                All projects →
              </Link>
            </div>
            <ul className="mt-2 divide-y divide-slate-100">
              {projects.slice(0, 10).map((p) => (
                <li key={p.id}>
                  <Link href={`/dashboard/projects/${p.id}`} className="flex items-center gap-3 px-5 py-3 hover:bg-slate-50">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-slate-900">
                        {pinned.has(p.id) && (
                          <span aria-label="Pinned" className="mr-1 text-brand-orange">
                            ★
                          </span>
                        )}
                        {p.title}
                      </span>
                      <span className="block truncate text-xs text-slate-500">
                        {[p.brand, p.summary.currentTarget ? `target ${formatDate(p.summary.currentTarget)}` : null]
                          .filter(Boolean)
                          .join(" · ") || "No target date"}
                      </span>
                    </span>
                    <HealthBadge health={p.health} />
                  </Link>
                </li>
              ))}
              {!projects.length && (
                <li className="px-5 py-8 text-center text-sm text-slate-500">
                  You are not on any projects yet.{" "}
                  <Link href="/dashboard/projects/new" className="text-link">
                    Start one
                  </Link>
                </li>
              )}
            </ul>
          </section>
        </div>

        <aside className="min-w-0 space-y-6">
          <TodayFocus viewer={session.user} />
          <RemindersPanel userId={session.user.id} />
          <section>
            <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-500">Recent activity</h2>
            <ActivityFeed items={activity} />
          </section>
        </aside>
      </div>
    </div>
  );
}

function firstLine(content: unknown): string {
  if (!Array.isArray(content)) return "";
  for (const block of content as unknown[]) {
    if (!block || typeof block !== "object") continue;
    const inner: unknown = (block as { content?: unknown }).content;
    if (!Array.isArray(inner)) continue;
    const text = (inner as unknown[])
      .map((c) => {
        const t: unknown = c && typeof c === "object" ? (c as { text?: unknown }).text : undefined;
        return typeof t === "string" ? t : "";
      })
      .join("");
    if (text.trim()) return text.slice(0, 140);
  }
  return "";
}
