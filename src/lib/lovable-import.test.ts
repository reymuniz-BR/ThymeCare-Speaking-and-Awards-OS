import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DbClient } from "../integrations/supabase/firestore/builder.ts";
import { MemoryBackend } from "../integrations/supabase/firestore/memory-backend.testing.ts";
import { parseCsv, planImport, userColumns } from "./lovable-import.ts";

const HAILEY_OLD = "11111111-1111-1111-1111-111111111111";
const GONE_OLD = "22222222-2222-2222-2222-222222222222";

const tables = {
  profiles: [
    { id: HAILEY_OLD, email: "Hailey@Inkhouse.com", full_name: "Hailey" },
    { id: GONE_OLD, email: "former@inkhouse.com", full_name: "Former" },
  ],
  opportunities: [
    {
      id: "op-1",
      name: "SXSW panel",
      created_by: HAILEY_OLD,
      owner_id: GONE_OLD,
      created_at: "2026-09-01T12:00:00Z",
    },
  ],
  allowed_emails: [{ email: "Former@inkhouse.com" }],
  user_roles: [{ user_id: GONE_OLD, role: "manager" }],
  job_secrets: [{ name: "hook", secret: "x" }],
  mystery_table: [{ id: "m" }],
};

describe("planImport", () => {
  it("keeps ids, remaps signed-in users, and leaves access to a person", () => {
    const { writes, report } = planImport({
      tables,
      uidByEmail: new Map([["hailey@inkhouse.com", "fb-hailey"]]),
      existing: new Map([["profiles", new Set(["fb-hailey"])]]),
    });

    const op = writes.find((w) => w.table === "opportunities");
    assert.equal(op?.id, "op-1");
    assert.equal(op?.type === "set" && op.data["created_by"], "fb-hailey");
    assert.equal(op?.type === "set" && op.data["owner_id"], GONE_OLD);

    // Hailey's Podium profile already exists, so her old one is not written over it.
    assert.deepEqual(report.tables["profiles"], { rows: 2, toWrite: 1, existing: 1 });
    assert.deepEqual(report.remappedUsers, [
      { email: "hailey@inkhouse.com", from: HAILEY_OLD, to: "fb-hailey" },
    ]);
    assert.deepEqual(report.unmappedUsers, [{ email: "former@inkhouse.com", id: GONE_OLD }]);
    assert.deepEqual(report.accessToGrant.emails, ["former@inkhouse.com"]);
    assert.deepEqual(report.accessToGrant.roles, [
      { email: "former@inkhouse.com", role: "manager" },
    ]);
    assert.deepEqual(report.skippedTables, ["job_secrets"]);
    assert.deepEqual(report.unknownTables, ["mystery_table"]);
    assert.ok(
      !writes.some((w) => ["allowed_emails", "user_roles", "job_secrets"].includes(w.table)),
    );
  });

  it("writes rows the app can read back through the normal client", async () => {
    const backend = new MemoryBackend();
    const db = new DbClient(backend);
    const { writes } = planImport({ tables, uidByEmail: new Map(), existing: new Map() });
    await backend.write(writes);
    const { data, error } = await db
      .from("opportunities")
      .select("id, name, created_by")
      .eq("id", "op-1")
      .single();
    assert.equal(error, null);
    assert.deepEqual(data, { id: "op-1", name: "SXSW panel", created_by: HAILEY_OLD });
  });

  it("is safe to run twice", () => {
    const first = planImport({ tables, uidByEmail: new Map(), existing: new Map() });
    const existing = new Map<string, Set<string>>();
    for (const w of first.writes)
      (existing.get(w.table) ?? existing.set(w.table, new Set()).get(w.table)!).add(w.id);
    const second = planImport({ tables, uidByEmail: new Map(), existing });
    assert.equal(second.writes.length, 0);
  });

  it("drops columns Podium does not have, and says which", () => {
    const { report } = planImport({
      tables: { speakers: [{ id: "s1", full_name: "A", legacy_col: 1 }] },
      uidByEmail: new Map(),
      existing: new Map(),
    });
    assert.deepEqual(report.unknownColumns, { speakers: ["legacy_col"] });
  });
});

describe("parseCsv", () => {
  it("reads quotes, newlines, nulls, booleans, numbers, JSON and Postgres arrays", () => {
    const rows = parseCsv(
      'id,name,notes,active,year,tags,meta,zip\nx,"A, B","line1\nline2 ""q""",true,2026,"{a,""b c""}","{""k"":1}",02134\ny,,,false,,{},,\n',
    );
    assert.deepEqual(rows[0], {
      id: "x",
      name: "A, B",
      notes: 'line1\nline2 "q"',
      active: true,
      year: 2026,
      tags: ["a", "b c"],
      meta: { k: 1 },
      zip: "02134",
    });
    assert.deepEqual(rows[1], {
      id: "y",
      name: null,
      notes: null,
      active: false,
      year: null,
      tags: {},
      meta: null,
      zip: null,
    });
  });
});

describe("array columns", () => {
  it("reads an empty CSV {} in a list column as an empty list", () => {
    const { writes } = planImport({
      tables: { speakers: parseCsv("id,full_name,topics\ns1,A,{}\n") },
      uidByEmail: new Map(),
      existing: new Map(),
    });
    assert.deepEqual(writes[0]?.type === "set" && writes[0].data["topics"], []);
  });
});

describe("userColumns", () => {
  it("finds every column that points at a person", () => {
    assert.ok(userColumns("opportunities").includes("created_by"));
    assert.ok(userColumns("profiles").includes("id"));
  });
});
