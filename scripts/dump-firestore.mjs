// Dump every Podium collection to stdout as { table: [docs] } (read-only).
//   npx tsx scripts/dump-firestore.mjs > live.json
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import config from "../firebase-applet-config.json" with { type: "json" };
import { TABLE_SCHEMA } from "../src/integrations/supabase/firestore/schema.generated.ts";
initializeApp({ projectId: config.projectId });
const fs = getFirestore(config.firestoreDatabaseId);
const out = {};
for (const t of Object.keys(TABLE_SCHEMA)) {
  const s = await fs.collection(t).get();
  out[t] = s.docs.map((d) => ({ ...d.data(), id: d.id }));
}
process.stdout.write(JSON.stringify(out));
