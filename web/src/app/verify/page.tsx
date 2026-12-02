import type { Metadata } from "next";

import { VerifyView } from "@/components/verify-view";

export const metadata: Metadata = { title: "Verify · Mistline" };

export default function VerifyPage() {
  return (
    <div className="shell">
      <VerifyView />
    </div>
  );
}
