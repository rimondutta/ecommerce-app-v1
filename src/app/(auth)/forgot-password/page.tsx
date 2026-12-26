"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Loader2, X, CheckCircle2, Eye, EyeOff } from "lucide-react";

export default function ForgotPasswordPage() {
  const router = useRouter();

  const [step, setStep] = useState<"email" | "otp" | "password" | "done">("email");
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [loading, setLoading] = useState(false);

  const handleRequestOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError("");
    setSuccess("");

    const normalizedEmail = email.trim().toLowerCase();

    try {
      const res = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: normalizedEmail }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || data.message || "Failed to request password reset.");
      }

      setEmail(normalizedEmail);
      setOtp("");
      setStep("otp");
      setSuccess(`A 6-digit verification code has been sent to ${normalizedEmail}.`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "An unexpected error occurred. Please try again.";
      setError(message);
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError("");
    setSuccess("");

    try {
      const res = await fetch("/api/auth/verify-reset-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim().toLowerCase(), otp: otp.trim() }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || data.message || "Invalid or expired reset code.");
      }

      setResetToken(data.resetToken);
      setStep("password");
      setSuccess("Code verified! Please set your new password.");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "An unexpected error occurred. Please try again.";
      setError(message);
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setSuccess("");

    if (newPassword.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }

    if (newPassword !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }

    setLoading(true);

    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resetToken, newPassword }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || data.message || "Failed to reset password.");
      }

      setStep("done");
      setTimeout(() => router.push("/login"), 2000);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "An unexpected error occurred. Please try again.";
      setError(message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#FAF7F2] flex flex-col items-center justify-center p-4 py-12">
      <div className="relative w-full max-w-[440px] bg-white rounded-[32px] p-7 sm:p-9 shadow-2xl border border-[#F4ECE6]">
        {/* Top-Right Circular Close / Home Button */}
        <Link
          href="/login"
          className="absolute top-5 right-5 sm:top-6 sm:right-6 w-10 h-10 rounded-full bg-[#F5EDE8] hover:bg-[#EBDDD4] flex items-center justify-center text-[#2A1810] transition-colors"
          aria-label="Back to sign in"
        >
          <X className="w-4 h-4" strokeWidth={2.5} />
        </Link>

        {/* Top-Left Decorative Double Slanted Accent */}
        <div className="flex items-center gap-1 mb-3 text-[#2A1810]">
          <svg width="22" height="18" viewBox="0 0 22 18" fill="none">
            <line x1="6" y1="2" x2="2" y2="16" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" />
            <line x1="16" y1="2" x2="12" y2="16" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" />
          </svg>
        </div>

        {step === "done" ? (
          <div className="text-center py-6 space-y-4">
            <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
              <CheckCircle2 className="text-green-600 w-8 h-8" />
            </div>
            <h1 className="text-2xl font-bold text-[#2A1810]">Password Reset!</h1>
            <p className="text-sm text-[#78716C]">Your password has been successfully updated.</p>
            <p className="text-xs text-gray-400">Redirecting to sign in...</p>
          </div>
        ) : (
          <>
            {/* Header: Title & Subtitle */}
            <div className="mb-6">
              <h1 className="text-2xl sm:text-[28px] font-bold text-[#2A1810] tracking-tight">
                {step === "email" && "Forgot Password"}
                {step === "otp" && "Enter Reset Code"}
                {step === "password" && "Set New Password"}
              </h1>
              <p className="text-sm text-[#78716C] mt-1 font-normal">
                {step === "email" && "Enter your email to receive a password reset code"}
                {step === "otp" && `Enter the 6-digit code sent to ${email}`}
                {step === "password" && "Choose a new strong password for your account"}
              </p>
            </div>

            {/* Success Alert */}
            {success && (
              <div className="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-2xl text-xs sm:text-sm font-medium mb-4 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-green-600 shrink-0" />
                <span>{success}</span>
              </div>
            )}

            {/* Error Alert */}
            {error && (
              <div className="bg-red-50 border border-red-200 text-red-600 px-4 py-2.5 rounded-2xl text-xs sm:text-sm font-medium mb-4">
                {error}
              </div>
            )}

            {/* Step 1: Request Code */}
            {step === "email" && (
              <form onSubmit={handleRequestOtp} className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-[#2A1810] mb-1.5">Email Address</label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="Enter your email"
                    required
                    disabled={loading}
                    className="w-full bg-white text-[#2A1810] placeholder:text-[#A8A29E] text-sm rounded-full border border-gray-200 hover:border-gray-300 focus:border-[#2A1810] focus:ring-1 focus:ring-[#2A1810] px-5 py-3 outline-none transition-all"
                  />
                </div>

                <button
                  type="submit"
                  disabled={loading || !email.trim()}
                  className="w-full bg-[#2A1810] hover:bg-[#1E110A] text-white font-bold py-3.5 rounded-full text-sm sm:text-base shadow-sm hover:shadow transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed mt-2"
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Sending Code...</span>
                    </>
                  ) : (
                    "Send Reset Code"
                  )}
                </button>
              </form>
            )}

            {/* Step 2: 6-Digit OTP Input */}
            {step === "otp" && (
              <form onSubmit={handleVerifyOtp} className="space-y-4">
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-xs font-bold text-[#2A1810]">6-Digit Verification Code</label>
                    <button
                      type="button"
                      onClick={() => {
                        setError("");
                        setSuccess("");
                        setOtp("");
                        setStep("email");
                      }}
                      className="text-xs font-bold text-[#2A1810] underline underline-offset-2 hover:opacity-80 transition-opacity cursor-pointer"
                    >
                      Change Email
                    </button>
                  </div>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))}
                    placeholder="000000"
                    required
                    disabled={loading}
                    autoFocus
                    className="w-full bg-white text-[#2A1810] rounded-full border border-gray-200 hover:border-gray-300 focus:border-[#2A1810] focus:ring-1 focus:ring-[#2A1810] px-5 py-3 text-center tracking-[0.5em] text-lg font-mono outline-none transition-all"
                  />
                </div>

                <button
                  type="submit"
                  disabled={loading || otp.length !== 6}
                  className="w-full bg-[#2A1810] hover:bg-[#1E110A] text-white font-bold py-3.5 rounded-full text-sm sm:text-base shadow-sm hover:shadow transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed mt-2"
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Verifying...</span>
                    </>
                  ) : (
                    "Verify Code"
                  )}
                </button>

                <div className="text-center">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={handleRequestOtp}
                    className="text-xs font-bold text-[#2A1810] underline underline-offset-2 hover:opacity-80 transition-opacity cursor-pointer disabled:opacity-50"
                  >
                    Resend Code
                  </button>
                </div>
              </form>
            )}

            {/* Step 3: Set New Password */}
            {step === "password" && (
              <form onSubmit={handleResetPassword} className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-[#2A1810] mb-1.5">New Password</label>
                  <div className="relative">
                    <input
                      type={showPassword ? "text" : "password"}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="At least 8 characters"
                      minLength={8}
                      required
                      disabled={loading}
                      className="w-full bg-white text-[#2A1810] placeholder:text-[#A8A29E] text-sm rounded-full border border-gray-200 hover:border-gray-300 focus:border-[#2A1810] focus:ring-1 focus:ring-[#2A1810] px-5 py-3 pr-11 outline-none transition-all"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-400 hover:text-[#2A1810] transition-colors p-1 cursor-pointer"
                      aria-label={showPassword ? "Hide password" : "Show password"}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#2A1810] mb-1.5">Confirm Password</label>
                  <input
                    type={showPassword ? "text" : "password"}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Confirm new password"
                    minLength={8}
                    required
                    disabled={loading}
                    className="w-full bg-white text-[#2A1810] placeholder:text-[#A8A29E] text-sm rounded-full border border-gray-200 hover:border-gray-300 focus:border-[#2A1810] focus:ring-1 focus:ring-[#2A1810] px-5 py-3 outline-none transition-all"
                  />
                </div>

                <button
                  type="submit"
                  disabled={loading || !newPassword || !confirmPassword}
                  className="w-full bg-[#2A1810] hover:bg-[#1E110A] text-white font-bold py-3.5 rounded-full text-sm sm:text-base shadow-sm hover:shadow transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed mt-2"
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Updating...</span>
                    </>
                  ) : (
                    "Reset Password"
                  )}
                </button>
              </form>
            )}

            <div className="pt-4 text-center text-xs sm:text-sm text-[#78716C]">
              Remember your password?{" "}
              <Link
                href="/login"
                className="font-bold text-[#2A1810] underline underline-offset-2 hover:opacity-80 transition-opacity ml-1"
              >
                Sign In
              </Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
