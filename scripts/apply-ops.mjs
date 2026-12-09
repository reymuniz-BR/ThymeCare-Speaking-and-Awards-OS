// Apply a planned list of Firestore writes (from scripts/lovable_report_to_ops.py).
//
//   npx tsx scripts/apply-ops.mjs <ops.json>            dry run: counts only
//   npx tsx scripts/apply-ops.mjs <ops.json> --apply    back up touched docs, then write
//
// "set" never overwrites: a doc that already exists is skipped, so reruns are safe.
// "update" only fills fields that are still empty at apply time.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import config from "../firebase-applet-config.json" with { type: "json" };
import { createAdminBackend } from "../src/integrations/supabase/firestore/admin-backend.ts";

const [file, flag] = process.argv.slice(2);
if (!file) throw new Error("Usage: npx tsx scripts/apply-ops.mjs <ops.json> [--apply]");
initializeApp({ projectId: config.projectId });
const fs = getFirestore(config.firestoreDatabaseId);

const empty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);
const todo = [];
const backup = [];
const counts = {};
for (const op of JSON.parse(readFileSync(file, "utf8"))) {
  const snap = await fs.collection(op.table).doc(op.id).get();
  let next = null;
  if (op.type === "set" && !snap.exists) next = op;
  if (op.type === "update" && snap.exists) {
    const cur = snap.data();
    const data = Object.fromEntries(Object.entries(op.data).filter(([k]) => empty(cur[k])));
    if (Object.keys(data).length) next = { ...op, data };
  }
  const key = `${op.table}:${op.type}:${next ? "write" : "skip"}`;
  counts[key] = (counts[key] ?? 0) + 1;
  if (!next) continue;
  todo.push(next);
  backup.push({ table: op.table, id: op.id, before: snap.exists ? snap.data() : null });
}
console.log(counts);
console.log(`${todo.length} writes.`);
if (flag !== "--apply") {
  console.log("Dry run: nothing written. Rerun with --apply to write.");
} else if (todo.length) {
  mkdirSync("backups", { recursive: true });
  const out = `backups/pre-lovable-report-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(out, JSON.stringify(backup));
  console.log(`Backed up ${backup.length} docs to ${out}`);
  const db = createAdminBackend(fs);
  for (let i = 0; i < todo.length; i += 400) await db.write(todo.slice(i, i + 400));
  console.log(`Wrote ${todo.length} documents.`);
}
