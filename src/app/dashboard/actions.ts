"use server";

import { randomBytes } from "node:crypto";
import { recordAudit, reviseProject, saveProjectRevision } from "@/lib/history";
import {
  weekStart,
  addDays,
  dateKey,
  companyFiscalCalendar,
} from "@/lib/fiscal";
import { assertAssignablePeople } from "@/lib/project-people";
import { requestDetailsSelect } from "@/lib/request-details";
import { readSopUpload } from "@/lib/sop-upload";
import { resolveBrandId } from "@/lib/brands";
import { movesExistingDate, recordEnhancementDateChanges } from "@/lib/schedule";
import { shareOrigin } from "@/lib/origin";
import { readProjectWorkbook } from "@/lib/project-workbook";
import { importCommitSchema, importOptionsSchema } from "@/lib/project-import";
import { prepareProjectImport, applyProjectImport } from "@/lib/project-import-service";
import { z } from "zod";
import { guard } from "@/lib/action-guard";
import { smartSuggest } from "@/lib/smart-suggest";
import { formText } from "@/lib/utils";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import bcrypt from "bcryptjs";
import { auth, signIn } from "../../../auth";
import { db } from "@/lib/db";
import {
  commentCreateSchema,
  workspaceEnhancementCreateSchema,
  workspaceEnhancementUpdateSchema,
  inviteAcceptSchema,
  inviteCreateSchema,
  milestoneCreateSchema,
  milestoneUpdateSchema,
  moveProjectSchema,
  moveTaskSchema,
  TaskStatusEnum,
  pageCreateSchema,
  pageSaveSchema,
  workspaceProjectCreateSchema,
  projectStatusUpdateSchema,
  workspaceProjectUpdateSchema,
  tagCreateSchema,
  reportCreateSchema,
  reportUpdateSchema,
  userCreateSchema,
  userUpdateSchema,
  workPlanSchema,
  dailyOverrideSchema,
  requestLinkSchema,
  publicRequestSchema,
  requestDecisionSchema,
  fiscalConfigSchema,
  idSchema,
  restoreRevisionSchema,
  passwordChangeSchema,
  scheduleReasonSchema,
  stageCommentSchema,
  meetingSchema,
  trainingSchema,
  contactSchema,
  helpRequestSchema,
  helpAssignSchema,
  feedbackSchema,
  feedbackResponseSchema,
  leaveSchema,
  credentialSchema,
  userTeamSchema,
  excelLinkSchema,
} from "@/lib/validation";
import { reminderSchema, nextOccurrence } from "@/lib/reminders";
import { teamAvailability, pickFree } from "@/lib/pool";
import { FREE_PERSON } from "@/lib/free-person";
import { encryptSecret, decryptSecret } from "@/lib/vault";
import {
  validateSource,
  LEAVE_FIELDS,
  mappingsSchema,
  SheetPurposeEnum,
  syncExcelLink,
} from "@/lib/excel-link";
import {
  generateInviteToken,
  inviteExpiry,
  inviteUrl,
} from "@/lib/invitations";
import {
  canDeleteProject,
  canEditProject,
  isAdmin,
  isManagerOrAbove,
  projectAccessWhere,
  reportAccessWhere,
} from "@/lib/rbac";
import { requireProjectEditor, requirePageEditor } from "@/lib/access";
import type { Prisma, ProjectStatus, TaskStatus, Role } from "@prisma/client";

// ---------------- Board ordering helpers ----------------

const ORDER_STEP = 1024;
const ORDER_PRECISION_FLOOR = 0.001;

type Placement = "above" | "below";
type Sibling = { id: string; orderIndex: number };

function neighbourOrderIndex(
  siblings: Sibling[],
  targetId: string,
  placement: Placement,
): { before: Sibling | null; after: Sibling | null } {
  const idx = siblings.findIndex((s) => s.id === targetId);
  if (idx < 0) return { before: null, after: null };
  if (placement === "above") {
    return { before: idx > 0 ? siblings[idx - 1] : null, after: siblings[idx] };
  }
  return {
    before: siblings[idx],
    after: idx < siblings.length - 1 ? siblings[idx + 1] : null,
  };
}

// Two users dropping into the same gap concurrently can compute the same
// midpoint, leaving two rows with an equal orderIndex. We accept this: the board
// queries break ties deterministically (priority, then updatedAt) so the order
// stays stable, and the next drag of either card recomputes a fresh midpoint and
// self-heals. A UNIQUE(status, orderIndex) constraint was rejected — it would
// force retry logic on every insert/seed to defend against a rare, cosmetic, and
// self-correcting collision.
function midpoint(
  before: Sibling | null,
  after: Sibling | null,
  siblings: Sibling[],
): number {
  if (!before && !after) {
    return siblings.length
      ? siblings[siblings.length - 1].orderIndex + ORDER_STEP
      : 0;
  }
  if (!before && after) return after.orderIndex - ORDER_STEP;
  if (before && !after) return before.orderIndex + ORDER_STEP;
  return (before!.orderIndex + after!.orderIndex) / 2;
}

function needsRebalance(
  before: Sibling | null,
  after: Sibling | null,
): boolean {
  if (!before || !after) return false;
  return Math.abs(before.orderIndex - after.orderIndex) < ORDER_PRECISION_FLOOR;
}

async function requireSession() {
  const session = await auth();
  if (!session?.user) throw new Error("Unauthorized");
  return session.user;
}

function parseDate(v: FormDataEntryValue | null): Date | null {
  if (!v || typeof v !== "string" || !v.trim()) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseJSON<T = unknown>(v: FormDataEntryValue | null): T | null {
  if (!v || typeof v !== "string" || !v.trim()) return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}

// ---------------- Projects ----------------

async function previewProjectImportImpl(formData: FormData) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) return { error: "Only managers and administrators can import projects." };
  try {
    const options = importOptionsSchema.parse(Object.fromEntries(formData));
    const file = formData.get("workbook");
    if (!(file instanceof File)) return { error: "Choose an Excel workbook." };
    const workbook = await readProjectWorkbook(file);
    const preview = await prepareProjectImport(user, options, { ...workbook, fileName: file.name });
    return { preview };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Could not read workbook." };
  }
}

async function commitProjectImportImpl(formData: FormData) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) return { error: "Only managers and administrators can import projects." };
  try {
    const parsed = importCommitSchema.parse({ importId: formData.get("importId"), updateExisting: formData.get("updateExisting") === "on" });
    const result = await applyProjectImport(user, parsed.importId, parsed.updateExisting);
    refreshWorkspace();
    return { result };
  } catch (error) {
    if (error instanceof Error && "code" in error && ["P2034", "P2002"].includes(String(error.code))) return { error: "Another import or edit ran at the same time. Upload again to refresh your preview." };
    return { error: error instanceof Error ? error.message : "Import could not be saved." };
  }
}

function workspaceFields(fd: FormData) {
  const fields = Object.fromEntries(
    [
      "ownerId",
      "coOwnerId",
      "projectType",
      "sourceProjectId",
      "estimatedHours",
      "savedHours",
      "department",
      "subTeam",
      "acceptanceCriteria",
      "expectedVersion",
    ]
      .filter((key) => fd.has(key))
      .map((key) => [key, formText(fd, key)]),
  );
  return {
    ...fields,
    ...(fd.has("additionalDetails") && {
      additionalDetails: parseJSON(fd.get("additionalDetails")),
    }),
  };
}
function checkedRange(
  start: string | Date | null | undefined,
  end: string | Date | null | undefined,
) {
  if (start && end && new Date(start) > new Date(end))
    throw new Error("The deadline must be on or after the start date");
}
async function checkProjectPeople(
  user: { id: string; role: Role },
  ownerId: string,
  coOwnerId: string | null,
  sourceProjectId: string | null,
  projectId?: string,
  previous?: { ownerId: string; coOwnerId: string | null },
) {
  // Preserve old ownership when editing unrelated details; every new allocation
  // must name a real, active person, including restores and intake assignments.
  await assertAssignablePeople([
    ...(ownerId !== previous?.ownerId ? [ownerId] : []),
    ...(coOwnerId && coOwnerId !== previous?.coOwnerId ? [coOwnerId] : []),
  ]);
  if (sourceProjectId) {
    if (sourceProjectId === projectId)
      throw new Error("A project cannot enhance itself");
    let next: string | null = sourceProjectId;
    const visited = new Set<string>();
    while (next) {
      if (next === projectId || visited.has(next))
        throw new Error("The source would create a project cycle");
      visited.add(next);
      const source: { sourceProjectId: string | null } | null =
        await db.project.findUnique({
          where: { id: next, AND: [projectAccessWhere(user)] },
          select: { sourceProjectId: true },
        });
      if (!source) throw new Error("Source project is unavailable");
      next = source.sourceProjectId;
    }
  }
}
function refreshWorkspace(projectId?: string) {
  revalidatePath("/dashboard", "layout");
  if (projectId) revalidatePath(`/dashboard/projects/${projectId}`);
}
async function createProjectImpl(formData: FormData) {
  const user = await requireSession();
  const parsed = workspaceProjectCreateSchema.parse({
    ...Object.fromEntries(formData),
    ...workspaceFields(formData),
    description: parseJSON(formData.get("description")),
  });
  const ownerId = isManagerOrAbove(user.role)
    ? (parsed.ownerId ?? user.id)
    : user.id;
  const coOwnerId = parsed.coOwnerId ?? null;
  await checkProjectPeople(
    user,
    ownerId,
    coOwnerId,
    parsed.sourceProjectId ?? null,
  );
  checkedRange(parsed.startDate, parsed.targetDate);
  const project = await db.$transaction(async (tx) => {
    const brandId = await resolveBrandId(tx, formData);
    const created = await tx.project.create({
      data: {
        brandId: brandId ?? null,
        title: parsed.title,
        summary: parsed.summary,
        description: parsed.description ?? undefined,
        status: parsed.status,
        priority: parsed.priority,
        startDate: parsed.startDate ? new Date(parsed.startDate) : null,
        targetDate: parsed.targetDate ? new Date(parsed.targetDate) : null,
        actualEndDate: parsed.status === "COMPLETED" ? new Date() : null,
        ownerId,
        coOwnerId,
        sourceProjectId: parsed.sourceProjectId,
        projectType: parsed.projectType ?? "NEW_PROJECT",
        estimatedHours: parsed.estimatedHours,
        savedHours: parsed.savedHours,
        department: parsed.department,
        subTeam: parsed.subTeam,
        additionalDetails: parsed.additionalDetails ?? [],
        acceptanceCriteria: parsed.acceptanceCriteria,
        // A member who creates a project with a different co-owner keeps access.
        members: isAdmin(user.role) ? undefined : { connect: { id: user.id } },
      },
    });
    await saveProjectRevision(tx, created.id, user, "Project created");
    await recordAudit(
      tx,
      user,
      "Project created",
      "Project",
      created.id,
      created.id,
      null,
      created,
    );
    return created;
  });
  refreshWorkspace(project.id);
  redirect(`/dashboard/projects/${project.id}`);
}
async function updateProjectImpl(projectId: string, formData: FormData) {
  const user = await requireSession();
  const existing = await requireProjectEditor(user, projectId);
  const parsed = workspaceProjectUpdateSchema.parse({
    ...Object.fromEntries(formData),
    ...workspaceFields(formData),
    ...(formData.has("description") && {
      description: parseJSON(formData.get("description")),
    }),
  });
  // Moving an existing target date needs a reason so the timeline can explain it.
  const schedule = scheduleReasonSchema.parse({
    reasonCategory: formData.get("scheduleReason") || null,
    note: formData.get("scheduleNote") || null,
  });
  if (movesExistingDate(existing.targetDate, parsed.targetDate) && !schedule.reasonCategory)
    throw new Error("Choose why the target date changed (Schedule change reason).");
  if (
    ((parsed.ownerId !== undefined && parsed.ownerId !== existing.ownerId) ||
      (parsed.coOwnerId !== undefined &&
        parsed.coOwnerId !== existing.coOwnerId)) &&
    !isManagerOrAbove(user.role) &&
    existing.ownerId !== user.id
  )
    throw new Error("Only the owner or a manager can change ownership");
  const ownerId = parsed.ownerId ?? existing.ownerId;
  const coOwnerId =
    parsed.coOwnerId === undefined ? existing.coOwnerId : parsed.coOwnerId;
  const sourceId =
    parsed.sourceProjectId === undefined
      ? existing.sourceProjectId
      : parsed.sourceProjectId;
  await checkProjectPeople(
    user,
    ownerId,
    coOwnerId,
    sourceId,
    projectId,
    existing,
  );
  checkedRange(
    parsed.startDate === undefined ? existing.startDate : parsed.startDate,
    parsed.targetDate === undefined ? existing.targetDate : parsed.targetDate,
  );
  const {
    expectedVersion,
    ownerId: _owner,
    coOwnerId: _coOwner,
    sourceProjectId: _source,
    description,
    startDate,
    targetDate,
    ...fields
  } = parsed;
  void _owner;
  void _coOwner;
  void _source;
  await db.$transaction(async (tx) => {
    const brandId = await resolveBrandId(tx, formData);
    return reviseProject(
      tx,
      user,
      projectId,
      {
        ...fields,
        ...(brandId !== undefined && {
          brand: brandId ? { connect: { id: brandId } } : { disconnect: true },
        }),
        ...(description !== undefined && { description: description ?? [] }),
        ...(startDate !== undefined && {
          startDate: startDate ? new Date(startDate) : null,
        }),
        ...(targetDate !== undefined && {
          targetDate: targetDate ? new Date(targetDate) : null,
        }),
        owner: { connect: { id: ownerId } },
        coOwner: coOwnerId
          ? { connect: { id: coOwnerId } }
          : { disconnect: true },
        sourceProject: sourceId
          ? { connect: { id: sourceId } }
          : { disconnect: true },
      },
      "Project details updated",
      expectedVersion ?? existing.version,
      schedule,
    );
  });
  refreshWorkspace(projectId);
}

async function deleteProjectImpl(projectId: string) {
  const user = await requireSession();
  const existing = await db.project.findUnique({ where: { id: projectId } });
  if (!existing) throw new Error("Project not found");
  if (
    !canDeleteProject({
      viewerRole: user.role,
      viewerId: user.id,
      ownerId: existing.ownerId,
    })
  ) {
    throw new Error("Forbidden");
  }
  await db.$transaction(async (tx) => {
    await recordAudit(
      tx,
      user,
      "Project deleted",
      "Project",
      projectId,
      projectId,
      existing,
      null,
    );
    await tx.project.delete({ where: { id: projectId } });
  });
  revalidatePath("/dashboard");
  revalidatePath("/dashboard/manager");
  redirect("/dashboard");
}

async function trackChild<T extends { id: string }>(
  actor: { id: string; role: Role; name?: string | null },
  projectId: string,
  entity: string,
  action: string,
  before: unknown,
  mutate: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    const after = await mutate(tx);
    await recordAudit(
      tx,
      actor,
      action,
      entity,
      after.id,
      projectId,
      before,
      action.endsWith("deleted") ? null : after,
    );
    return after;
  });
}

// ---------------- Project Updates ----------------

async function addProjectUpdateImpl(projectId: string, formData: FormData) {
  const user = await requireSession();
  await requireProjectEditor(user, projectId);
  const project = await db.project.findUnique({ where: { id: projectId } });
  if (!project) throw new Error("Project not found");

  const parsed = projectStatusUpdateSchema.safeParse({
    content: parseJSON(formData.get("content")),
  });
  if (!parsed.success || !parsed.data.content)
    throw new Error("Update body is required");

  await trackChild(
    user,
    projectId,
    "ProjectUpdate",
    "Progress update added",
    null,
    (tx) =>
      tx.projectUpdate.create({
        data: {
          projectId,
          authorId: user.id,
          content: parsed.data.content,
        },
      }),
  );
  revalidatePath(`/dashboard/projects/${projectId}`);
}

// ---------------- Enhancements ----------------

async function addEnhancementImpl(projectId: string, formData: FormData) {
  const user = await requireSession();
  await requireProjectEditor(user, projectId);
  const parsed = workspaceEnhancementCreateSchema.safeParse({
    ...Object.fromEntries(formData),
    title: formData.get("title"),
    description: formData.get("description") || null,
    status: formData.get("status") || "PROPOSED",
    priority: formData.get("priority") || "MEDIUM",
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");

  checkedRange(parsed.data.startDate, parsed.data.targetDate);
  const { expectedVersion, ...fields } = parsed.data;
  void expectedVersion;
  await db.$transaction(async (tx) => {
    const after = await tx.enhancement.create({
      data: {
        ...fields,
        startDate: fields.startDate ? new Date(fields.startDate) : null,
        targetDate: fields.targetDate ? new Date(fields.targetDate) : null,
        completedAt: fields.status === "DONE" ? new Date() : null,
        projectId,
        authorId: user.id,
      },
    });
    await recordAudit(
      tx,
      user,
      "Enhancement added",
      "Enhancement",
      after.id,
      projectId,
      null,
      after,
    );
  });
  revalidatePath(`/dashboard/projects/${projectId}`);
}

async function updateEnhancementImpl(
  id: string,
  projectId: string,
  formData: FormData,
) {
  const user = await requireSession();
  const existing = await db.enhancement.findUnique({ where: { id } });
  if (!existing || existing.projectId !== projectId)
    throw new Error("Not found");
  await requireProjectEditor(user, existing.projectId);
  const parsed = workspaceEnhancementUpdateSchema.safeParse({
    ...Object.fromEntries(formData),
    title: formData.get("title") ?? undefined,
    description: formData.get("description") ?? undefined,
    status: formData.get("status") ?? undefined,
    priority: formData.get("priority") ?? undefined,
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");
  const { expectedVersion, startDate, targetDate, ...fields } = parsed.data;
  const schedule = scheduleReasonSchema.parse({
    reasonCategory: formData.get("scheduleReason") || null,
    note: formData.get("scheduleNote") || null,
  });
  if (movesExistingDate(existing.targetDate, targetDate) && !schedule.reasonCategory)
    throw new Error("Choose why this change's delivery date moved (Schedule change reason).");
  checkedRange(
    startDate === undefined ? existing.startDate : startDate,
    targetDate === undefined ? existing.targetDate : targetDate,
  );
  if (expectedVersion !== undefined && expectedVersion !== existing.version)
    throw new Error(
      "This enhancement changed elsewhere. Reload before saving.",
    );
  await db.$transaction(async (tx) => {
    const after = await tx.enhancement.update({
      where: { id, version: existing.version },
      data: {
        ...fields,
        version: { increment: 1 },
        ...(startDate !== undefined && {
          startDate: startDate ? new Date(startDate) : null,
        }),
        ...(targetDate !== undefined && {
          targetDate: targetDate ? new Date(targetDate) : null,
        }),
        ...(fields.status && {
          completedAt:
            fields.status === "DONE"
              ? (existing.completedAt ?? new Date())
              : null,
        }),
      },
    });
    await recordEnhancementDateChanges(tx, user, projectId, id, existing, after, schedule);
    await recordAudit(
      tx,
      user,
      "Enhancement updated",
      "Enhancement",
      id,
      projectId,
      existing,
      after,
    );
  });
  revalidatePath(`/dashboard/projects/${projectId}`);
}

async function deleteEnhancementImpl(id: string, projectId: string) {
  const user = await requireSession();
  const existing = await db.enhancement.findUnique({ where: { id } });
  if (!existing) return;
  if (existing.projectId !== projectId) throw new Error("Not found");
  await requireProjectEditor(user, existing.projectId);
  await db.$transaction(async (tx) => {
    await tx.enhancement.delete({ where: { id } });
    await recordAudit(
      tx,
      user,
      "Enhancement deleted",
      "Enhancement",
      id,
      projectId,
      existing,
      null,
    );
  });
  revalidatePath(`/dashboard/projects/${projectId}`);
}

// ---------------- Milestones ----------------

async function addMilestoneImpl(projectId: string, formData: FormData) {
  const user = await requireSession();
  await requireProjectEditor(user, projectId);
  const parsed = milestoneCreateSchema.safeParse({
    title: formData.get("title"),
    dueDate: formData.get("dueDate") || null,
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");

  const count = await db.milestone.count({ where: { projectId } });
  await trackChild(
    user,
    projectId,
    "Milestone",
    "Milestone added",
    null,
    (tx) =>
      tx.milestone.create({
        data: {
          projectId,
          title: parsed.data.title,
          dueDate: parseDate(formData.get("dueDate")),
          orderIndex: count,
        },
      }),
  );
  revalidatePath(`/dashboard/projects/${projectId}`);
}

async function toggleMilestoneImpl(
  id: string,
  projectId: string,
  completed: boolean,
) {
  const user = await requireSession();
  const existing = await db.milestone.findUnique({ where: { id } });
  if (!existing || existing.projectId !== projectId)
    throw new Error("Not found");
  await requireProjectEditor(user, existing.projectId);
  z.boolean().parse(completed);
  await trackChild(
    user,
    projectId,
    "Milestone",
    "Milestone completion changed",
    existing,
    (tx) =>
      tx.milestone.update({
        where: { id },
        data: { completed, completedAt: completed ? new Date() : null },
      }),
  );
  revalidatePath(`/dashboard/projects/${projectId}`);
}

async function deleteMilestoneImpl(id: string, projectId: string) {
  const user = await requireSession();
  const existing = await db.milestone.findUnique({ where: { id } });
  if (!existing || existing.projectId !== projectId)
    throw new Error("Not found");
  await requireProjectEditor(user, existing.projectId);
  await trackChild(
    user,
    projectId,
    "Milestone",
    "Milestone deleted",
    existing,
    (tx) => tx.milestone.delete({ where: { id } }),
  );
  revalidatePath(`/dashboard/projects/${projectId}`);
}

// ---------------- Comments ----------------

async function addCommentImpl(projectId: string, formData: FormData) {
  const user = await requireSession();
  await requireProjectEditor(user, projectId);
  const parsed = commentCreateSchema.safeParse({
    content: formData.get("content"),
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");

  await trackChild(user, projectId, "Comment", "Comment added", null, (tx) =>
    tx.comment.create({
      data: { projectId, authorId: user.id, content: parsed.data.content },
    }),
  );
  revalidatePath(`/dashboard/projects/${projectId}`);
}

async function deleteCommentImpl(id: string, projectId: string) {
  const user = await requireSession();
  const existing = await db.comment.findUnique({ where: { id } });
  if (!existing) return;
  if (existing.projectId !== projectId) throw new Error("Not found");
  await requireProjectEditor(user, existing.projectId);
  await trackChild(
    user,
    projectId,
    "Comment",
    "Comment deleted",
    existing,
    (tx) => tx.comment.delete({ where: { id } }),
  );
  revalidatePath(`/dashboard/projects/${projectId}`);
}

// ---------------- Users (admin) ----------------

async function createUserImpl(formData: FormData) {
  const me = await requireSession();
  if (!isAdmin(me.role)) throw new Error("Forbidden");
  const parsed = userCreateSchema.safeParse({
    email: formData.get("email"),
    name: formData.get("name"),
    password: formData.get("password"),
    role: formData.get("role") || "MEMBER",
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");

  const existing = await db.user.findUnique({
    where: { email: parsed.data.email.toLowerCase() },
  });
  if (existing) throw new Error("Email already registered");

  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  await db.user.create({
    data: {
      email: parsed.data.email.toLowerCase(),
      name: parsed.data.name,
      passwordHash,
      role: parsed.data.role,
    },
  });
  revalidatePath("/dashboard/team");
}

async function updateUserImpl(userId: string, formData: FormData) {
  const me = await requireSession();
  if (!isAdmin(me.role)) throw new Error("Forbidden");
  const parsed = userUpdateSchema.safeParse({
    name: formData.get("name") ?? undefined,
    role: formData.get("role") ?? undefined,
    active:
      formData.get("active") === "true"
        ? true
        : formData.get("active") === "false"
          ? false
          : undefined,
    password: formData.get("password") ?? undefined,
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");
  const data: Record<string, unknown> = {};
  if (parsed.data.name !== undefined) data.name = parsed.data.name;
  if (parsed.data.role !== undefined) data.role = parsed.data.role;
  if (parsed.data.active !== undefined) data.active = parsed.data.active;
  if (parsed.data.password)
    data.passwordHash = await bcrypt.hash(parsed.data.password, 12);
  if (
    userId === me.id &&
    ((parsed.data.role && parsed.data.role !== "ADMIN") ||
      parsed.data.active === false)
  ) {
    throw new Error("You cannot demote or deactivate your own account");
  }
  await db.$transaction(
    async (tx) => {
      const target = await tx.user.findUnique({ where: { id: userId } });
      if (!target) throw new Error("User not found");
      if (
        target.active &&
        target.role === "ADMIN" &&
        (parsed.data.active === false ||
          (parsed.data.role && parsed.data.role !== "ADMIN"))
      ) {
        const admins = await tx.user.count({
          where: { active: true, role: "ADMIN" },
        });
        if (admins <= 1)
          throw new Error("Keep at least one active administrator");
      }
      await tx.user.update({ where: { id: userId }, data });
    },
    { isolationLevel: "Serializable" },
  );
  revalidatePath("/dashboard/team");
}

// ---------------- Invitations ----------------

async function createInvitationImpl(
  formData: FormData,
): Promise<{ url: string; email: string } | { error: string }> {
  const me = await requireSession();
  if (!isAdmin(me.role)) return { error: "Admin only" };
  const parsed = inviteCreateSchema.safeParse({
    email: formData.get("email"),
    role: formData.get("role") || "MEMBER",
  });
  if (!parsed.success)
    return { error: parsed.error.issues[0]?.message ?? "Invalid input" };

  const email = parsed.data.email.toLowerCase();
  const existingUser = await db.user.findUnique({ where: { email } });
  if (existingUser) return { error: "A user with this email already exists" };

  const pending = await db.invitation.findFirst({
    where: { email, acceptedAt: null, expiresAt: { gt: new Date() } },
  });
  if (pending) {
    // Re-inviting with a different role updates the pending invite.
    if (pending.role !== parsed.data.role)
      await db.invitation.update({
        where: { id: pending.id },
        data: { role: parsed.data.role },
      });
    revalidatePath("/dashboard/team");
    return { url: inviteUrl(pending.token, await shareOrigin()), email };
  }

  const token = generateInviteToken();
  await db.invitation.create({
    data: {
      email,
      role: parsed.data.role,
      token,
      invitedById: me.id,
      expiresAt: inviteExpiry(),
    },
  });
  revalidatePath("/dashboard/team");
  return { url: inviteUrl(token, await shareOrigin()), email };
}

async function revokeInvitationImpl(id: string) {
  const me = await requireSession();
  if (!isAdmin(me.role)) throw new Error("Forbidden");
  await db.invitation.delete({ where: { id } });
  revalidatePath("/dashboard/team");
}

async function acceptInvitationImpl(token: string, formData: FormData) {
  const parsed = inviteAcceptSchema.safeParse({
    name: formData.get("name"),
    password: formData.get("password"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Invalid input" };
  }
  const invite = await db.invitation.findUnique({ where: { token } });
  if (!invite) return { error: "Invitation not found" };
  if (invite.acceptedAt)
    return { error: "This invitation has already been used" };
  if (invite.expiresAt < new Date())
    return { error: "This invitation has expired" };

  const existing = await db.user.findUnique({ where: { email: invite.email } });
  if (existing)
    return {
      error: "An account with this email already exists. Sign in instead.",
    };

  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  try {
    await db.$transaction(async (tx) => {
      // Claim the invite first so a double submit cannot create two accounts.
      const claimed = await tx.invitation.updateMany({
        where: { id: invite.id, acceptedAt: null },
        data: { acceptedAt: new Date() },
      });
      if (!claimed.count) throw new Error("ALREADY_ACCEPTED");
      const user = await tx.user.create({
        data: {
          email: invite.email,
          name: parsed.data.name,
          passwordHash,
          role: invite.role,
        },
      });
      await tx.invitation.update({
        where: { id: invite.id },
        data: { acceptedUserId: user.id },
      });
    });
  } catch (error) {
    if (
      (error instanceof Error && error.message === "ALREADY_ACCEPTED") ||
      (error instanceof Error && "code" in error && error.code === "P2002")
    )
      return { error: "This invitation has already been used. Sign in instead." };
    throw error;
  }

  await signIn("credentials", {
    email: invite.email,
    password: parsed.data.password,
    redirectTo: "/dashboard",
  });
  return { ok: true };
}

// ---------------- Tags ----------------

async function createTagImpl(formData: FormData) {
  const me = await requireSession();
  if (!isManagerOrAbove(me.role)) throw new Error("Forbidden");
  const parsed = tagCreateSchema.safeParse({
    name: formData.get("name"),
    color: formData.get("color") || undefined,
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");
  await db.tag.upsert({
    where: { name: parsed.data.name },
    update: { color: parsed.data.color ?? undefined },
    create: { name: parsed.data.name, color: parsed.data.color ?? "#94a3b8" },
  });
  revalidatePath("/dashboard/projects");
}

async function setProjectTagsImpl(projectId: string, tagIds: string[]) {
  const user = await requireSession();
  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { members: { select: { id: true } } },
  });
  if (!project) throw new Error("Project not found");
  if (
    !canEditProject({
      viewerRole: user.role,
      viewerId: user.id,
      ownerId: project.ownerId,
      coOwnerId: project.coOwnerId,
      memberIds: project.members.map((m) => m.id),
    })
  ) {
    throw new Error("Forbidden");
  }
  z.array(idSchema).max(100).parse(tagIds);
  await db.$transaction((tx) =>
    reviseProject(
      tx,
      user,
      projectId,
      { tags: { set: tagIds.map((id) => ({ id })) } },
      "Project tags changed",
    ),
  );
  revalidatePath(`/dashboard/projects/${projectId}`);
  revalidatePath("/dashboard/board");
  revalidatePath("/dashboard/manager");
}

// ---------------- Inline quick edits ----------------

async function quickUpdateProjectStatusImpl(
  projectId: string,
  status: ProjectStatus,
) {
  const user = await requireSession();
  const project = await db.project.findUnique({
    where: { id: projectId },
    include: { members: { select: { id: true } } },
  });
  if (!project) throw new Error("Project not found");
  if (
    !canEditProject({
      viewerRole: user.role,
      viewerId: user.id,
      ownerId: project.ownerId,
      coOwnerId: project.coOwnerId,
      memberIds: project.members.map((m) => m.id),
    })
  ) {
    throw new Error("Forbidden");
  }
  const parsedStatus = z
    .enum([
      "PLANNING",
      "IN_PROGRESS",
      "BLOCKED",
      "ON_HOLD",
      "COMPLETED",
      "ARCHIVED",
    ])
    .parse(status);
  await db.$transaction((tx) =>
    reviseProject(
      tx,
      user,
      projectId,
      { status: parsedStatus },
      "Project status changed",
    ),
  );
  revalidatePath("/dashboard");
  revalidatePath("/dashboard/manager");
  revalidatePath("/dashboard/board");
  revalidatePath(`/dashboard/projects/${projectId}`);
}

export type MoveProjectArgs = {
  projectId: string;
  toStatus: ProjectStatus;
  targetCardId?: string | null;
  placement?: Placement;
};

async function moveProjectImpl(args: MoveProjectArgs) {
  const user = await requireSession();
  const parsed = moveProjectSchema.safeParse(args);
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid move");
  const { projectId, toStatus } = parsed.data;
  let targetCardId = parsed.data.targetCardId ?? null;
  const placement: Placement = parsed.data.placement ?? "below";

  await db.$transaction(
    async (tx) => {
      // RBAC re-checked with fresh data INSIDE the transaction so a membership
      // change racing with an in-flight drag can't slip past the gate.
      const project = await tx.project.findUnique({
        where: { id: projectId },
        include: { members: { select: { id: true } } },
      });
      if (!project) throw new Error("Project not found");
      if (
        !canEditProject({
          viewerRole: user.role,
          viewerId: user.id,
          ownerId: project.ownerId,
          coOwnerId: project.coOwnerId,
          memberIds: project.members.map((m) => m.id),
        })
      ) {
        throw new Error("Forbidden");
      }

      const siblings = await tx.project.findMany({
        where: { status: toStatus, id: { not: projectId } },
        orderBy: { orderIndex: "asc" },
        select: { id: true, orderIndex: true },
      });
      // A client-supplied targetCardId that isn't actually in the destination
      // column (stale or forged) is ignored — fall back to appending.
      if (targetCardId && !siblings.some((s) => s.id === targetCardId)) {
        targetCardId = null;
      }
      let before: Sibling | null = null;
      let after: Sibling | null = null;
      if (targetCardId) {
        ({ before, after } = neighbourOrderIndex(
          siblings,
          targetCardId,
          placement,
        ));
      }
      let newOrderIndex = midpoint(before, after, siblings);
      if (needsRebalance(before, after)) {
        // Parallelize the re-spread so N updates cost ~1 round-trip, not N —
        // critical over the high-latency remote DB where serial awaits time out.
        await Promise.all(
          siblings.map((s, i) =>
            tx.project.update({
              where: { id: s.id },
              data: { orderIndex: i * ORDER_STEP },
            }),
          ),
        );
        const beforeIdx = before
          ? siblings.findIndex((s) => s.id === before.id)
          : -1;
        const afterIdx = after
          ? siblings.findIndex((s) => s.id === after.id)
          : -1;
        if (beforeIdx >= 0 && afterIdx >= 0) {
          newOrderIndex = (beforeIdx * ORDER_STEP + afterIdx * ORDER_STEP) / 2;
        } else if (beforeIdx >= 0) {
          newOrderIndex = beforeIdx * ORDER_STEP + ORDER_STEP / 2;
        } else if (afterIdx >= 0) {
          newOrderIndex = afterIdx * ORDER_STEP - ORDER_STEP / 2;
        } else {
          newOrderIndex = 0;
        }
      }

      const data: Prisma.ProjectUpdateInput = {
        status: toStatus,
        orderIndex: newOrderIndex,
      };
      if (toStatus === "COMPLETED" && project.status !== "COMPLETED") {
        data.actualEndDate = new Date();
      } else if (toStatus !== "COMPLETED" && project.status === "COMPLETED") {
        data.actualEndDate = null;
      }
      await reviseProject(tx, user, projectId, data, "Project moved on board");
    },
    { timeout: 15000 },
  );

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/manager");
  revalidatePath("/dashboard/board");
  revalidatePath(`/dashboard/projects/${projectId}`);
}

// ---------------- Tasks ----------------

async function createTaskImpl(projectId: string, formData: FormData) {
  const user = await requireSession();
  await requireProjectEditor(user, projectId);
  // "Whoever is free" picks the least-loaded teammate who is not on leave.
  if (formData.get("assigneeId") === FREE_PERSON) {
    const free = pickFree(await teamAvailability(db));
    if (!free) throw new Error("Nobody is free right now. Choose an owner instead.");
    formData.set("assigneeId", free.id);
  }
  const parsed = reportCreateSchema.safeParse({
    reportUrl: formData.get("reportUrl") || null,
    estimatedHours: formData.get("estimatedHours") || null,
    kind: formData.get("kind") || undefined,
    statusNote: formData.get("statusNote") || null,
    savedHours: formData.get("savedHours") || null,
    title: formData.get("title"),
    description: formData.get("description") || null,
    status: formData.get("status") || "TODO",
    priority: formData.get("priority") || "MEDIUM",
    storyPoints: formData.get("storyPoints") || undefined,
    dueDate: formData.get("dueDate") || null,
    assigneeId: formData.get("assigneeId") || null,
    parentId: formData.get("parentId") || null,
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");

  if (parsed.data.assigneeId)
    await assertAssignablePeople([parsed.data.assigneeId]);
  if (parsed.data.parentId) {
    const parent = await db.task.findUnique({
      where: { id: parsed.data.parentId },
    });
    if (!parent || parent.projectId !== projectId)
      throw new Error("Invalid parent task");
  }

  // Read-then-append in one transaction (TOCTOU guard, same as createProject).
  await db.$transaction(async (tx) => {
    const last = await tx.task.findFirst({
      where: { projectId, status: parsed.data.status },
      orderBy: { orderIndex: "desc" },
      select: { orderIndex: true },
    });
    const brandId = await resolveBrandId(tx, formData);
    const report = await tx.task.create({
      data: {
        projectId,
        brandId: brandId ?? null,
        kind: parsed.data.kind ?? "REPORT",
        savedHours: parsed.data.savedHours ?? null,
        statusNote: parsed.data.statusNote ?? null,
        statusChangedAt: new Date(),
        completedAt: parsed.data.status === "DONE" ? new Date() : null,
        reportUrl: parsed.data.reportUrl,
        estimatedHours: parsed.data.estimatedHours,
        title: parsed.data.title,
        description: parsed.data.description ?? null,
        status: parsed.data.status,
        priority: parsed.data.priority,
        storyPoints: parsed.data.storyPoints ?? null,
        dueDate: parsed.data.dueDate ? new Date(parsed.data.dueDate) : null,
        assigneeId: parsed.data.assigneeId ?? null,
        reporterId: user.id,
        parentId: parsed.data.parentId ?? null,
        orderIndex: last ? last.orderIndex + ORDER_STEP : 0,
      },
    });
    await recordAudit(
      tx,
      user,
      "Report created",
      "Report",
      report.id,
      projectId,
      null,
      report,
    );
  });
  revalidatePath(`/dashboard/projects/${projectId}`);
  revalidatePath("/dashboard/reports");
  revalidatePath("/dashboard/reports/board");
  revalidatePath("/dashboard");
}

async function updateTaskImpl(taskId: string, formData: FormData) {
  const me = await requireSession();
  // RBAC: project editor, or the task's reporter/assignee (mirrors moveTask).
  // This action previously only checked the session, letting any signed-in
  // user edit any task (OH-08).
  const task = await db.task.findUnique({
    where: { id: taskId },
    include: { project: { include: { members: { select: { id: true } } } } },
  });
  if (!task) throw new Error("Task not found");
  const taskOwnership = task.reporterId === me.id || task.assigneeId === me.id;
  const projectEditAllowed = canEditProject({
    viewerRole: me.role,
    viewerId: me.id,
    ownerId: task.project.ownerId,
    coOwnerId: task.project.coOwnerId,
    memberIds: task.project.members.map((m) => m.id),
  });
  if (!projectEditAllowed && !taskOwnership) throw new Error("Forbidden");

  const parsed = reportUpdateSchema.safeParse({
    ...(formData.has("expectedVersion") && {
      expectedVersion: formData.get("expectedVersion"),
    }),
    ...(formData.has("reportUrl") && { reportUrl: formData.get("reportUrl") }),
    ...(formData.has("estimatedHours") && {
      estimatedHours: formData.get("estimatedHours"),
    }),
    ...(formData.has("kind") && { kind: formData.get("kind") }),
    ...(formData.has("savedHours") && {
      savedHours: formData.get("savedHours"),
    }),
    ...(formData.has("statusNote") && {
      statusNote: formData.get("statusNote"),
    }),
    title: formData.get("title") ?? undefined,
    description: formData.get("description") ?? undefined,
    status: formData.get("status") ?? undefined,
    priority: formData.get("priority") ?? undefined,
    storyPoints: formData.has("storyPoints")
      ? formData.get("storyPoints") || null
      : undefined,
    dueDate: formData.get("dueDate") ?? undefined,
    assigneeId: formData.has("assigneeId")
      ? formData.get("assigneeId") || null
      : undefined,
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");

  if (
    parsed.data.assigneeId !== undefined &&
    parsed.data.assigneeId !== task.assigneeId &&
    !projectEditAllowed &&
    task.reporterId !== me.id
  )
    throw new Error(
      "Only the reporter or a project editor can reassign this report",
    );
  if (parsed.data.assigneeId && parsed.data.assigneeId !== task.assigneeId)
    await assertAssignablePeople([parsed.data.assigneeId]);
  if (
    parsed.data.expectedVersion !== undefined &&
    parsed.data.expectedVersion !== task.version
  )
    throw new Error("This report changed elsewhere. Reload before saving.");
  const completing = parsed.data.status === "DONE" && task.status !== "DONE";
  const reopening =
    parsed.data.status &&
    parsed.data.status !== "DONE" &&
    task.status === "DONE";

  const data: Record<string, unknown> = {};
  if (parsed.data.title !== undefined) data.title = parsed.data.title;
  if (parsed.data.description !== undefined)
    data.description = parsed.data.description ?? null;
  if (parsed.data.status !== undefined) data.status = parsed.data.status;
  if (parsed.data.priority !== undefined) data.priority = parsed.data.priority;
  if (parsed.data.storyPoints !== undefined)
    data.storyPoints = parsed.data.storyPoints ?? null;
  if (parsed.data.dueDate !== undefined)
    data.dueDate = parsed.data.dueDate ? new Date(parsed.data.dueDate) : null;
  if (parsed.data.assigneeId !== undefined)
    data.assigneeId =
      parsed.data.assigneeId === "" ? null : parsed.data.assigneeId;
  if (completing) data.completedAt = new Date();
  if (reopening) data.completedAt = null;

  if (parsed.data.reportUrl !== undefined)
    data.reportUrl = parsed.data.reportUrl;
  if (parsed.data.estimatedHours !== undefined)
    data.estimatedHours = parsed.data.estimatedHours;
  if (parsed.data.kind !== undefined) data.kind = parsed.data.kind;
  if (parsed.data.savedHours !== undefined)
    data.savedHours = parsed.data.savedHours;
  if (parsed.data.statusNote !== undefined)
    data.statusNote = parsed.data.statusNote ?? null;
  if (parsed.data.status !== undefined && parsed.data.status !== task.status)
    data.statusChangedAt = new Date();
  await db.$transaction(async (tx) => {
    const brandId = await resolveBrandId(tx, formData);
    if (brandId !== undefined) data.brandId = brandId;
    const after = await tx.task.update({
      where: { id: taskId, version: task.version },
      data: { ...data, version: { increment: 1 } },
    });
    await recordAudit(
      tx,
      me,
      "Report updated",
      "Report",
      taskId,
      task.projectId,
      task,
      after,
    );
  });
  revalidatePath(`/dashboard/projects/${task.projectId}`);
  revalidatePath("/dashboard/reports");
  revalidatePath("/dashboard/reports/board");
  revalidatePath("/dashboard");
}

async function quickChangeTaskStatusImpl(
  taskId: string,
  status: TaskStatus,
) {
  const user = await requireSession();
  const parsedStatus = TaskStatusEnum.safeParse(status);
  if (!parsedStatus.success) throw new Error("Invalid status");

  const task = await db.task.findUnique({
    where: { id: taskId },
    include: { project: { include: { members: { select: { id: true } } } } },
  });
  if (!task) throw new Error("Task not found");

  // RBAC: project editor, or the task's reporter/assignee (mirrors moveTask).
  const projectEditAllowed = canEditProject({
    viewerRole: user.role,
    viewerId: user.id,
    ownerId: task.project.ownerId,
    coOwnerId: task.project.coOwnerId,
    memberIds: task.project.members.map((m) => m.id),
  });
  const taskOwnership =
    task.reporterId === user.id || task.assigneeId === user.id;
  if (!projectEditAllowed && !taskOwnership) throw new Error("Forbidden");

  // Re-read status inside the transaction so the completedAt side-effect can't
  // be computed from a stale snapshot under concurrent status changes.
  await db.$transaction(async (tx) => {
    const fresh = await tx.task.findUnique({
      where: { id: taskId },
      select: { status: true, completedAt: true },
    });
    if (!fresh) throw new Error("Task not found");
    const completedAt =
      status === "DONE"
        ? new Date()
        : fresh.status === "DONE"
          ? null
          : fresh.completedAt;
    const after = await tx.task.update({
      where: { id: taskId },
      data: {
        status,
        completedAt,
        version: { increment: 1 },
        ...(fresh.status !== status && { statusChangedAt: new Date() }),
      },
    });
    await recordAudit(
      tx,
      user,
      "Report status changed",
      "Report",
      taskId,
      task.projectId,
      task,
      after,
    );
  });

  revalidatePath(`/dashboard/projects/${task.projectId}`);
  revalidatePath("/dashboard/reports");
  revalidatePath("/dashboard/reports/board");
  revalidatePath("/dashboard");
}

export type MoveTaskArgs = {
  taskId: string;
  toStatus: TaskStatus;
  targetCardId?: string | null;
  placement?: Placement;
  // optional: when swimlanes are enabled, reassign on lane drop
  toAssigneeId?: string | null;
};

async function moveTaskImpl(args: MoveTaskArgs) {
  const user = await requireSession();
  const parsed = moveTaskSchema.safeParse(args);
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid move");
  const { taskId, toStatus } = parsed.data;
  let targetCardId = parsed.data.targetCardId ?? null;
  const placement: Placement = parsed.data.placement ?? "below";
  const reassign = parsed.data.toAssigneeId !== undefined;

  let projectId = "";
  await db.$transaction(
    async (tx) => {
      // RBAC re-checked with fresh data INSIDE the transaction (reporter/assignee
      // or membership can change mid-drag).
      const task = await tx.task.findUnique({
        where: { id: taskId },
        include: {
          project: { include: { members: { select: { id: true } } } },
        },
      });
      if (!task) throw new Error("Task not found");
      projectId = task.projectId;

      const projectEditAllowed = canEditProject({
        viewerRole: user.role,
        viewerId: user.id,
        ownerId: task.project.ownerId,
        coOwnerId: task.project.coOwnerId,
        memberIds: task.project.members.map((m) => m.id),
      });
      const taskOwnership =
        task.reporterId === user.id || task.assigneeId === user.id;
      if (!projectEditAllowed && !taskOwnership) {
        throw new Error("Forbidden");
      }

      const siblings = await tx.task.findMany({
        where: {
          projectId: task.projectId,
          status: toStatus,
          id: { not: taskId },
        },
        orderBy: { orderIndex: "asc" },
        select: { id: true, orderIndex: true },
      });
      // Ignore a targetCardId that isn't in this project+column (stale/forged).
      if (targetCardId && !siblings.some((s) => s.id === targetCardId)) {
        targetCardId = null;
      }
      let before: Sibling | null = null;
      let after: Sibling | null = null;
      if (targetCardId) {
        ({ before, after } = neighbourOrderIndex(
          siblings,
          targetCardId,
          placement,
        ));
      }
      let newOrderIndex = midpoint(before, after, siblings);
      if (needsRebalance(before, after)) {
        await Promise.all(
          siblings.map((s, i) =>
            tx.task.update({
              where: { id: s.id },
              data: { orderIndex: i * ORDER_STEP },
            }),
          ),
        );
        const beforeIdx = before
          ? siblings.findIndex((s) => s.id === before.id)
          : -1;
        const afterIdx = after
          ? siblings.findIndex((s) => s.id === after.id)
          : -1;
        if (beforeIdx >= 0 && afterIdx >= 0) {
          newOrderIndex = (beforeIdx * ORDER_STEP + afterIdx * ORDER_STEP) / 2;
        } else if (beforeIdx >= 0) {
          newOrderIndex = beforeIdx * ORDER_STEP + ORDER_STEP / 2;
        } else if (afterIdx >= 0) {
          newOrderIndex = afterIdx * ORDER_STEP - ORDER_STEP / 2;
        } else {
          newOrderIndex = 0;
        }
      }

      const data: Prisma.TaskUpdateInput = {
        status: toStatus,
        orderIndex: newOrderIndex,
        ...(toStatus !== task.status && { statusChangedAt: new Date() }),
      };
      if (toStatus === "DONE" && task.status !== "DONE") {
        data.completedAt = new Date();
      } else if (toStatus !== "DONE" && task.status === "DONE") {
        data.completedAt = null;
      }
      if (reassign) {
        // Project editors or the reporter may reassign on lane drop
        if (!projectEditAllowed && task.reporterId !== user.id) {
          throw new Error(
            "Only the reporter or a project editor can reassign this task",
          );
        }
        if (
          parsed.data.toAssigneeId &&
          parsed.data.toAssigneeId !== task.assigneeId
        )
          await assertAssignablePeople([parsed.data.toAssigneeId], tx);
        data.assignee = parsed.data.toAssigneeId
          ? { connect: { id: parsed.data.toAssigneeId } }
          : { disconnect: true };
      }
      const reportAfter = await tx.task.update({
        where: { id: taskId },
        data: { ...data, version: { increment: 1 } },
      });
      await recordAudit(
        tx,
        user,
        "Report moved on board",
        "Report",
        taskId,
        task.projectId,
        task,
        reportAfter,
      );
    },
    { timeout: 15000 },
  );

  revalidatePath(`/dashboard/projects/${projectId}`);
  revalidatePath("/dashboard/reports");
  revalidatePath("/dashboard/reports/board");
  revalidatePath("/dashboard");
}

async function quickAssignTaskImpl(
  taskId: string,
  assigneeId: string | null,
) {
  const me = await requireSession();
  // RBAC: project editor or the reporter — previously any signed-in user could
  // reassign any task (IDOR).
  const task = await db.task.findUnique({
    where: { id: taskId },
    include: { project: { include: { members: { select: { id: true } } } } },
  });
  if (!task) throw new Error("Task not found");
  const projectEditAllowed = canEditProject({
    viewerRole: me.role,
    viewerId: me.id,
    ownerId: task.project.ownerId,
    coOwnerId: task.project.coOwnerId,
    memberIds: task.project.members.map((m) => m.id),
  });
  if (!projectEditAllowed && task.reporterId !== me.id)
    throw new Error("Forbidden");
  z.string().cuid().nullable().parse(assigneeId);
  if (assigneeId && assigneeId !== task.assigneeId)
    await assertAssignablePeople([assigneeId]);
  await trackChild(
    me,
    task.projectId,
    "Report",
    "Report reassigned",
    task,
    (tx) =>
      tx.task.update({
        where: { id: taskId },
        data: { assigneeId: assigneeId || null, version: { increment: 1 } },
      }),
  );
  revalidatePath(`/dashboard/projects/${task.projectId}`);
  revalidatePath("/dashboard/reports");
  revalidatePath("/dashboard/reports/board");
}

async function deleteTaskImpl(taskId: string) {
  const me = await requireSession();
  const task = await db.task.findUnique({ where: { id: taskId } });
  if (!task) return;
  if (
    task.reporterId !== me.id &&
    task.assigneeId !== me.id &&
    !isManagerOrAbove(me.role)
  )
    throw new Error("Forbidden");
  await db.$transaction(async (tx) => {
    await tx.task.delete({ where: { id: taskId } });
    await recordAudit(
      tx,
      me,
      "Report deleted",
      "Report",
      taskId,
      task.projectId,
      task,
      null,
    );
  });
  revalidatePath(`/dashboard/projects/${task.projectId}`);
  revalidatePath("/dashboard/reports");
  revalidatePath("/dashboard/reports/board");
}

// ---------------- Project favorites (pins) ----------------

async function toggleProjectFavoriteImpl(projectId: string) {
  const user = await requireSession();
  await requireProjectEditor(user, projectId);
  const existing = await db.user.findUnique({
    where: { id: user.id },
    select: {
      favoriteProjects: { where: { id: projectId }, select: { id: true } },
    },
  });
  const isFav = (existing?.favoriteProjects.length ?? 0) > 0;
  await db.user.update({
    where: { id: user.id },
    data: {
      favoriteProjects: isFav
        ? { disconnect: { id: projectId } }
        : { connect: { id: projectId } },
    },
  });
  revalidatePath("/dashboard");
  revalidatePath(`/dashboard/projects/${projectId}`);
  revalidatePath("/dashboard/manager");
  revalidatePath("/dashboard/board");
}

// ---------------- Project members ----------------

async function setProjectMembersImpl(projectId: string, userIds: string[]) {
  const user = await requireSession();
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { id: true, ownerId: true, members: { select: { id: true } } },
  });
  if (!project) throw new Error("Project not found");
  // Tighter than canEditProject — only the owner or a manager+ can change the
  // member roster. Regular members can edit project content but not membership.
  if (!isManagerOrAbove(user.role) && project.ownerId !== user.id) {
    throw new Error("Only the project owner or a manager can change members");
  }
  z.array(idSchema).max(200).parse(userIds);
  const existingIds = new Set(project.members.map((person) => person.id));
  await assertAssignablePeople(userIds.filter((id) => !existingIds.has(id)));
  await db.$transaction((tx) =>
    reviseProject(
      tx,
      user,
      projectId,
      { members: { set: userIds.map((id) => ({ id })) } },
      "Project collaborators changed",
    ),
  );
  revalidatePath(`/dashboard/projects/${projectId}`);
  revalidatePath("/dashboard/manager");
  revalidatePath("/dashboard/board");
}

// ---------------- Pages (Notion wiki) ----------------

async function createPageFromTemplateImpl(templateKey: string) {
  const user = await requireSession();
  const { getTemplate } = await import("@/lib/pageTemplates");
  const tpl = getTemplate(templateKey);
  const siblingCount = await db.page.count({
    where: { parentId: null, archived: false },
  });
  const page = await db.page.create({
    data: {
      title: tpl.title,
      emoji: tpl.emoji,
      content: tpl.content as never,
      authorId: user.id,
      orderIndex: siblingCount,
    },
  });
  revalidatePath("/dashboard/pages");
  redirect(`/dashboard/pages/${page.id}`);
}

async function createPageImpl(formData: FormData) {
  const user = await requireSession();
  const parsed = pageCreateSchema.safeParse({
    title: formData.get("title") || "Untitled",
    emoji: formData.get("emoji") || null,
    parentId: formData.get("parentId") || null,
    content: null,
  });
  if (!parsed.success)
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid input");

  const siblingCount = await db.page.count({
    where: { parentId: parsed.data.parentId ?? null, archived: false },
  });
  const page = await db.page.create({
    data: {
      title: parsed.data.title,
      emoji: parsed.data.emoji ?? null,
      parentId: parsed.data.parentId ?? null,
      authorId: user.id,
      orderIndex: siblingCount,
    },
  });
  revalidatePath("/dashboard/pages");
  redirect(`/dashboard/pages/${page.id}`);
}

async function savePageImpl(
  pageId: string,
  input: unknown,
): Promise<{ updatedAt: string } | { error: string; conflict: boolean }> {
  const user = await requireSession();
  await requirePageEditor(user, pageId);
  const parsed = pageSaveSchema.safeParse(input);
  if (!parsed.success)
    return {
      error: parsed.error.issues[0]?.message ?? "Invalid page",
      conflict: false,
    };
  const { expectedUpdatedAt, ...data } = parsed.data;
  const expected = new Date(expectedUpdatedAt);
  const updatedAt = new Date(Math.max(Date.now(), expected.getTime() + 1));
  const result = await db.page.updateMany({
    where: {
      id: pageId,
      archived: false,
      updatedAt: expected,
      ...(!isManagerOrAbove(user.role) && { authorId: user.id }),
    },
    data: { ...data, content: data.content ?? [], updatedAt },
  });
  if (!result.count)
    return {
      error: "This page changed elsewhere. Reload before saving your draft.",
      conflict: true,
    };
  revalidatePath("/dashboard/pages");
  return { updatedAt: updatedAt.toISOString() };
}

async function archivePageImpl(pageId: string) {
  const me = await requireSession();
  const page = await db.page.findUnique({ where: { id: pageId } });
  if (!page) return;
  if (page.authorId !== me.id && !isManagerOrAbove(me.role))
    throw new Error("Forbidden");
  await db.page.update({ where: { id: pageId }, data: { archived: true } });
  revalidatePath("/dashboard/pages");
  redirect("/dashboard/pages");
}

async function changeOwnPasswordImpl(formData: FormData) {
  const me = await requireSession();
  const { current, next } = passwordChangeSchema.parse({
    current: formData.get("current"),
    next: formData.get("next"),
  });
  const user = await db.user.findUnique({ where: { id: me.id } });
  if (!user) throw new Error("Account missing");
  const ok = await bcrypt.compare(current, user.passwordHash);
  if (!ok) throw new Error("Current password is wrong");
  const passwordHash = await bcrypt.hash(next, 12);
  await db.user.update({ where: { id: me.id }, data: { passwordHash } });
  revalidatePath("/dashboard/settings");
}

// ---------------- Weekly planning and daily adjustments ----------------

function requirePlanOwner(user: { id: string }, plan: { userId: string }) {
  if (user.id !== plan.userId)
    throw new Error("Only the person doing the work can change their plan");
}
function checkTime(startTime: string | undefined, hours: number | undefined) {
  if (startTime === undefined || hours === undefined) return;
  const [hour, minute] = startTime.split(":").map(Number);
  if (hour * 60 + minute + hours * 60 > 1440)
    throw new Error("Work must finish within the same day");
}
async function saveWorkPlanImpl(planId: string | null, fd: FormData) {
  const user = await requireSession();
  const parsed = workPlanSchema.parse({
    ...Object.fromEntries(fd),
    weekdays: fd.getAll("weekdays"),
  });
  if (dateKey(weekStart(new Date(parsed.weekStart))) !== parsed.weekStart)
    throw new Error("Choose the Sunday that starts the week");
  checkTime(parsed.startTime, parsed.hours);
  await requireProjectEditor(user, parsed.projectId);
  await db.$transaction(async (tx) => {
    const before = planId
      ? await tx.workPlan.findUnique({ where: { id: idSchema.parse(planId) } })
      : null;
    if (planId && !before) throw new Error("Plan not found");
    if (before) requirePlanOwner(user, before);
    const { expectedVersion, weekStart: start, ...fields } = parsed;
    if (before && expectedVersion !== before.version)
      throw new Error("This plan changed elsewhere. Reload before saving.");
    const after = before
      ? await tx.workPlan.update({
          where: { id: before.id, version: before.version },
          data: { ...fields, version: { increment: 1 } },
        })
      : await tx.workPlan.create({
          data: { ...fields, weekStart: new Date(start), userId: user.id },
        });
    await recordAudit(
      tx,
      user,
      before ? "Weekly plan updated" : "Weekly plan created",
      "WorkPlan",
      after.id,
      after.projectId,
      before,
      after,
    );
  });
  refreshWorkspace();
}
async function deleteWorkPlanImpl(id: string, expectedVersion: number) {
  const user = await requireSession();
  idSchema.parse(id);
  z.number().int().positive().parse(expectedVersion);
  await db.$transaction(async (tx) => {
    const before = await tx.workPlan.findUniqueOrThrow({ where: { id } });
    requirePlanOwner(user, before);
    await tx.workPlan.delete({ where: { id, version: expectedVersion } });
    await recordAudit(
      tx,
      user,
      "Weekly plan removed",
      "WorkPlan",
      id,
      before.projectId,
      before,
      null,
    );
  });
  refreshWorkspace();
}
async function saveDailyOverrideImpl(planId: string, fd: FormData) {
  const user = await requireSession();
  idSchema.parse(planId);
  const input = dailyOverrideSchema.parse({
    ...Object.fromEntries(fd),
    skipped: fd.get("skipped") === "on",
    note: fd.get("note") || null,
    expectedUpdatedAt: fd.get("expectedUpdatedAt") || null,
  });
  checkTime(input.startTime, input.hours);
  await requireProjectEditor(user, input.projectId);
  await db.$transaction(
    async (tx) => {
      const plan = await tx.workPlan.findUniqueOrThrow({
        where: { id: planId },
      });
      requirePlanOwner(user, plan);
      const date = new Date(input.date);
      if (
        date < plan.weekStart ||
        date >= addDays(plan.weekStart, 7) ||
        !plan.weekdays.includes(date.getUTCDay())
      )
        throw new Error("This day is outside the weekly plan");
      const before = await tx.dailyOverride.findUnique({
        where: { planId_date: { planId, date } },
      });
      if ((before?.updatedAt.toISOString() ?? null) !== input.expectedUpdatedAt)
        throw new Error("This day changed elsewhere. Reload before saving.");
      const { expectedUpdatedAt, ...fields } = input;
      void expectedUpdatedAt;
      const data = {
        ...fields,
        hours: fields.hours ?? before?.hours ?? plan.hours,
        startTime: fields.startTime ?? before?.startTime ?? plan.startTime,
        date,
      };
      const after = await tx.dailyOverride.upsert({
        where: { planId_date: { planId, date } },
        create: { ...data, planId },
        update: data,
      });
      await recordAudit(
        tx,
        user,
        input.skipped ? "Planned day skipped" : "Daily work adjusted",
        "DailyOverride",
        after.id,
        input.projectId,
        before ?? plan,
        after,
      );
    },
    { isolationLevel: "Serializable" },
  );
  refreshWorkspace();
}
async function resetDailyOverrideImpl(id: string, updatedAt: string) {
  const user = await requireSession();
  idSchema.parse(id);
  z.iso.datetime().parse(updatedAt);
  await db.$transaction(async (tx) => {
    const before = await tx.dailyOverride.findUniqueOrThrow({
      where: { id },
      include: { plan: true },
    });
    requirePlanOwner(user, before.plan);
    await tx.dailyOverride.delete({
      where: { id, updatedAt: new Date(updatedAt) },
    });
    await recordAudit(
      tx,
      user,
      "Daily work reset to weekly plan",
      "DailyOverride",
      id,
      before.projectId,
      before,
      before.plan,
    );
  });
  refreshWorkspace();
}
async function copyPreviousWeekImpl(week: string) {
  const user = await requireSession();
  z.iso.date().parse(week);
  const start = weekStart(new Date(week));
  await db.$transaction(
    async (tx) => {
      if (
        await tx.workPlan.count({
          where: { userId: user.id, weekStart: start },
        })
      )
        throw new Error(
          "This week already has a plan. Edit the existing plan instead.",
        );
      const previous = await tx.workPlan.findMany({
        where: {
          userId: user.id,
          weekStart: addDays(start, -7),
          project: {
            AND: [projectAccessWhere(user)],
            status: { not: "ARCHIVED" },
          },
        },
      });
      if (!previous.length)
        throw new Error("There is no plan in the previous week to copy");
      for (const plan of previous) {
        const weekdays = plan.weekdays.filter((d) => d > 0 && d < 6);
        if (!weekdays.length) continue;
        const after = await tx.workPlan.create({
          data: {
            userId: user.id,
            projectId: plan.projectId,
            weekStart: start,
            title: plan.title,
            weekdays,
            hours: plan.hours,
            startTime: plan.startTime,
          },
        });
        await recordAudit(
          tx,
          user,
          "Previous week copied",
          "WorkPlan",
          after.id,
          after.projectId,
          null,
          after,
        );
      }
    },
    { isolationLevel: "Serializable" },
  );
  refreshWorkspace();
}

// ---------------- Manager intake links and request pool ----------------

async function requireManager() {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) throw new Error("Managers only");
  return user;
}
async function createRequestLinkImpl(fd: FormData): Promise<void> {
  const user = await requireManager();
  const parsed = requestLinkSchema.parse(Object.fromEntries(fd));
  await db.requestLink.create({
    data: {
      label: parsed.label,
      recipientEmail: parsed.recipientEmail?.toLowerCase() ?? null,
      token: randomBytes(32).toString("hex"),
      managerId: user.id,
      expiresAt: addDays(new Date(), parsed.days),
    },
  });
  refreshWorkspace();
}
async function revokeRequestLinkImpl(id: string) {
  const user = await requireManager();
  idSchema.parse(id);
  const link = await db.requestLink.findUniqueOrThrow({ where: { id } });
  if (link.managerId !== user.id && !isAdmin(user.role))
    throw new Error(
      "Only the creator or an administrator can revoke this link",
    );
  await db.requestLink.update({
    where: { id },
    data: { revokedAt: new Date() },
  });
  refreshWorkspace();
}
async function submitProjectRequestImpl(
  token: string,
  fd: FormData,
): Promise<{ ok: true } | { error: string }> {
  const tokenCheck = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .safeParse(token);
  if (!tokenCheck.success || formText(fd, "website"))
    return { error: "Invalid request" };
  const parsed = publicRequestSchema.safeParse({
    ...Object.fromEntries(fd),
    existingProject: fd.get("existingProject") || null,
  });
  if (!parsed.success)
    return { error: parsed.error.issues[0]?.message ?? "Check the form" };
  try {
    const upload = await readSopUpload(fd.get("sopFile"));
    await db.$transaction(
      async (tx) => {
        const link = await tx.requestLink.findUnique({
          where: { token },
          include: { manager: { select: { active: true, role: true } } },
        });
        if (
          !link ||
          link.revokedAt ||
          link.expiresAt <= new Date() ||
          !link.manager.active ||
          !isManagerOrAbove(link.manager.role)
        )
          throw new Error("This form link is no longer available");
        if (
          link.recipientEmail &&
          link.recipientEmail !== parsed.data.submitterEmail.toLowerCase()
        )
          throw new Error("Use the email address this form was prepared for");
        const recent = await tx.projectRequest.count({
          where: {
            linkId: link.id,
            createdAt: { gt: new Date(Date.now() - 3600_000) },
          },
        });
        if (recent >= 20)
          throw new Error(
            "This link has received many requests. Try again later or contact the manager.",
          );
        // Repeated clicks do not create duplicate requests.
        const duplicate = await tx.projectRequest.findFirst({
          where: {
            ...parsed.data,
            linkId: link.id,
            submitterEmail: parsed.data.submitterEmail.toLowerCase(),
            requestedDate: parsed.data.requestedDate
              ? new Date(parsed.data.requestedDate)
              : null,
            sopFileSha256: upload?.sopFileSha256 ?? null,
            createdAt: { gt: new Date(Date.now() - 300_000) },
          },
          select: { id: true },
        });
        if (!duplicate)
          await tx.projectRequest.create({
            data: {
              ...parsed.data,
              ...upload,
              requestedDate: parsed.data.requestedDate
                ? new Date(parsed.data.requestedDate)
                : null,
              submitterEmail: parsed.data.submitterEmail.toLowerCase(),
              linkId: link.id,
            },
          });
      },
      { isolationLevel: "Serializable" },
    );
    refreshWorkspace();
    return { ok: true };
  } catch (error) {
    return {
      error:
        error instanceof Error && !error.message.includes("Prisma")
          ? error.message
          : "Could not submit the form. Please try again.",
    };
  }
}
async function decideProjectRequestImpl(fd: FormData) {
  const user = await requireManager();
  const parsed = requestDecisionSchema.parse({
    ...Object.fromEntries(fd),
    ownerId: fd.get("ownerId") || null,
    sourceProjectId: fd.get("sourceProjectId") || null,
    notes: fd.get("notes") || "",
  });
  if (parsed.decision === "ASSIGN" && !parsed.ownerId)
    throw new Error("Choose a project owner before assigning");
  if (parsed.ownerId)
    await checkProjectPeople(
      user,
      parsed.ownerId,
      null,
      parsed.sourceProjectId,
    );
  await db.$transaction(
    async (tx) => {
      const request = await tx.projectRequest.findUniqueOrThrow({
        where: { id: parsed.requestId },
        select: requestDetailsSelect,
      });
      if (request.projectId)
        throw new Error(
          "This request has already been assigned. Open its project to make changes.",
        );
      if (request.version !== parsed.expectedVersion)
        throw new Error(
          "This request changed elsewhere. Reload before saving.",
        );
      let projectId: string | null = null;
      if (parsed.decision === "ASSIGN" && parsed.ownerId) {
        const project = await tx.project.create({
          data: {
            title: request.title,
            summary: request.description.slice(0, 500),
            description: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: request.description, styles: {} },
                ],
              },
            ],
            ownerId: parsed.ownerId,
            projectType: request.projectType,
            sourceProjectId: parsed.sourceProjectId,
            estimatedHours: request.estimatedHours,
            savedHours: request.savedHours,
            department: request.department,
            subTeam: request.subTeam,
            targetDate: request.requestedDate,
            priority: request.priority,
          },
        });
        projectId = project.id;
        await saveProjectRevision(
          tx,
          project.id,
          user,
          "Created from manager request pool",
        );
        await recordAudit(
          tx,
          user,
          "Request assigned as project",
          "Project",
          project.id,
          project.id,
          null,
          project,
        );
      }
      const after = await tx.projectRequest.update({
        where: { id: request.id, version: request.version },
        select: requestDetailsSelect,
        data: {
          status:
            parsed.decision === "ASSIGN"
              ? "ASSIGNED"
              : parsed.decision === "REJECT"
                ? "REJECTED"
                : "PENDING",
          managerNotes: parsed.notes,
          projectId,
          version: { increment: 1 },
        },
      });
      await recordAudit(
        tx,
        user,
        "Request reviewed",
        "ProjectRequest",
        request.id,
        projectId,
        request,
        after,
      );
    },
    { isolationLevel: "Serializable" },
  );
  refreshWorkspace();
}

// ---------------- Fiscal configuration and project version restore ----------------

async function saveFiscalConfigImpl(fd: FormData) {
  const user = await requireManager();
  const parsed = fiscalConfigSchema.parse(Object.fromEntries(fd));
  if (companyFiscalCalendar(parsed.year))
    throw new Error(
      "This year uses the supplied official company calendar and cannot be realigned.",
    );
  if (new Date(parsed.startDate).getUTCDay() !== 0)
    throw new Error("The fiscal year must start on Sunday");
  await db.fiscalYearConfig.upsert({
    where: { year: parsed.year },
    create: { ...parsed, startDate: new Date(parsed.startDate) },
    update: { startDate: new Date(parsed.startDate), weeks: parsed.weeks },
  });
  await db.auditLog.create({
    data: {
      userId: user.id,
      action: "Fiscal calendar configured",
      entity: "FiscalYearConfig",
      entityId: String(parsed.year),
      meta: parsed,
    },
  });
  refreshWorkspace();
}
async function restoreProjectRevisionImpl(projectId: string, fd: FormData) {
  const user = await requireSession();
  const current = await requireProjectEditor(user, projectId);
  if (current.ownerId !== user.id && !isManagerOrAbove(user.role))
    throw new Error(
      "Only the owner or a manager can restore a project version",
    );
  const input = restoreRevisionSchema.parse(Object.fromEntries(fd));
  const revision = await db.projectRevision.findUniqueOrThrow({
    where: { id: input.revisionId, projectId },
  });
  const snapshotSchema = workspaceProjectUpdateSchema.extend({
    actualEndDate: z.iso.datetime().nullable(),
    members: z.array(z.object({ id: idSchema })),
    tags: z.array(z.object({ id: idSchema })),
  });
  const parsed = snapshotSchema.parse(revision.snapshot);
  const {
    expectedVersion,
    ownerId,
    coOwnerId,
    sourceProjectId,
    description,
    startDate,
    targetDate,
    actualEndDate,
    members,
    tags,
    ...fields
  } = parsed;
  void expectedVersion;
  await checkProjectPeople(
    user,
    ownerId ?? current.ownerId,
    coOwnerId ?? null,
    sourceProjectId ?? null,
    projectId,
    current,
  );
  checkedRange(startDate, targetDate);
  await db.$transaction((tx) =>
    reviseProject(
      tx,
      user,
      projectId,
      {
        ...fields,
        actualEndDate: actualEndDate ? new Date(actualEndDate) : null,
        members: { set: members },
        tags: { set: tags },
        description: description ?? [],
        startDate: startDate ? new Date(startDate) : null,
        targetDate: targetDate ? new Date(targetDate) : null,
        owner: { connect: { id: ownerId ?? current.ownerId } },
        coOwner: coOwnerId
          ? { connect: { id: coOwnerId } }
          : { disconnect: true },
        sourceProject: sourceProjectId
          ? { connect: { id: sourceProjectId } }
          : { disconnect: true },
      },
      `Restored project details from version ${revision.version}`,
      input.expectedVersion,
    ),
  );
  refreshWorkspace(projectId);
}

async function createReportImpl(fd: FormData) {
  const projectId = idSchema.parse(fd.get("projectId"));
  await createTaskImpl(projectId, fd);
  refreshWorkspace(projectId);
}

async function archiveProjectImpl(projectId: string) {
  idSchema.parse(projectId);
  await quickUpdateProjectStatusImpl(projectId, "ARCHIVED");
}

async function updateMilestoneImpl(
  id: string,
  projectId: string,
  fd: FormData,
) {
  const user = await requireSession();
  idSchema.parse(id);
  idSchema.parse(projectId);
  const before = await db.milestone.findUniqueOrThrow({
    where: { id, projectId },
  });
  await requireProjectEditor(user, before.projectId);
  const input = milestoneUpdateSchema.parse({
    title: fd.get("title"),
    dueDate: fd.get("dueDate"),
  });
  await trackChild(
    user,
    projectId,
    "Milestone",
    "Milestone details changed",
    before,
    (tx) =>
      tx.milestone.update({
        where: { id },
        data: {
          title: input.title,
          dueDate: input.dueDate ? new Date(input.dueDate) : null,
        },
      }),
  );
  refreshWorkspace(projectId);
}

// ================= Office operations (2026-11) =================

function formIds(fd: FormData, key: string) {
  return [...new Set(fd.getAll(key).filter((v): v is string => typeof v === "string" && v !== ""))];
}
function localDate(value: string) {
  // Form datetime-local values are office-local; store them as entered (UTC).
  return new Date(`${value}:00.000Z`);
}

// ---------------- Reminders ----------------

async function canSeeCredential(user: { id: string }, credentialId: string) {
  const me = await db.user.findUnique({ where: { id: user.id }, select: { team: true } });
  const credential = await db.credential.findUnique({ where: { id: credentialId } });
  if (!credential) return null;
  const visible =
    credential.ownerId === user.id ||
    (credential.scope === "TEAM" && !!credential.team && credential.team === me?.team);
  return visible ? credential : null;
}

async function createReminderImpl(fd: FormData) {
  const user = await requireSession();
  const input = reminderSchema.parse(Object.fromEntries(fd));
  if (input.taskId) {
    const task = await db.task.findFirst({
      where: { id: input.taskId, AND: [reportAccessWhere(user)] },
      select: { id: true },
    });
    if (!task) throw new Error("Report not found");
  }
  if (input.credentialId && !(await canSeeCredential(user, input.credentialId)))
    throw new Error("Login not found");
  await db.reminder.create({
    data: {
      userId: user.id,
      title: input.title,
      dueAt: new Date(input.dueAt),
      repeat: input.repeat,
      taskId: input.taskId ?? null,
      credentialId: input.credentialId ?? null,
    },
  });
  revalidatePath("/dashboard", "layout");
}

async function completeReminderImpl(id: string) {
  const user = await requireSession();
  idSchema.parse(id);
  const reminder = await db.reminder.findUnique({ where: { id } });
  if (!reminder || reminder.userId !== user.id) throw new Error("Reminder not found");
  const next = nextOccurrence(reminder.dueAt, reminder.repeat);
  await db.reminder.update({
    where: { id },
    data: next ? { dueAt: next } : { doneAt: new Date() },
  });
  revalidatePath("/dashboard", "layout");
}

async function deleteReminderImpl(id: string) {
  const user = await requireSession();
  idSchema.parse(id);
  await db.reminder.deleteMany({ where: { id, userId: user.id } });
  revalidatePath("/dashboard", "layout");
}

// ---------------- Manager comments on project stages ----------------

async function addStageCommentImpl(projectId: string, fd: FormData) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role))
    throw new Error("Only managers can add stage comments");
  idSchema.parse(projectId);
  const input = stageCommentSchema.parse(Object.fromEntries(fd));
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      enhancements: { select: { id: true } },
      derivedProjects: { select: { id: true } },
    },
  });
  if (!project) throw new Error("Project not found");
  const stages = [project.id, ...project.enhancements.map((e) => e.id), ...project.derivedProjects.map((p) => p.id)];
  if (!stages.includes(input.stageId)) throw new Error("Stage not found");
  await db.$transaction(async (tx) => {
    const after = await tx.stageComment.create({
      data: { projectId, stageId: input.stageId, authorId: user.id, content: input.content },
    });
    await recordAudit(tx, user, "Manager stage comment added", "StageComment", after.id, projectId, null, after);
  });
  revalidatePath(`/dashboard/projects/${projectId}`);
}

async function deleteStageCommentImpl(id: string, projectId: string) {
  const user = await requireSession();
  idSchema.parse(id);
  const existing = await db.stageComment.findUnique({ where: { id } });
  if (!existing || existing.projectId !== projectId) throw new Error("Not found");
  if (existing.authorId !== user.id && !isAdmin(user.role)) throw new Error("Forbidden");
  await db.$transaction(async (tx) => {
    await tx.stageComment.delete({ where: { id } });
    await recordAudit(tx, user, "Manager stage comment removed", "StageComment", id, projectId, existing, null);
  });
  revalidatePath(`/dashboard/projects/${projectId}`);
}

// ---------------- Meetings ----------------

async function createMeetingImpl(fd: FormData) {
  const user = await requireSession();
  const input = meetingSchema.parse({
    ...Object.fromEntries(fd),
    attendeeIds: formIds(fd, "attendeeIds"),
  });
  if (input.projectId) await requireProjectEditor(user, input.projectId);
  const startsAt = localDate(input.startsAt);
  const endsAt = input.endsAt ? localDate(input.endsAt) : null;
  if (endsAt && endsAt < startsAt) throw new Error("The meeting must end after it starts");
  const attendees = input.attendeeIds.filter((id) => id !== user.id);
  if (attendees.length) {
    const count = await db.user.count({ where: { id: { in: attendees }, active: true } });
    if (count !== attendees.length) throw new Error("Choose active teammates as attendees");
  }
  await db.$transaction(async (tx) => {
    const after = await tx.meeting.create({
      data: {
        title: input.title,
        kind: input.kind,
        projectId: input.projectId,
        organizerId: user.id,
        startsAt,
        endsAt,
        link: input.link,
        notes: input.notes,
        attendees: { connect: [user.id, ...attendees].map((id) => ({ id })) },
      },
    });
    await recordAudit(tx, user, input.kind === "ADHOC" ? "Ad-hoc meeting added" : "Meeting added", "Meeting", after.id, input.projectId, null, after);
  });
  revalidatePath("/dashboard", "layout");
}

async function deleteMeetingImpl(id: string) {
  const user = await requireSession();
  idSchema.parse(id);
  const existing = await db.meeting.findUnique({ where: { id } });
  if (!existing) throw new Error("Meeting not found");
  if (existing.organizerId !== user.id && !isManagerOrAbove(user.role)) throw new Error("Only the organizer or a manager can remove this meeting");
  await db.$transaction(async (tx) => {
    await tx.meeting.delete({ where: { id } });
    await recordAudit(tx, user, "Meeting removed", "Meeting", id, existing.projectId, existing, null);
  });
  revalidatePath("/dashboard", "layout");
}

// ---------------- Training ----------------

async function createTrainingImpl(fd: FormData) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) throw new Error("Only managers can add training sessions");
  const input = trainingSchema.parse(Object.fromEntries(fd));
  await db.training.create({
    data: {
      title: input.title,
      url: input.url,
      sessionAt: input.sessionAt ? localDate(input.sessionAt) : null,
      description: input.description,
      audience: input.audience,
      createdById: user.id,
    },
  });
  revalidatePath("/dashboard/training");
}

async function deleteTrainingImpl(id: string) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) throw new Error("Forbidden");
  idSchema.parse(id);
  await db.training.delete({ where: { id } });
  revalidatePath("/dashboard/training");
}

// ---------------- Whom to contact ----------------

async function createContactImpl(fd: FormData) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) throw new Error("Only managers can edit the contact list");
  const input = contactSchema.parse(Object.fromEntries(fd));
  await db.contact.create({ data: input });
  revalidatePath("/dashboard/pages");
}

async function deleteContactImpl(id: string) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) throw new Error("Forbidden");
  idSchema.parse(id);
  await db.contact.delete({ where: { id } });
  revalidatePath("/dashboard/pages");
}

// ---------------- Help pool ----------------

async function createHelpRequestImpl(projectId: string, fd: FormData) {
  const user = await requireSession();
  await requireProjectEditor(user, projectId);
  const input = helpRequestSchema.parse(Object.fromEntries(fd));
  await db.$transaction(async (tx) => {
    const after = await tx.helpRequest.create({
      data: {
        projectId,
        requesterId: user.id,
        details: input.details,
        skills: input.skills,
        neededBy: input.neededBy ? new Date(input.neededBy) : null,
      },
    });
    await recordAudit(tx, user, "Help requested", "HelpRequest", after.id, projectId, null, after);
  });
  revalidatePath("/dashboard/help");
  revalidatePath(`/dashboard/projects/${projectId}`);
}

async function assignHelper(
  user: { id: string; role: Role; name?: string | null },
  requestId: string,
  expectedVersion: number,
  pick: (projectTeam: string[]) => Promise<string>,
) {
  let projectId = "";
  await db.$transaction(
    async (tx) => {
      const request = await tx.helpRequest.findUnique({
        where: { id: requestId },
        include: { project: { include: { members: { select: { id: true } } } } },
      });
      if (!request) throw new Error("Help request not found");
      if (request.status !== "OPEN") throw new Error("This request is already handled");
      if (request.version !== expectedVersion) throw new Error("This request changed elsewhere. Reload and try again.");
      projectId = request.projectId;
      const team = [request.project.ownerId, request.project.coOwnerId, ...request.project.members.map((m) => m.id)].filter((v): v is string => !!v);
      const helperId = await pick(team);
      await assertAssignablePeople([helperId], tx);
      const after = await tx.helpRequest.update({
        where: { id: requestId, version: expectedVersion },
        data: { assigneeId: helperId, status: "ASSIGNED", version: { increment: 1 } },
      });
      if (!team.includes(helperId))
        await tx.project.update({ where: { id: request.projectId }, data: { members: { connect: { id: helperId } } } });
      await recordAudit(tx, user, "Helper added from help pool", "HelpRequest", requestId, request.projectId, request, after);
    },
    { isolationLevel: "Serializable" },
  );
  revalidatePath("/dashboard/help");
  revalidatePath(`/dashboard/projects/${projectId}`);
}

/** A BI teammate volunteers; they join the project as a collaborator. */
async function volunteerForHelpImpl(requestId: string, expectedVersion: number) {
  const user = await requireSession();
  idSchema.parse(requestId);
  await assignHelper(user, requestId, z.number().int().positive().parse(expectedVersion), () => Promise.resolve(user.id));
}

/** Managers assign someone, or "AUTO" picks whoever is free right now. */
async function assignHelpRequestImpl(requestId: string, fd: FormData) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) throw new Error("Only managers can assign helpers");
  idSchema.parse(requestId);
  const input = helpAssignSchema.parse(Object.fromEntries(fd));
  await assignHelper(user, requestId, input.expectedVersion, async (team) => {
    if (input.assigneeId !== "AUTO") return input.assigneeId;
    const free = pickFree(await teamAvailability(db), team);
    if (!free) throw new Error("Nobody outside the project team is free right now");
    return free.id;
  });
}

async function closeHelpRequestImpl(requestId: string) {
  const user = await requireSession();
  idSchema.parse(requestId);
  const request = await db.helpRequest.findUnique({ where: { id: requestId } });
  if (!request) throw new Error("Help request not found");
  if (request.requesterId !== user.id && request.assigneeId !== user.id && !isManagerOrAbove(user.role))
    await requireProjectEditor(user, request.projectId);
  await db.$transaction(async (tx) => {
    const after = await tx.helpRequest.update({ where: { id: requestId }, data: { status: "CLOSED", version: { increment: 1 } } });
    await recordAudit(tx, user, "Help request closed", "HelpRequest", requestId, request.projectId, request, after);
  });
  revalidatePath("/dashboard/help");
  revalidatePath(`/dashboard/projects/${request.projectId}`);
}

// ---------------- Feedback ----------------

async function submitFeedbackImpl(fd: FormData) {
  const user = await requireSession();
  const input = feedbackSchema.parse(Object.fromEntries(fd));
  const recent = await db.feedback.count({ where: { authorId: user.id, createdAt: { gt: new Date(Date.now() - 3600_000) } } });
  if (recent >= 20) throw new Error("You have sent a lot of feedback this hour. Try again later.");
  await db.feedback.create({ data: { ...input, authorId: user.id } });
  revalidatePath("/dashboard/feedback");
}

async function respondFeedbackImpl(id: string, fd: FormData) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) throw new Error("Only managers can respond to feedback");
  idSchema.parse(id);
  const input = feedbackResponseSchema.parse(Object.fromEntries(fd));
  await db.feedback.update({ where: { id }, data: input });
  revalidatePath("/dashboard/feedback");
}

// ---------------- Leaves ----------------

async function createLeaveImpl(fd: FormData) {
  const user = await requireSession();
  const input = leaveSchema.parse(Object.fromEntries(fd));
  const personId = input.userId ?? user.id;
  if (personId !== user.id && !isManagerOrAbove(user.role)) throw new Error("Only managers can add leave for someone else");
  const person = await db.user.findUnique({ where: { id: personId }, select: { id: true, name: true, active: true } });
  if (!person?.active) throw new Error("Choose an active teammate");
  await db.leave.create({
    data: {
      userId: person.id,
      personName: person.name,
      startDate: new Date(input.startDate),
      endDate: new Date(input.endDate),
      type: input.type,
      note: input.note,
    },
  });
  revalidatePath("/dashboard", "layout");
}

async function deleteLeaveImpl(id: string) {
  const user = await requireSession();
  idSchema.parse(id);
  const leave = await db.leave.findUnique({ where: { id } });
  if (!leave) throw new Error("Leave not found");
  if (leave.source === "EXCEL") throw new Error("This leave comes from the linked Excel sheet. Change it there.");
  if (leave.userId !== user.id && !isManagerOrAbove(user.role)) throw new Error("Forbidden");
  await db.leave.delete({ where: { id } });
  revalidatePath("/dashboard", "layout");
}

// ---------------- Password vault ----------------

async function saveCredentialImpl(credentialId: string | null, fd: FormData) {
  const user = await requireSession();
  const input = credentialSchema.parse(Object.fromEntries(fd));
  const me = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { team: true } });
  if (input.scope === "TEAM" && !me.team) throw new Error("Ask an admin to set your team before sharing with it");
  const existing = credentialId ? await canSeeCredential(user, idSchema.parse(credentialId)) : null;
  if (credentialId && !existing) throw new Error("Login not found");
  if (existing && existing.ownerId !== user.id && existing.scope !== "TEAM") throw new Error("Forbidden");
  if (existing && input.expectedVersion !== undefined && input.expectedVersion !== existing.version)
    throw new Error("This login changed elsewhere. Reload before saving.");
  // Only the person who added a login decides who can see it.
  const scope = existing && existing.ownerId !== user.id ? existing.scope : input.scope;
  const data = {
    label: input.label,
    kind: input.kind,
    host: input.host,
    username: input.username,
    url: input.url,
    notes: input.notes,
    expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
    scope,
    team: scope === "TEAM" ? (existing?.team ?? me.team) : null,
    ...(input.secret !== null && { secretCipher: encryptSecret(input.secret) }),
  };
  await db.$transaction(async (tx) => {
    const after = existing
      ? await tx.credential.update({ where: { id: existing.id, version: existing.version }, data: { ...data, version: { increment: 1 } } })
      : await tx.credential.create({ data: { ...data, ownerId: user.id } });
    // Never audit the ciphertext or the password itself.
    const safe = (c: typeof after | null) => c && { id: c.id, label: c.label, kind: c.kind, host: c.host, username: c.username, scope: c.scope, team: c.team, expiresAt: c.expiresAt };
    await recordAudit(tx, user, existing ? "Login updated" : "Login added", "Credential", after.id, null, safe(existing), safe(after));
  });
  revalidatePath("/dashboard/vault");
}

async function revealCredentialImpl(credentialId: string): Promise<string> {
  const user = await requireSession();
  const credential = await canSeeCredential(user, idSchema.parse(credentialId));
  if (!credential) throw new Error("Login not found");
  if (!credential.secretCipher) return "";
  const secret = decryptSecret(credential.secretCipher);
  await db.$transaction((tx) => recordAudit(tx, user, "Password viewed", "Credential", credential.id, null, null, { label: credential.label }));
  return secret;
}

async function deleteCredentialImpl(credentialId: string) {
  const user = await requireSession();
  const credential = await canSeeCredential(user, idSchema.parse(credentialId));
  if (!credential) throw new Error("Login not found");
  if (credential.ownerId !== user.id) throw new Error("Only the person who added this login can remove it");
  await db.$transaction(async (tx) => {
    await tx.credential.delete({ where: { id: credential.id } });
    await recordAudit(tx, user, "Login removed", "Credential", credential.id, null, { label: credential.label }, null);
  });
  revalidatePath("/dashboard/vault");
}

// ---------------- Team status (admin) ----------------

async function updateUserTeamImpl(userId: string, fd: FormData) {
  const me = await requireSession();
  if (!isAdmin(me.role)) throw new Error("Forbidden");
  idSchema.parse(userId);
  const input = userTeamSchema.parse({
    team: fd.has("team") ? fd.get("team") : undefined,
    notActive: fd.get("notActive") === "true" ? true : fd.get("notActive") === "false" ? false : undefined,
  });
  await db.user.update({
    where: { id: userId },
    data: {
      ...(fd.has("team") && { team: input.team }),
      ...(input.notActive !== undefined && { notActive: input.notActive }),
    },
  });
  revalidatePath("/dashboard/team");
  revalidatePath("/dashboard/manager");
}

// ---------------- Excel live links ----------------

async function requireExcelManager(linkId: string) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) throw new Error("Only managers can manage linked workbooks");
  const link = await db.excelLink.findUnique({ where: { id: idSchema.parse(linkId) } });
  if (!link) throw new Error("Workbook link not found");
  if (link.ownerId !== user.id && !isAdmin(user.role)) throw new Error("Only the person who linked this workbook can change it");
  return { user, link };
}

async function createExcelLinkImpl(fd: FormData) {
  const user = await requireSession();
  if (!isManagerOrAbove(user.role)) throw new Error("Only managers can link workbooks");
  const input = excelLinkSchema.parse({
    ...Object.fromEntries(fd),
    shareWithAll: fd.get("shareWithAll") === "on",
    autoSync: fd.get("autoSync") === "on",
    viewerIds: formIds(fd, "viewerIds"),
  });
  const kind = await validateSource(input.url);
  const link = await db.excelLink.create({
    data: {
      name: input.name,
      url: input.url,
      ownerId: user.id,
      shareWithAll: input.shareWithAll,
      autoSync: kind !== "upload" && input.autoSync,
      intervalMin: input.intervalMin,
      viewers: { connect: input.viewerIds.map((id) => ({ id })) },
    },
  });
  // The first read only analyses the workbook. Nothing is imported until the
  // manager confirms what each sheet is for.
  // Upload-only workbooks wait for their first copy.
  const result = kind === "upload" ? { ok: true } : await syncExcelLink(link.id);
  revalidatePath("/dashboard/excel");
  redirect(`/dashboard/excel/${link.id}${result.ok ? "" : "?error=1"}`);
}

/** Upload the latest .xlsx for a linked workbook (any source) and sync it now. */
async function uploadExcelCopyImpl(linkId: string, fd: FormData) {
  const { user, link } = await requireExcelManager(linkId);
  const file = fd.get("workbook");
  if (!(file instanceof File) || !file.size) throw new Error("Choose an Excel file to upload.");
  if (!/\.(xlsx|xlsm)$/i.test(file.name)) throw new Error("Upload an .xlsx or .xlsm file.");
  // Server actions accept 5 MB requests; larger workbooks use the synced-file source.
  if (file.size > 4.5 * 1024 * 1024)
    throw new Error("Uploads are limited to 4.5 MB. For larger workbooks, link the OneDrive-synced file instead.");
  const buffer = Buffer.from(await file.arrayBuffer());
  if (buffer.subarray(0, 2).toString("latin1") !== "PK") throw new Error("That file is not a readable .xlsx workbook.");
  const actor = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { id: true, role: true, name: true, active: true } });
  const result = await syncExcelLink(link.id, actor, buffer);
  revalidatePath("/dashboard", "layout");
  if (!result.ok) throw new Error(result.error);
}

async function saveExcelMappingsImpl(linkId: string, fd: FormData) {
  const { link } = await requireExcelManager(linkId);
  const sheets = z.array(z.object({ name: z.string() })).catch([]).parse(link.sheets);
  const mappings: Record<string, { purpose: string; columns: Record<string, string> }> = {};
  sheets.forEach((sheet, i) => {
    const purpose = SheetPurposeEnum.parse(fd.get(`purpose-${i}`) ?? "TABLE");
    const columns: Record<string, string> = {};
    for (const field of Object.keys(LEAVE_FIELDS)) {
      const header = fd.get(`col-${i}-${field}`);
      if (typeof header === "string" && header) columns[field] = header.slice(0, 200);
    }
    mappings[sheet.name] = { purpose, columns };
  });
  const parsed = mappingsSchema.parse(mappings);
  await db.excelLink.update({
    where: { id: link.id },
    data: {
      mappings: parsed,
      lastHash: null,
      shareWithAll: fd.get("shareWithAll") === "on",
      autoSync: fd.get("autoSync") === "on",
      intervalMin: z.coerce.number().int().min(5).max(1440).catch(link.intervalMin).parse(fd.get("intervalMin")),
      viewers: { set: formIds(fd, "viewerIds").map((id) => ({ id })) },
      version: { increment: 1 },
    },
  });
  revalidatePath(`/dashboard/excel/${link.id}`);
}

async function syncExcelLinkNowImpl(linkId: string) {
  const { user, link } = await requireExcelManager(linkId);
  const actor = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { id: true, role: true, name: true, active: true } });
  const result = await syncExcelLink(link.id, actor);
  revalidatePath("/dashboard", "layout");
  if (!result.ok) throw new Error(result.error);
}

async function deleteExcelLinkImpl(linkId: string) {
  const { link } = await requireExcelManager(linkId);
  await db.$transaction(async (tx) => {
    await tx.leave.deleteMany({ where: { sourceKey: { startsWith: `excel:${link.id}:` } } });
    await tx.excelLink.delete({ where: { id: link.id } });
  });
  revalidatePath("/dashboard", "layout");
  redirect("/dashboard/excel");
}

// ---------------- Smart suggestions (text similarity) ----------------

async function suggestForDraftImpl(kind: string, text: string, excludeId?: string | null) {
  const user = await requireSession();
  const input = z
    .object({
      kind: z.enum(["project", "report"]),
      text: z.string().max(4000),
      excludeId: z.string().cuid().nullable().optional(),
    })
    .parse({ kind, text, excludeId: excludeId || null });
  return smartSuggest(user, input);
}

// ================= Exported actions =================
// Each export returns user-facing failures as { error } (see action-guard).

export async function previewProjectImport(...args: Parameters<typeof previewProjectImportImpl>) {
  return guard(() => previewProjectImportImpl(...args));
}

export async function commitProjectImport(...args: Parameters<typeof commitProjectImportImpl>) {
  return guard(() => commitProjectImportImpl(...args));
}

export async function createProject(...args: Parameters<typeof createProjectImpl>) {
  return guard(() => createProjectImpl(...args));
}

export async function updateProject(...args: Parameters<typeof updateProjectImpl>) {
  return guard(() => updateProjectImpl(...args));
}

export async function deleteProject(...args: Parameters<typeof deleteProjectImpl>) {
  return guard(() => deleteProjectImpl(...args));
}

export async function addProjectUpdate(...args: Parameters<typeof addProjectUpdateImpl>) {
  return guard(() => addProjectUpdateImpl(...args));
}

export async function addEnhancement(...args: Parameters<typeof addEnhancementImpl>) {
  return guard(() => addEnhancementImpl(...args));
}

export async function updateEnhancement(...args: Parameters<typeof updateEnhancementImpl>) {
  return guard(() => updateEnhancementImpl(...args));
}

export async function deleteEnhancement(...args: Parameters<typeof deleteEnhancementImpl>) {
  return guard(() => deleteEnhancementImpl(...args));
}

export async function addMilestone(...args: Parameters<typeof addMilestoneImpl>) {
  return guard(() => addMilestoneImpl(...args));
}

export async function toggleMilestone(...args: Parameters<typeof toggleMilestoneImpl>) {
  return guard(() => toggleMilestoneImpl(...args));
}

export async function deleteMilestone(...args: Parameters<typeof deleteMilestoneImpl>) {
  return guard(() => deleteMilestoneImpl(...args));
}

export async function addComment(...args: Parameters<typeof addCommentImpl>) {
  return guard(() => addCommentImpl(...args));
}

export async function deleteComment(...args: Parameters<typeof deleteCommentImpl>) {
  return guard(() => deleteCommentImpl(...args));
}

export async function createUser(...args: Parameters<typeof createUserImpl>) {
  return guard(() => createUserImpl(...args));
}

export async function updateUser(...args: Parameters<typeof updateUserImpl>) {
  return guard(() => updateUserImpl(...args));
}

export async function createInvitation(...args: Parameters<typeof createInvitationImpl>) {
  return guard(() => createInvitationImpl(...args));
}

export async function revokeInvitation(...args: Parameters<typeof revokeInvitationImpl>) {
  return guard(() => revokeInvitationImpl(...args));
}

export async function acceptInvitation(...args: Parameters<typeof acceptInvitationImpl>) {
  return guard(() => acceptInvitationImpl(...args));
}

export async function createTag(...args: Parameters<typeof createTagImpl>) {
  return guard(() => createTagImpl(...args));
}

export async function setProjectTags(...args: Parameters<typeof setProjectTagsImpl>) {
  return guard(() => setProjectTagsImpl(...args));
}

export async function quickUpdateProjectStatus(...args: Parameters<typeof quickUpdateProjectStatusImpl>) {
  return guard(() => quickUpdateProjectStatusImpl(...args));
}

export async function moveProject(...args: Parameters<typeof moveProjectImpl>) {
  return guard(() => moveProjectImpl(...args));
}

export async function createTask(...args: Parameters<typeof createTaskImpl>) {
  return guard(() => createTaskImpl(...args));
}

export async function updateTask(...args: Parameters<typeof updateTaskImpl>) {
  return guard(() => updateTaskImpl(...args));
}

export async function quickChangeTaskStatus(...args: Parameters<typeof quickChangeTaskStatusImpl>) {
  return guard(() => quickChangeTaskStatusImpl(...args));
}

export async function moveTask(...args: Parameters<typeof moveTaskImpl>) {
  return guard(() => moveTaskImpl(...args));
}

export async function quickAssignTask(...args: Parameters<typeof quickAssignTaskImpl>) {
  return guard(() => quickAssignTaskImpl(...args));
}

export async function deleteTask(...args: Parameters<typeof deleteTaskImpl>) {
  return guard(() => deleteTaskImpl(...args));
}

export async function toggleProjectFavorite(...args: Parameters<typeof toggleProjectFavoriteImpl>) {
  return guard(() => toggleProjectFavoriteImpl(...args));
}

export async function setProjectMembers(...args: Parameters<typeof setProjectMembersImpl>) {
  return guard(() => setProjectMembersImpl(...args));
}

export async function createPageFromTemplate(...args: Parameters<typeof createPageFromTemplateImpl>) {
  return guard(() => createPageFromTemplateImpl(...args));
}

export async function createPage(...args: Parameters<typeof createPageImpl>) {
  return guard(() => createPageImpl(...args));
}

export async function savePage(...args: Parameters<typeof savePageImpl>) {
  return guard(() => savePageImpl(...args));
}

export async function archivePage(...args: Parameters<typeof archivePageImpl>) {
  return guard(() => archivePageImpl(...args));
}

export async function changeOwnPassword(...args: Parameters<typeof changeOwnPasswordImpl>) {
  return guard(() => changeOwnPasswordImpl(...args));
}

export async function saveWorkPlan(...args: Parameters<typeof saveWorkPlanImpl>) {
  return guard(() => saveWorkPlanImpl(...args));
}

export async function deleteWorkPlan(...args: Parameters<typeof deleteWorkPlanImpl>) {
  return guard(() => deleteWorkPlanImpl(...args));
}

export async function saveDailyOverride(...args: Parameters<typeof saveDailyOverrideImpl>) {
  return guard(() => saveDailyOverrideImpl(...args));
}

export async function resetDailyOverride(...args: Parameters<typeof resetDailyOverrideImpl>) {
  return guard(() => resetDailyOverrideImpl(...args));
}

export async function copyPreviousWeek(...args: Parameters<typeof copyPreviousWeekImpl>) {
  return guard(() => copyPreviousWeekImpl(...args));
}

export async function createRequestLink(...args: Parameters<typeof createRequestLinkImpl>) {
  return guard(() => createRequestLinkImpl(...args));
}

export async function revokeRequestLink(...args: Parameters<typeof revokeRequestLinkImpl>) {
  return guard(() => revokeRequestLinkImpl(...args));
}

export async function submitProjectRequest(...args: Parameters<typeof submitProjectRequestImpl>) {
  return guard(() => submitProjectRequestImpl(...args));
}

export async function decideProjectRequest(...args: Parameters<typeof decideProjectRequestImpl>) {
  return guard(() => decideProjectRequestImpl(...args));
}

export async function saveFiscalConfig(...args: Parameters<typeof saveFiscalConfigImpl>) {
  return guard(() => saveFiscalConfigImpl(...args));
}

export async function restoreProjectRevision(...args: Parameters<typeof restoreProjectRevisionImpl>) {
  return guard(() => restoreProjectRevisionImpl(...args));
}

export async function createReport(...args: Parameters<typeof createReportImpl>) {
  return guard(() => createReportImpl(...args));
}

export async function archiveProject(...args: Parameters<typeof archiveProjectImpl>) {
  return guard(() => archiveProjectImpl(...args));
}

export async function updateMilestone(...args: Parameters<typeof updateMilestoneImpl>) {
  return guard(() => updateMilestoneImpl(...args));
}

export async function createReminder(...args: Parameters<typeof createReminderImpl>) {
  return guard(() => createReminderImpl(...args));
}

export async function completeReminder(...args: Parameters<typeof completeReminderImpl>) {
  return guard(() => completeReminderImpl(...args));
}

export async function deleteReminder(...args: Parameters<typeof deleteReminderImpl>) {
  return guard(() => deleteReminderImpl(...args));
}

export async function addStageComment(...args: Parameters<typeof addStageCommentImpl>) {
  return guard(() => addStageCommentImpl(...args));
}

export async function deleteStageComment(...args: Parameters<typeof deleteStageCommentImpl>) {
  return guard(() => deleteStageCommentImpl(...args));
}

export async function createMeeting(...args: Parameters<typeof createMeetingImpl>) {
  return guard(() => createMeetingImpl(...args));
}

export async function deleteMeeting(...args: Parameters<typeof deleteMeetingImpl>) {
  return guard(() => deleteMeetingImpl(...args));
}

export async function createTraining(...args: Parameters<typeof createTrainingImpl>) {
  return guard(() => createTrainingImpl(...args));
}

export async function deleteTraining(...args: Parameters<typeof deleteTrainingImpl>) {
  return guard(() => deleteTrainingImpl(...args));
}

export async function createContact(...args: Parameters<typeof createContactImpl>) {
  return guard(() => createContactImpl(...args));
}

export async function deleteContact(...args: Parameters<typeof deleteContactImpl>) {
  return guard(() => deleteContactImpl(...args));
}

export async function createHelpRequest(...args: Parameters<typeof createHelpRequestImpl>) {
  return guard(() => createHelpRequestImpl(...args));
}

export async function volunteerForHelp(...args: Parameters<typeof volunteerForHelpImpl>) {
  return guard(() => volunteerForHelpImpl(...args));
}

export async function assignHelpRequest(...args: Parameters<typeof assignHelpRequestImpl>) {
  return guard(() => assignHelpRequestImpl(...args));
}

export async function closeHelpRequest(...args: Parameters<typeof closeHelpRequestImpl>) {
  return guard(() => closeHelpRequestImpl(...args));
}

export async function submitFeedback(...args: Parameters<typeof submitFeedbackImpl>) {
  return guard(() => submitFeedbackImpl(...args));
}

export async function respondFeedback(...args: Parameters<typeof respondFeedbackImpl>) {
  return guard(() => respondFeedbackImpl(...args));
}

export async function createLeave(...args: Parameters<typeof createLeaveImpl>) {
  return guard(() => createLeaveImpl(...args));
}

export async function deleteLeave(...args: Parameters<typeof deleteLeaveImpl>) {
  return guard(() => deleteLeaveImpl(...args));
}

export async function saveCredential(...args: Parameters<typeof saveCredentialImpl>) {
  return guard(() => saveCredentialImpl(...args));
}

export async function revealCredential(...args: Parameters<typeof revealCredentialImpl>) {
  return guard(() => revealCredentialImpl(...args));
}

export async function deleteCredential(...args: Parameters<typeof deleteCredentialImpl>) {
  return guard(() => deleteCredentialImpl(...args));
}

export async function updateUserTeam(...args: Parameters<typeof updateUserTeamImpl>) {
  return guard(() => updateUserTeamImpl(...args));
}

export async function createExcelLink(...args: Parameters<typeof createExcelLinkImpl>) {
  return guard(() => createExcelLinkImpl(...args));
}

export async function saveExcelMappings(...args: Parameters<typeof saveExcelMappingsImpl>) {
  return guard(() => saveExcelMappingsImpl(...args));
}

export async function syncExcelLinkNow(...args: Parameters<typeof syncExcelLinkNowImpl>) {
  return guard(() => syncExcelLinkNowImpl(...args));
}

export async function deleteExcelLink(...args: Parameters<typeof deleteExcelLinkImpl>) {
  return guard(() => deleteExcelLinkImpl(...args));
}

export async function suggestForDraft(...args: Parameters<typeof suggestForDraftImpl>) {
  return guard(() => suggestForDraftImpl(...args));
}

export async function uploadExcelCopy(...args: Parameters<typeof uploadExcelCopyImpl>) {
  return guard(() => uploadExcelCopyImpl(...args));
}
