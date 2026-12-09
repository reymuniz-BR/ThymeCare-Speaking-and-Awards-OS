// Import the old Lovable (Supabase) data into Firestore.
//
//   npm run import:lovable -- <export-dir>            dry run: report only, writes nothing
//   npm run import:lovable -- <export-dir> --apply    back up Firestore, then write
//
// <export-dir> holds one file per table: <table>.csv or <table>.json (an array
// of rows). Uses the Admin SDK with Application Default Credentials
// (`gcloud auth application-default login` as the project owner), so it
// bypasses firestore.rules. Never overwrites an existing document; safe to rerun.
// Rules and what is skipped: src/lib/lovable-import.ts.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import config from "../firebase-applet-config.json" with { type: "json" };
import { createAdminBackend } from "../src/integrations/supabase/firestore/admin-backend.ts";
import { parseExport, planImport } from "../src/lib/lovable-import.ts";

const [dir, flag] = process.argv.slice(2);
if (!dir) throw new Error("Usage: npm run import:lovable -- <export-dir> [--apply]");
const apply = flag === "--apply";

if (!getApps().length) initializeApp({ projectId: config.projectId });
const fs = getFirestore(config.firestoreDatabaseId);

const tables = {};
for (const file of readdirSync(dir)) {
  const ext = extname(file);
  if (ext !== ".csv" && ext !== ".json") continue;
  tables[basename(file, ext)] = parseExport(file, readFileSync(join(dir, file), "utf8"));
}

const uidByEmail = new Map();
for (const p of tables.profiles ?? []) {
  const email = String(p.email ?? "")
    .trim()
    .toLowerCase();
  if (!email) continue;
  try {
    uidByEmail.set(email, (await getAuth().getUserByEmail(email)).uid);
  } catch (err) {
    // Has not signed in to Podium yet: keeps the old id (listed in the report).
    // Anything else (credentials, quota project) must stop the run.
    if (err?.code !== "auth/user-not-found") throw err;
  }
}

const existing = new Map();
const snapshot = {};
for (const table of Object.keys(tables)) {
  const docs = await fs.collection(table).get();
  existing.set(table, new Set(docs.docs.map((d) => d.id)));
  snapshot[table] = docs.docs.map((d) => ({ id: d.id, data: d.data() }));
}

const { writes, report } = planImport({ tables, uidByEmail, existing });
console.log(JSON.stringify(report, null, 2));
console.log(`\n${writes.length} documents to write.`);

if (!apply) {
  console.log("Dry run: nothing written. Rerun with --apply to write.");
} else if (writes.length) {
  mkdirSync("backups", { recursive: true });
  const file = `backups/pre-lovable-import-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify(snapshot));
  console.log(`Backed up the touched collections to ${file}`);
  await createAdminBackend(fs).write(writes);
  console.log(`Wrote ${writes.length} documents.`);
}
