import { assignablePeopleWhere } from "@/lib/project-people";
import { HelpTip } from "@/components/ui/help-tip";
import { auth } from "../../../../../auth";
import { db } from "@/lib/db";
import { projectAccessWhere } from "@/lib/rbac";
import { ActionForm } from "@/components/ui/action-form";
import { ReportFields } from "@/components/task/ReportFields";
import { createReport } from "@/app/dashboard/actions";
import { listBrandNames } from "@/lib/brands";
export default async function NewReport() {
  const session = await auth();
  if (!session?.user) return null;
  const [projects, people, brands] = await Promise.all([
    db.project.findMany({
      where: {
        AND: [projectAccessWhere(session.user), { status: { not: "ARCHIVED" } }],
      },
      select: { id: true, title: true },
      orderBy: { title: "asc" },
    }),
    db.user.findMany({
      where: assignablePeopleWhere,
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    listBrandNames(db),
  ]);
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <header>
        <h1 className="page-title flex flex-wrap items-center gap-2">New report<HelpTip label="About this page">Keep the deliverable, its document link, and its progress together.</HelpTip></h1>
      </header>
      <section className="surface">
        {projects.length ? (
          <ActionForm
            action={createReport}
            label="Create report"
            successMessage="Report created. Open Reports to view it."
          >
            <label className="field">
              Project
              <select name="projectId" required>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            </label>
            <ReportFields people={people} brands={brands} />
          </ActionForm>
        ) : (
          <p className="text-sm text-muted-foreground">
            Create a project first, or ask its owner to add you.
          </p>
        )}
      </section>
    </div>
  );
}
