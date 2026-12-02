import type { Metadata } from "next";

import { OrderApp } from "@/components/order-app";

export const metadata: Metadata = { title: "App · Mistline" };

export default function AppPage() {
  return (
    <div className="shell">
      <OrderApp />
    </div>
  );
}
