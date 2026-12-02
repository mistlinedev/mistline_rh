"use client";

import { createContext, useContext } from "react";

import { deployment, type WebMarket } from "@/lib/deployment";

/** The market the order page is showing. The page sets it, everything inside reads it. */
export const MarketContext = createContext<WebMarket>(deployment.markets[0]);

export const useSelectedMarket = () => useContext(MarketContext);

/** The symbol of an order's token, for lists that mix markets. */
export function symbolFor(token: string): string {
  return deployment.markets.find((m) => m.token.toLowerCase() === token.toLowerCase())?.symbol ?? "token";
}
