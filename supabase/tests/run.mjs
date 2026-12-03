// Runs the database tests against a throwaway Postgres and PostgREST in Docker, the same pair a
// Supabase project serves the API with. Nothing remote is touched. Usage from the repo root:
//
//   node supabase/tests/run.mjs
//
// It applies bootstrap.sql and the migrations up to the F-12 step 1 migration, starts PostgREST,
// runs envelopes.db.test.ts (which applies step 2 itself, to test the state on both sides of the
// lock), then removes the containers and the network.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const migrations = join(here, "..", "migrations");
const LOCK = "20261202120100_envelope_insert_lock.sql";
const PG_IMAGE = "postgres:17-alpine";
const PGRST_IMAGE = "postgrest/postgrest:v12.2.12";

const id = randomBytes(4).toString("hex");
const net = `veilstop-dbtest-${id}`;
const pg = `veilstop-pg-${id}`;
const rest = `veilstop-rest-${id}`;
const jwtSecret = randomBytes(32).toString("hex");

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
const psqlFile = (sql) =>
  execFileSync("docker", ["exec", "-i", pg, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "postgres"], { input: sql, encoding: "utf8" });

function jwt(claims) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ ...claims, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${body}.${createHmac("sha256", jwtSecret).update(body).digest("base64url")}`;
}

async function freePort() {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let code = 1;
try {
  docker("network", "create", net);
  docker("run", "-d", "--rm", "--name", pg, "--network", net, "-e", "POSTGRES_PASSWORD=postgres", PG_IMAGE);
  for (let i = 0; ; i++) {
    const r = spawnSync("docker", ["exec", pg, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"], { encoding: "utf8" });
    if (r.status === 0) break;
    if (i > 60) throw new Error("postgres did not start");
    await sleep(500);
  }
  await sleep(1000);
  psqlFile(readFileSync(join(here, "bootstrap.sql"), "utf8"));
  for (const f of readdirSync(migrations).filter((n) => n.endsWith(".sql")).sort()) {
    if (f === LOCK) continue;
    psqlFile(readFileSync(join(migrations, f), "utf8"));
    console.log(`applied ${f}`);
  }

  const port = await freePort();
  docker(
    "run", "-d", "--rm", "--name", rest, "--network", net, "-p", `127.0.0.1:${port}:3000`,
    "-e", `PGRST_DB_URI=postgres://authenticator:authenticator@${pg}:5432/postgres`,
    "-e", "PGRST_DB_SCHEMAS=public",
    "-e", "PGRST_DB_ANON_ROLE=anon",
    "-e", `PGRST_JWT_SECRET=${jwtSecret}`,
    PGRST_IMAGE,
  );
  const url = `http://127.0.0.1:${port}`;
  // Each probe has its own timeout on a referenced timer. While PostgREST starts, the published port
  // can accept a connection and never answer, and AbortSignal.timeout does not keep Node running.
  for (let i = 0; ; i++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2000);
    try {
      const r = await fetch(`${url}/`, { signal: ac.signal });
      if (r.ok) break;
    } catch {
      // not up yet
    } finally {
      clearTimeout(timer);
    }
    if (i > 60) throw new Error("postgrest did not start");
    await sleep(500);
  }

  const test = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--test", "--test-concurrency=1", join(here, "envelopes.db.test.ts")],
    {
      cwd: repo,
      stdio: "inherit",
      env: {
        ...process.env,
        DBTEST_URL: url,
        DBTEST_PG: pg,
        DBTEST_LOCK: join(migrations, LOCK),
        DBTEST_ANON: jwt({ role: "anon" }),
        DBTEST_AUTHENTICATED: jwt({ role: "authenticated" }),
        DBTEST_SERVICE: jwt({ role: "service_role" }),
      },
    },
  );
  code = test.status ?? 1;
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
} finally {
  for (const args of [["rm", "-f", rest], ["rm", "-f", pg], ["network", "rm", net]]) spawnSync("docker", args, { stdio: "ignore" });
}
process.exit(code);
