import Link from "next/link";
import { auth } from "../../../../auth";
import { db } from "@/lib/db";
import { projectAccessWhere, isManagerOrAbove } from "@/lib/rbac";
import { ProjectStatusEnum } from "@/lib/validation";
import { ProjectCard } from "@/components/project/ProjectCard";
import { PROJECT_STATUS_LABEL } from "@/components/project/StatusBadge";
import { HealthBadge } from "@/components/project/HealthBadge";
import { Button } from "@/components/ui/button";
import { Avatar } from "@/components/ui/avatar";
import { loadSchedules } from "@/lib/schedule-data";
import { projectHealth } from "@/lib/schedule-metrics";
import { localToday } from "@/lib/fiscal";
import { formatDate } from "@/lib/utils";
import type { Prisma, ProjectStatus } from "@prisma/client";

const PAGE = 25;
const HEALTH_FILTERS = [
  { key: "OVERDUE", label: "Overdue" },
  { key: "DELAYED", label: "Delayed" },
  { key: "BLOCKED", label: "Blocked" },
  { key: "DUE_SOON", label: "Due this week" },
] as const;
const FOCUS = [
  { value: "", label: "All" },
  { value: "attention", label: "Needs attention" },
  { value: "ontrack", label: "On track" },
  { value: "done", label: "Delivered" },
] as const;

/** Projects: a list sorted by what needs attention first (default) or cards. */
export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; page?: string; view?: string; focus?: string; health?: string }>;
}) {
  const session = await auth();
  if (!session?.user) return null;
  const params = await searchParams,
    parsedStatus = ProjectStatusEnum.safeParse(params.status);
  const view = params.view === "cards" ? "cards" : "list";
  const focus = FOCUS.some((f) => f.value === params.focus) ? (params.focus ?? "") : "";
  // Exact health bucket, used by the Home tiles so a count and its list agree.
  const health = HEALTH_FILTERS.find((h) => h.key === params.health);
  const pageNumber = Number(params.page),
    page = Number.isSafeInteger(pageNumber) && pageNumber > 0 ? Math.min(pageNumber, 10000) : 1;
  const q = params.q?.slice(0, 200);
  const where: Prisma.ProjectWhereInput = {
    AND: [
      projectAccessWhere(session.user),
      parsedStatus.success ? { status: parsedStatus.data } : { status: { not: "ARCHIVED" } },
      ...(q
        ? [
            {
              OR: [
                { title: { contains: q, mode: "insensitive" as const } },
                { summary: { contains: q, mode: "insensitive" as const } },
              ],
            },
          ]
        : []),
    ],
  };
  const query = (extra: Record<string, string>) =>
    `?${new URLSearchParams(
      Object.entries({ q: q ?? "", status: params.status ?? "", view, focus, health: health?.key ?? "", ...extra }).filter(
        ([k, v]) => v && !(k === "view" && v === "list"),
      ),
    )}`;

  const today = localToday();
  let body: React.ReactNode;
  let total = 0;
  if (view === "list") {
    const rows = (await loadSchedules(where, 500))
      .map((r) => ({ ...r, health: projectHealth({ status: r.status, summary: r.summary, today }) }))
      .filter((r) => !health || r.health.key === health.key)
      .filter((r) =>
        focus === "attention"
          ? r.health.rank <= 3
          : focus === "ontrack"
            ? r.health.key === "ON_TRACK"
            : focus === "done"
              ? r.health.key === "DONE" || r.health.key === "DONE_LATE"
              : true,
      )
      .sort(
        (a, b) =>
          a.health.rank - b.health.rank ||
          (a.summary.currentTarget?.getTime() ?? Infinity) - (b.summary.currentTarget?.getTime() ?? Infinity) ||
          a.title.localeCompare(b.title),
      );
    total = rows.length;
    const shown = rows.slice((page - 1) * PAGE, page * PAGE);
    body = shown.length ? (
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <table className="min-w-full text-sm">
          <thead className="hidden border-b border-slate-200 bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500 md:table-header-group">
            <tr>
              <th className="px-4 py-2.5 font-medium">Project</th>
              <th className="px-3 py-2.5 font-medium">Health</th>
              <th className="px-3 py-2.5 font-medium">Status</th>
              <th className="px-3 py-2.5 font-medium">Owner</th>
              <th className="px-4 py-2.5 text-right font-medium">Target</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {shown.map((r) => {
              const moved = r.summary.slipDays !== 0 && r.summary.baselineTarget;
              return (
                <tr key={r.id} className="group flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 hover:bg-slate-50 md:table-row md:p-0">
                  <td className="w-full min-w-0 md:w-auto md:px-4 md:py-3">
                    <Link
                      href={`/dashboard/projects/${r.id}`}
                      className="font-medium text-slate-900 group-hover:underline"
                    >
                      {r.title}
                    </Link>
                    {(r.brand || r.team) && (
                      <p className="mt-0.5 text-xs text-slate-500">
                        {[r.brand, r.team].filter(Boolean).join(" · ")}
                      </p>
                    )}
                  </td>
                  <td className="md:px-3 md:py-3">
                    <HealthBadge health={r.health} />
                  </td>
                  <td className="hidden text-xs text-slate-600 md:table-cell md:px-3 md:py-3">
                    {PROJECT_STATUS_LABEL[r.status as ProjectStatus]}
                  </td>
                  <td className="md:px-3 md:py-3">
                    <span className="inline-flex items-center gap-2 text-xs text-slate-700">
                      <Avatar name={r.ownerName} size="sm" />
                      {r.ownerName}
                    </span>
                  </td>
                  <td className="text-xs text-slate-700 md:px-4 md:py-3 md:text-right">
                    {r.summary.completedAt ? (
                      <>
                        Delivered {formatDate(r.summary.completedAt)}
                        {r.summary.currentTarget && (
                          <span className="ml-1 text-[11px] text-slate-500 md:ml-0 md:block">
                            target {formatDate(r.summary.currentTarget)}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <span className="md:hidden">Target </span>
                        {formatDate(r.summary.currentTarget)}
                      </>
                    )}
                    {moved && !r.summary.completedAt && (
                      <span className="ml-1 text-[11px] text-slate-500 md:ml-0 md:block">was {formatDate(r.summary.baselineTarget)}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    ) : null;
  } else {
    const [projects, count] = await Promise.all([
      db.project.findMany({
        where,
        include: { owner: { select: { id: true, name: true } }, tags: true },
        orderBy: { updatedAt: "desc" },
        take: 24,
        skip: (page - 1) * 24,
      }),
      db.project.count({ where }),
    ]);
    total = count;
    body = projects.length ? (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {projects.map((p) => (
          <ProjectCard key={p.id} project={p} />
        ))}
      </div>
    ) : null;
  }
  const perPage = view === "list" ? PAGE : 24;
  const pages = Math.max(1, Math.ceil(total / perPage));

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="page-title flex items-baseline gap-2">
          Projects <span className="text-base font-normal text-slate-500">{total}</span>
        </h1>
        <div className="flex flex-wrap gap-2">
          {isManagerOrAbove(session.user.role) && (
            <Button variant="outline" asChild>
              <Link href="/dashboard/projects/import">Import Excel</Link>
            </Button>
          )}
          <Button asChild>
            <Link href="/dashboard/projects/new">New project</Link>
          </Button>
        </div>
      </header>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav className="view-switch" aria-label="Project views">
          <Link href={query({ view: "list", page: "" })} aria-current={view === "list" ? "page" : undefined}>
            List
          </Link>
          <Link href={query({ view: "cards", page: "" })} aria-current={view === "cards" ? "page" : undefined}>
            Cards
          </Link>
          <Link href="/dashboard/board">Board</Link>
          <Link href="/dashboard/projects/timeline">Timeline</Link>
        </nav>
        <form className="flex w-full min-w-0 items-center gap-2 sm:w-auto sm:flex-1 sm:justify-end" role="search">
          {view === "cards" && <input type="hidden" name="view" value="cards" />}
          {focus && <input type="hidden" name="focus" value={focus} />}
          <input
            name="q"
            maxLength={200}
            placeholder="Find a project"
            aria-label="Find a project"
            defaultValue={params.q}
            className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm sm:max-w-xs"
          />
          <select
            name="status"
            aria-label="Status"
            defaultValue={parsedStatus.success ? parsedStatus.data : ""}
            className="h-9 shrink-0 rounded-lg border border-slate-200 bg-white px-2 text-sm"
          >
            <option value="">Any status</option>
            {ProjectStatusEnum.options.map((s) => (
              <option key={s} value={s}>
                {s.charAt(0) + s.slice(1).toLowerCase().replaceAll("_", " ")}
              </option>
            ))}
          </select>
          <Button size="sm" type="submit" variant="outline">
            Apply
          </Button>
        </form>
      </div>
      {view === "list" && (
        <div className="flex flex-wrap gap-1.5" aria-label="Focus">
          {FOCUS.map((f) => {
            const current = !health && focus === f.value;
            return (
              <Link
                key={f.value}
                href={query({ focus: f.value, health: "", page: "" })}
                aria-current={current ? "page" : undefined}
                className={`rounded-full border px-3 py-1.5 text-xs ${current ? "border-brand-navy bg-brand-navy text-white" : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"}`}
              >
                {f.label}
              </Link>
            );
          })}
          {health && (
            <Link
              href={query({ health: "", page: "" })}
              aria-current="page"
              title="Clear this filter"
              className="inline-flex items-center gap-1 rounded-full border border-brand-navy bg-brand-navy px-3 py-1.5 text-xs text-white"
            >
              {health.label}
              <span aria-hidden="true">×</span>
              <span className="sr-only">(clear)</span>
            </Link>
          )}
        </div>
      )}
      {body ?? (
        <div className="surface py-12 text-center text-sm text-muted-foreground">
          No projects match. Create a project or change the filters.
        </div>
      )}
      {pages > 1 && (
        <div className="flex items-center justify-between text-sm">
          {page > 1 ? (
            <Link className="text-link" href={query({ page: String(page - 1) })}>
              ← Previous
            </Link>
          ) : (
            <span />
          )}
          <span className="text-xs text-muted-foreground">
            Page {page} of {pages}
          </span>
          {page < pages ? (
            <Link className="text-link" href={query({ page: String(page + 1) })}>
              Next →
            </Link>
          ) : (
            <span />
          )}
        </div>
      )}
    </div>
  );
}
