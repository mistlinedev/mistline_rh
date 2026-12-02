// Moves Next.js segment prefetch files to the flat names the router asks for.
// A static export built on Windows writes `out/app/__next.app/__PAGE__.txt`, while the browser
// requests `out/app/__next.app.__PAGE__.txt` (vercel/next.js#92339: path.relative returns
// backslashes there, and only forward slashes get turned into dots). Every such request was a
// 404 on the live site, so link prefetch never worked. A build on Linux already writes flat
// names, which leaves this script with nothing to do.
import { existsSync, readdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "out");
if (!existsSync(outDir)) {
  console.error("flatten segments: no out/ folder, run next build first");
  process.exit(1);
}

const filesUnder = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });

const moved = [];
const visit = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (!statSync(p).isDirectory()) continue;
    if (name === "_next") continue;
    if (!name.startsWith("__next.")) {
      visit(p);
      continue;
    }
    for (const file of filesUnder(p)) {
      const flat = `${name}.${relative(p, file).split(sep).join(".")}`;
      const target = join(dir, flat);
      if (existsSync(target)) throw new Error(`flatten segments: ${relative(outDir, target)} already exists`);
      renameSync(file, target);
      moved.push(relative(outDir, target).split(sep).join("/"));
    }
    // Remove the emptied folders, deepest first.
    const dirsUnder = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? [...dirsUnder(join(d, n)), join(d, n)] : []));
    for (const d of [...dirsUnder(p), p]) rmdirSync(d);
  }
};
visit(outDir);

console.log(moved.length ? `flatten segments: ${moved.length} files\n  ${moved.join("\n  ")}` : "flatten segments: nothing to move");
