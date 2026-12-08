import { Suspense } from "react";
import DocumentPageClient from "./document-page-client.js";
import { RequireAuth } from "../../lib/auth-client.js";

export default function DocumentPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <RequireAuth>
        <DocumentPageClient />
      </RequireAuth>
    </Suspense>
  );
}
