"use client";

import Link from "next/link";
import { Loader2, MailCheck } from "lucide-react";
import { useRef, useState } from "react";
import { ApiError, errorMessage } from "@/lib/api-client";
import { customerApi } from "@/lib/customer-api";
import { EMAIL_RE } from "@/lib/validation";
import { Field } from "@/components/ui/Field";

/** Asks for a reset email. The answer is the same whether or not the address has an account. */
export function ForgotPasswordForm() {
  const [email, setEmail] = useState("");
  const [errors, setErrors] = useState<{ email?: string; form?: string }>({});
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState("");
  // `disabled` only applies after a re-render; the ref also stops a second submit before that.
  const submitting = useRef(false);

  if (sent) {
    return (
      <div className="space-y-5 text-center">
        <MailCheck size={40} className="mx-auto text-success" aria-hidden />
        <p role="status">{sent}</p>
        <p className="text-sm text-muted">The link works once and expires in 30 minutes. If it doesn&apos;t arrive, check your spam folder.</p>
        <Link href="/login" className="btn-primary min-h-12 w-full">
          Back to log in
        </Link>
      </div>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;
    const value = email.trim();
    if (!value) return setErrors({ email: "Enter your email address." });
    if (!EMAIL_RE.test(value)) return setErrors({ email: "Enter a valid email address." });
    submitting.current = true;
    setErrors({});
    setLoading(true);
    try {
      const { message } = await customerApi("/auth/forgot-password", { method: "POST", body: { email: value } });
      setSent(message);
    } catch (err) {
      const issue = err instanceof ApiError ? err.issues?.find((i) => i.path === "email") : undefined;
      setErrors(issue ? { email: issue.message } : { form: errorMessage(err) });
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
      <Field
        label="Email Address"
        name="email"
        type="email"
        autoComplete="email"
        required
        value={email}
        onChange={(e) => (setEmail(e.target.value), setErrors({}))}
        error={errors.email}
      />
      <button type="submit" disabled={loading} className="btn-primary min-h-12 w-full">
        {loading && <Loader2 size={17} className="animate-spin" />} Send Reset Link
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
