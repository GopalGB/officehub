import { redirect } from "next/navigation";
import { HelpTip } from "@/components/ui/help-tip";
import { auth } from "../../../../auth";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ActionForm } from "@/components/ui/action-form";
import { changeOwnPassword } from "@/app/dashboard/actions";

export default async function SettingsPage() {
  const session = await auth();
  if (!session?.user) redirect("/login");

  return (
    <div className="mx-auto max-w-xl space-y-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight flex flex-wrap items-center gap-2">Settings<HelpTip label="About this page">Manage your account.</HelpTip></h1>
      </header>

      <Card>
        <CardHeader>
          <CardTitle>Profile</CardTitle>
          <CardDescription>Read-only — ask admin to update your name or role.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="flex justify-between">
            <span className="text-slate-500">Name</span>
            <span className="font-medium">{session.user.name}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">Email</span>
            <span className="font-medium">{session.user.email}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">Role</span>
            <span className="font-medium">{session.user.role}</span>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Change password</CardTitle>
          <CardDescription>Pick something you can remember — your admin can&apos;t recover it for you.</CardDescription>
        </CardHeader>
        <CardContent>
          <ActionForm
            action={changeOwnPassword}
            label="Update password"
            successMessage="Password changed. Sign in again with your new password."
          >
            <div className="space-y-2">
              <Label htmlFor="current">Current password</Label>
              <Input id="current" name="current" type="password" required />
            </div>
            <div className="space-y-2">
              <Label htmlFor="next">New password</Label>
              <Input id="next" name="next" type="password" minLength={8} required />
            </div>
          </ActionForm>
        </CardContent>
      </Card>
    </div>
  );
}
