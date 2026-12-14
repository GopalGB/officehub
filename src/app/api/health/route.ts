import { NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await db.$queryRaw`SELECT 1`;
    return NextResponse.json({ status: "ok", db: "ok", ts: new Date().toISOString() });
  } catch {
    // Public endpoint: never echo database error text (hosts, users, schema names).
    return NextResponse.json(
      { status: "degraded", db: "error" },
      { status: 503 },
    );
  }
}
