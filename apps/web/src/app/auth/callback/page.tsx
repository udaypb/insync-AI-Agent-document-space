"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { takeAuth0ReturnTo, useInsyncAuth } from "../../../lib/auth-client.js";
import { Button } from "../../../components/ui/index.js";

export default function AuthCallbackPage() {
  const router = useRouter();
  const auth = useInsyncAuth();
  const [callbackTimedOut, setCallbackTimedOut] = useState(false);

  useEffect(() => {
    if (auth.isRealAuthenticated) {
      router.replace(takeAuth0ReturnTo());
    }
  }, [auth.isRealAuthenticated, router]);

  useEffect(() => {
    if (auth.isRealAuthenticated || auth.realAuthError) return;
    const timeout = window.setTimeout(() => setCallbackTimedOut(true), 12000);
    return () => window.clearTimeout(timeout);
  }, [auth.isRealAuthenticated, auth.realAuthError]);

  if (!auth.isRealAuthenticated && (auth.realAuthError || callbackTimedOut)) {
    return (
      <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24, color: "var(--text-primary)" }}>
        <section style={{ width: "100%", maxWidth: 420, border: "1px solid var(--border-color)", borderRadius: 12, padding: 24, background: "var(--bg-secondary)" }}>
          <h1 style={{ margin: "0 0 8px", fontSize: "1.2rem" }}>Sign in could not be completed</h1>
          <p style={{ margin: "0 0 18px", color: "var(--text-secondary)", lineHeight: 1.5 }}>
            {auth.realAuthError || "The sign-in callback did not finish. Start a new sign-in attempt or open the demo workspace."}
          </p>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <Button variant="primary" onClick={() => void auth.login("/dashboard")}>Try again</Button>
            <Button onClick={() => void auth.startDemo()}>Open demo workspace</Button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", color: "var(--text-secondary)" }}>
      Completing sign in...
    </main>
  );
}
