/**
 * Moves the old Lovable (Supabase) data into Firestore, one table export at a
 * time. Pure planning: it reads exported rows and returns the writes plus a
 * report; scripts/import-lovable.mjs does the I/O.
 *
 * Rules:
 * - Rows keep their Supabase ids and timestamps, so links between tables hold.
 * - Supabase user ids are rewritten to the Firebase uid of the same email when
 *   that person has signed in to Podium; otherwise the old id is kept and the
 *   person is listed in the report.
 * - Existing Firestore documents are never overwritten (skipped and counted).
 * - Access and secrets are not copied: allowed_emails and user_roles are
 *   reported for a person to grant; job_secrets, webhook_runs and
 *   email_digest_log are skipped.
 */
import type { WriteOp } from "../integrations/supabase/firestore/backend.ts";
import { docIdFromRow } from "../integrations/supabase/firestore/builder.ts";
import {
  TABLE_SCHEMA,
  type TableName,
} from "../integrations/supabase/firestore/schema.generated.ts";

type Row = Record<string, unknown>;

export const SKIPPED_TABLES = ["job_secrets", "webhook_runs", "email_digest_log"] as const;
export const ACCESS_TABLES = ["allowed_emails", "user_roles"] as const;

/** text[] columns (from types.ts): a CSV "{}" there is an empty list, not an object. */
export const ARRAY_COLUMNS: Record<string, readonly string[]> = {
  content_assets: ["tags"],
  content_snippets: ["tags"],
  discoveries: ["categories"],
  opportunities: ["tags"],
  proof_points: ["tags"],
  speakers: ["topics"],
};

export type ImportReport = {
  tables: Record<string, { rows: number; toWrite: number; existing: number }>;
  skippedTables: string[];
  unknownTables: string[];
  unknownColumns: Record<string, string[]>;
  remappedUsers: Array<{ email: string; from: string; to: string }>;
  unmappedUsers: Array<{ email: string | null; id: string }>;
  accessToGrant: { emails: string[]; roles: Array<{ email: string | null; role: unknown }> };
};

/** Columns that hold a user id: FKs to profiles, profiles.id, and user_id. */
export function userColumns(table: TableName): string[] {
  const schema = TABLE_SCHEMA[table];
  const cols = new Set<string>();
  for (const fk of schema.relationships) {
    if (fk.referencedRelation === "profiles") fk.columns.forEach((c) => cols.add(c));
  }
  if (table === "profiles") cols.add("id");
  if ((schema.columns as readonly string[]).includes("user_id")) cols.add("user_id");
  return [...cols];
}

// -- parsing ---------------------------------------------------------------

/** RFC 4180 CSV: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text: string): Row[] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  const endField = () => {
    record.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") endField();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRecord();
    } else field += ch;
  }
  if (field !== "" || record.length) endRecord();
  const [header, ...body] = records.filter((r) => !(r.length === 1 && r[0] === ""));
  if (!header) return [];
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), coerce(r[i] ?? "")])));
}

/** CSV cells are text; turn the obvious shapes back into values. */
function coerce(cell: string): unknown {
  if (cell === "" || cell === "NULL") return null;
  if (cell === "true" || cell === "false") return cell === "true";
  if (/^-?\d+(\.\d+)?$/.test(cell) && !/^0\d/.test(cell)) return Number(cell);
  if (/^[[{]/.test(cell)) {
    try {
      return JSON.parse(cell);
    } catch {
      // Postgres array literal: {a,b,"c d"}
      if (cell.startsWith("{") && cell.endsWith("}")) {
        const inner = cell.slice(1, -1);
        if (inner === "") return [];
        return (inner.match(/"(?:[^"\\]|\\.)*"|[^,]+/g) ?? []).map((v) =>
          v.startsWith('"') ? JSON.parse(v) : v,
        );
      }
    }
  }
  return cell;
}

export function parseExport(name: string, text: string): Row[] {
  if (name.endsWith(".json")) {
    const data = JSON.parse(text);
    return Array.isArray(data) ? data : (data.rows ?? data.data ?? []);
  }
  return parseCsv(text);
}

// -- planning --------------------------------------------------------------

export function planImport(input: {
  tables: Record<string, Row[]>;
  /** Firebase uid by lowercase email, for people who have signed in to Podium. */
  uidByEmail: Map<string, string>;
  /** Document ids already in Firestore, by table. */
  existing: Map<string, Set<string>>;
}): { writes: WriteOp[]; report: ImportReport } {
  const report: ImportReport = {
    tables: {},
    skippedTables: [],
    unknownTables: [],
    unknownColumns: {},
    remappedUsers: [],
    unmappedUsers: [],
    accessToGrant: { emails: [], roles: [] },
  };
  const writes: WriteOp[] = [];

  // Old user id -> email, from the profiles export.
  const emailById = new Map<string, string>();
  for (const p of input.tables["profiles"] ?? []) {
    if (typeof p["id"] === "string" && typeof p["email"] === "string") {
      emailById.set(p["id"], p["email"].trim().toLowerCase());
    }
  }
  const idMap = new Map<string, string>();
  for (const [oldId, email] of emailById) {
    const uid = input.uidByEmail.get(email);
    if (uid) {
      idMap.set(oldId, uid);
      if (uid !== oldId) report.remappedUsers.push({ email, from: oldId, to: uid });
    } else report.unmappedUsers.push({ email, id: oldId });
  }
  const mapId = (v: unknown) => (typeof v === "string" && idMap.has(v) ? idMap.get(v) : v);

  for (const [name, rows] of Object.entries(input.tables)) {
    if ((SKIPPED_TABLES as readonly string[]).includes(name)) {
      report.skippedTables.push(name);
      continue;
    }
    if (name === "allowed_emails") {
      for (const r of rows)
        if (typeof r["email"] === "string")
          report.accessToGrant.emails.push(r["email"].trim().toLowerCase());
      continue;
    }
    if (name === "user_roles") {
      for (const r of rows)
        report.accessToGrant.roles.push({
          email: emailById.get(String(r["user_id"])) ?? null,
          role: r["role"],
        });
      continue;
    }
    if (!(name in TABLE_SCHEMA)) {
      report.unknownTables.push(name);
      continue;
    }
    const table = name as TableName;
    const known = new Set<string>(TABLE_SCHEMA[table].columns);
    const userCols = userColumns(table);
    const have = input.existing.get(table) ?? new Set<string>();
    const stats = { rows: rows.length, toWrite: 0, existing: 0 };

    for (const raw of rows) {
      const row: Row = {};
      for (const [k, v] of Object.entries(raw)) {
        if (!known.has(k)) {
          const list = (report.unknownColumns[table] ??= []);
          if (!list.includes(k)) list.push(k);
          continue;
        }
        let value = v;
        if (ARRAY_COLUMNS[table]?.includes(k) && value !== null && !Array.isArray(value)) {
          value =
            typeof value === "object" && Object.keys(value as object).length === 0 ? [] : [value];
        }
        row[k] = userCols.includes(k) ? mapId(value) : value;
      }
      const id = docIdFromRow(table, row);
      if (id === null) throw new Error(`${table}: a row has no id or key columns`);
      if (have.has(id)) {
        stats.existing++;
        continue;
      }
      have.add(id);
      writes.push({ type: "set", table, id, data: row });
      stats.toWrite++;
    }
    report.tables[table] = stats;
  }
  return { writes, report };
}
