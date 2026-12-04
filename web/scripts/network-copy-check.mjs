// Fails a Robinhood Chain mainnet build (chain 4663) whose static output still links the testnet
// explorer or tells users they are on testnet (audit M7-04). Runs after next build. Any other chain
// is skipped, so the testnet build is unchanged.
//
//   node scripts/network-copy-check.mjs [outDir]
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MAINNET_CHAIN_ID = 4663;

/** What a mainnet build must not ship, with a label for the report. */
export const TESTNET_PATTERNS = [
  { label: "testnet explorer", re: /explorer\.testnet/i },
  { label: "Robinhood Chain testnet", re: /Robinhood\s+Chain\s+testnet/i },
  { label: "faucet", re: /faucet/i },
];

// @veilstop/shared defines both Robinhood chains with defineChain calls in one module, so the bundler
// keeps the testnet definition in every bundle even when nothing uses it. That dead object is the only
// place the testnet words may appear in a mainnet script, so it is cut out before the scan. Setting
// "sideEffects": false in packages/shared/package.json would drop it at build time instead.
export const UNUSED_TESTNET_CHAIN = /\{\s*id\s*:\s*46630\s*,\s*name\s*:\s*"Robinhood Chain Testnet"[^{}]*(?:\{[^{}]*(?:\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}[^{}]*)*\}[^{}]*)*\}/g;

const SCRIPT = new Set([".js", ".mjs"]);
const TEXT = new Set([".html", ".htm", ".js", ".mjs", ".css", ".json", ".txt", ".xml", ".svg", ".webmanifest", ".rsc"]);

function walk(dir, files = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, files);
    else files.push(p);
  }
  return files;
}

/** Every testnet pattern found in the text files under `outDir`, as "file: [label] ...context...". */
export function findTestnetCopy(outDir) {
  const hits = [];
  for (const file of walk(outDir)) {
    const rel = relative(outDir, file).replaceAll("\\", "/");
    // Top-level Pages control files (_headers, _redirects) have no extension. Fonts and images are skipped.
    if (!TEXT.has(extname(file)) && !(rel.startsWith("_") && !rel.includes("/"))) continue;
    const raw = readFileSync(file, "utf8");
    const text = SCRIPT.has(extname(file)) ? raw.replace(UNUSED_TESTNET_CHAIN, "") : raw;
    for (const { label, re } of TESTNET_PATTERNS) {
      const m = re.exec(text);
      if (m) hits.push(`${rel}: [${label}] ...${text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).replace(/\s+/g, " ")}...`);
    }
  }
  return hits;
}

/** { skipped: true } off mainnet, else { skipped: false, hits }. Throws when `outDir` is missing on mainnet. */
export function checkNetworkCopy({ chainId, outDir }) {
  if (chainId !== MAINNET_CHAIN_ID) return { skipped: true, hits: [] };
  if (!existsSync(outDir)) throw new Error(`no build output at ${outDir}, run next build first`);
  return { skipped: false, hits: findTestnetCopy(outDir) };
}

function main() {
  const webDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const outDir = process.argv[2] ?? join(webDir, "out");
  const { chainId } = JSON.parse(readFileSync(join(webDir, "src", "generated", "deployment.json"), "utf8"));
  const result = checkNetworkCopy({ chainId, outDir });
  if (result.skipped) {
    console.log(`network copy check: chain ${chainId} is not mainnet, skipped`);
    return;
  }
  if (result.hits.length) {
    console.error(`network copy check: ${result.hits.length} testnet hit(s) in a chain ${chainId} build, refusing`);
    for (const h of result.hits.slice(0, 40)) console.error("  " + h);
    process.exit(1);
  }
  console.log(`network copy check: chain ${chainId} build has no testnet explorer, testnet wording or faucet`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
