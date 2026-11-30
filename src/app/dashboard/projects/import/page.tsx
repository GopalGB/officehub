import { auth } from "../../../../../auth";
import { HelpTip } from "@/components/ui/help-tip";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { isManagerOrAbove } from "@/lib/rbac";
import { assignablePeopleWhere } from "@/lib/project-people";
import { ProjectImportForm } from "@/components/project/ProjectImportForm";

export default async function ProjectImportPage() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if (!isManagerOrAbove(session.user.role)) redirect("/dashboard/projects");
  const people = await db.user.findMany({
    where: assignablePeopleWhere,
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header>
        <h1 className="page-title flex flex-wrap items-center gap-2">Bring your projects from Excel<HelpTip label="About this page">Upload once, review the details, and keep every project’s changes
          together.</HelpTip></h1>
      </header>
      <ProjectImportForm people={people} />
    </div>
  );
}
