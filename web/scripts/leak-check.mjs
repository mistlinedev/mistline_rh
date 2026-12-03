// Refuses a deploy when the static build contains a term from the operator's local list.
// The list lives in <repo>/.local/leak-terms.txt, which git ignores on purpose, and LEAK_TERMS
// can point elsewhere. A missing list fails closed. Source maps fail too.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "out");
const termsPath = process.env.LEAK_TERMS ?? join(here, "..", "..", ".local", "leak-terms.txt");

if (!existsSync(termsPath)) {
  console.error(`leak check: no term list at ${termsPath}, refusing to deploy`);
  process.exit(1);
}
if (!existsSync(outDir)) {
  console.error("leak check: no out/ folder, run next build first");
  process.exit(1);
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const rules = [];
for (const raw of readFileSync(termsPath, "utf8").split(/\r?\n/)) {
  const line = raw.trim();
  if (!line || line.startsWith("#")) continue;
  if (line.startsWith("re:")) rules.push({ label: line, re: new RegExp(line.slice(3), "gi") });
  else if (line.startsWith("prose:")) rules.push({ label: line, re: new RegExp(`[A-Za-z]{2,} ${escape(line.slice(6))} [A-Za-z]{2,}`, "gi") });
  else rules.push({ label: line, re: new RegExp(`(?<![A-Za-z0-9_])${escape(line)}(?![A-Za-z0-9_])`, "gi") });
}

const TEXT = new Set([".html", ".js", ".mjs", ".css", ".json", ".txt", ".xml", ".svg", ".webmanifest"]);
// The Pages Functions answer visitors too (error messages show in the network tab), so their
// sources are scanned alongside the static build.
const webDir = join(here, "..");
const roots = [outDir, join(webDir, "functions"), join(webDir, "src", "near-ai"), join(webDir, "src", "earnings"), join(webDir, "src", "edge"), join(webDir, "src", "envelopes"), join(webDir, "src", "agent-status")].filter(existsSync);
const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
};
roots.forEach(walk);

const hits = [];
for (const file of files) {
  const rel = file.startsWith(outDir) ? relative(outDir, file).replaceAll("\\", "/") : "web/" + relative(webDir, file).replaceAll("\\", "/");
  const ext = extname(file);
  if (ext === ".map") {
    hits.push(`${rel}: source map file`);
    continue;
  }
  // Top-level Pages control files (_headers, _redirects) have no extension. Fonts and images are skipped.
  if (!TEXT.has(ext) && !(rel.startsWith("_") && !rel.includes("/"))) continue;
  const text = readFileSync(file, "utf8");
  if (text.includes("sourceMappingURL=")) hits.push(`${rel}: sourceMappingURL`);
  for (const { label, re } of rules) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) hits.push(`${rel}: [${label}] ...${text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).replace(/\s+/g, " ")}...`);
  }
}

if (hits.length) {
  console.error(`leak check: ${hits.length} hit(s), deploy refused`);
  for (const h of hits.slice(0, 40)) console.error("  " + h);
  process.exit(1);
}
console.log(`leak check: ${files.length} files clean against ${rules.length} terms`);
