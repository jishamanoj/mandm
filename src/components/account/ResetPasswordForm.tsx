"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CheckCircle2, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApiError, errorMessage } from "@/lib/api-client";
import { customerApi } from "@/lib/customer-api";
import { useAuthStore } from "@/store/auth-store";
import { PasswordField } from "./AuthForms";

/** Opened from the reset email: /reset-password?token=… */
export function ResetPasswordForm() {
  const params = useSearchParams();
  // Read once, then removed from the address bar so it isn't left in history or copied links.
  const [token] = useState(() => params.get("token") ?? "");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [errors, setErrors] = useState<{ password?: string; confirm?: string; form?: string }>({});
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  /** The server's reason for refusing the link: invalid, expired or already used. */
  const [rejected, setRejected] = useState("");
  const submitting = useRef(false);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("token")) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  if (rejected || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) {
    return (
      <div className="space-y-5 text-center">
        <p className="rounded-xl bg-danger-soft px-4 py-3 text-sm text-danger" role="alert">
          {rejected || "This reset link is incomplete or invalid. Please use the link from your email, or request a new one."}
        </p>
        <Link href="/forgot-password" className="btn-primary min-h-12 w-full">
          Request a new link
        </Link>
        <Link href="/login" className="inline-block text-sm font-semibold text-ink underline underline-offset-2">
          Back to log in
        </Link>
      </div>
    );
  }

  if (done) {
    return (
      <div className="space-y-5 text-center" role="status">
        <CheckCircle2 size={40} className="mx-auto text-success" aria-hidden />
        <p className="text-muted">Your password has been reset and you&apos;ve been signed out on all devices. Log in with your new password.</p>
        <Link href="/login" className="btn-primary min-h-12 w-full">
          Log in
        </Link>
      </div>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;
    const errs: typeof errors = {};
    if (password.length < 8) errs.password = "Password must be at least 8 characters.";
    else if (new TextEncoder().encode(password).length > 72) errs.password = "Use at most 72 characters.";
    else if (!/\d/.test(password) || !/[a-zA-Z]/.test(password)) errs.password = "Use at least one letter and one number.";
    if (confirm !== password) errs.confirm = "Passwords don't match.";
    setErrors(errs);
    if (Object.keys(errs).length) return;
    submitting.current = true;
    setLoading(true);
    try {
      await customerApi("/auth/reset-password", { method: "POST", body: { token, password } });
      setDone(true);
      // Every session was just revoked: update the header if this browser had one.
      void useAuthStore.getState().load();
    } catch (err) {
      if (err instanceof ApiError && err.code === "BAD_REQUEST") setRejected(err.message);
      else setErrors({ form: errorMessage(err) });
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-5">
      {errors.form && (
        <p className="rounded-xl bg-danger-soft px-4 py-3 text-sm text-danger" role="alert">
          {errors.form}
        </p>
      )}
      <PasswordField
        label="New password"
        name="password"
        autoComplete="new-password"
        value={password}
        onChange={(v) => (setPassword(v), setErrors((x) => ({ ...x, password: undefined })))}
        error={errors.password}
        hint="At least 8 characters, with a letter and a number"
      />
      <PasswordField
        label="Confirm new password"
        name="confirm"
        autoComplete="new-password"
        value={confirm}
        onChange={(v) => (setConfirm(v), setErrors((x) => ({ ...x, confirm: undefined })))}
        error={errors.confirm}
      />
      <button type="submit" disabled={loading} className="btn-primary min-h-12 w-full">
        {loading && <Loader2 size={17} className="animate-spin" />} Reset password
      </button>
      <p className="text-center text-sm text-muted">
        Remembered it?{" "}
        <Link href="/login" className="font-semibold text-ink underline underline-offset-2">
          Log in
        </Link>
      </p>
    </form>
  );
}
