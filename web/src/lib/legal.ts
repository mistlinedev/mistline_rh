// Shared facts for the Terms and Privacy pages. Network wording follows the synced deployment, so a
// mainnet build never says "test tokens" and a testnet build never claims real value.

export const LEGAL_UPDATED = "2026-12-03";

export const MAINNET_CHAIN_ID = 4663;

export function networkLine(chainId: number): string {
  return chainId === MAINNET_CHAIN_ID
    ? "This site runs on Robinhood Chain mainnet. Orders move real Stock Tokens and USDG."
    : "This site runs on Robinhood Chain testnet. Its tokens are test tokens with no value, and nothing you do here moves real assets.";
}

export const LEGAL_LINKS = [
  { href: "/terms/", label: "Terms" },
  { href: "/privacy/", label: "Privacy" },
] as const;
