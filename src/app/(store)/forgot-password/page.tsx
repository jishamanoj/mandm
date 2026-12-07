import type { Metadata } from "next";
import { AuthLayout } from "@/components/account/AuthLayout";
import { ForgotPasswordForm } from "@/components/account/ForgotPasswordForm";

export const metadata: Metadata = {
  title: "Forgot password",
  robots: { index: false },
};

export default function ForgotPasswordPage() {
  return (
    <AuthLayout title="Forgot Password?" subtitle="Enter your registered email address. We'll send you a password reset link.">
      <ForgotPasswordForm />
    </AuthLayout>
  );
}
