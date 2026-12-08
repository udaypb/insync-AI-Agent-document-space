"use client";

import React, { useState } from "react";
import { apiUrl } from "../../document/editor-endpoints.js";
import { User, Lock, CheckCircle2, AlertCircle } from "lucide-react";
import { authFetch } from "../../../lib/api.js";

export default function DeviceAuthPage() {
  const [code, setCode] = useState("");
  const [status, setStatus] = useState<"idle" | "submitting" | "success" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || code.length < 8) return;

    setStatus("submitting");
    setErrorMessage("");

    try {
      const response = await authFetch(apiUrl("/api/oauth/device/approve"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_code: code.trim().toUpperCase() }),
      });

      const data = await response.json();

      if (response.ok && data.success) {
        setStatus("success");
      } else {
        setStatus("error");
        setErrorMessage(data.error === "invalid_code" ? "Invalid or expired code." : "An error occurred.");
      }
    } catch (err) {
      setStatus("error");
      setErrorMessage("Network error. Please try again.");
    }
  };

  const handleCodeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    let val = e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, "");
    if (val.length === 4 && code.length === 3) {
      val += "-";
    }
    if (val.length > 9) val = val.slice(0, 9);
    setCode(val);
  };

  return (
    <div style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: "100vh", background: "var(--bg-primary)" }}>
      <div style={{ background: "var(--bg-secondary)", padding: "40px", borderRadius: "12px", border: "1px solid var(--border-color)", width: "100%", maxWidth: "400px", textAlign: "center" }}>
        
        <div style={{ background: "var(--accent-color)", width: "48px", height: "48px", borderRadius: "50%", display: "flex", justifyContent: "center", alignItems: "center", margin: "0 auto 24px" }}>
          <Lock color="white" />
        </div>

        <h1 style={{ fontSize: "24px", margin: "0 0 8px", color: "var(--text-primary)" }}>Connect an Agent</h1>
        <p style={{ color: "var(--text-secondary)", marginBottom: "32px", fontSize: "14px", lineHeight: "1.5" }}>
          Your AI Agent is requesting access to your workspace. Please enter the 8-character code provided by the agent.
        </p>

        {status === "success" ? (
          <div style={{ background: "rgba(34, 197, 94, 0.1)", padding: "16px", borderRadius: "8px", color: "#22c55e", display: "flex", flexDirection: "column", alignItems: "center", gap: "12px" }}>
            <CheckCircle2 size={32} />
            <span style={{ fontWeight: 500 }}>Agent Authorized Successfully!</span>
            <p style={{ margin: 0, fontSize: "13px", color: "var(--text-secondary)" }}>
              You can now close this window and return to your agent.
            </p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            <div>
              <input
                type="text"
                placeholder="ABCD-1234"
                value={code}
                onChange={handleCodeChange}
                disabled={status === "submitting"}
                style={{
                  width: "100%",
                  padding: "16px",
                  fontSize: "24px",
                  textAlign: "center",
                  letterSpacing: "4px",
                  borderRadius: "8px",
                  border: "2px solid var(--border-color)",
                  background: "var(--bg-primary)",
                  color: "var(--text-primary)",
                  outline: "none",
                  transition: "border-color 0.2s"
                }}
              />
            </div>

            {status === "error" && (
              <div style={{ color: "#ef4444", fontSize: "13px", display: "flex", alignItems: "center", justifyContent: "center", gap: "6px" }}>
                <AlertCircle size={14} /> {errorMessage}
              </div>
            )}

            <button
              type="submit"
              disabled={code.length < 9 || status === "submitting"}
              style={{
                width: "100%",
                padding: "14px",
                background: "var(--accent-color)",
                color: "white",
                border: "none",
                borderRadius: "8px",
                fontSize: "16px",
                fontWeight: 600,
                cursor: code.length < 9 || status === "submitting" ? "not-allowed" : "pointer",
                opacity: code.length < 9 || status === "submitting" ? 0.7 : 1,
                transition: "opacity 0.2s"
              }}
            >
              {status === "submitting" ? "Verifying..." : "Authorize Agent"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
