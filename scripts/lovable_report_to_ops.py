#!/usr/bin/env python3
"""Turn Hailey's Lovable "Data Export" markdown report into Firestore writes.

    python3 scripts/lovable_report_to_ops.py <export.md> <live.json> <out-dir>

<live.json> is a dump of the current Firestore collections (scripts/dump-firestore.mjs).
The report has no database ids, so rows are matched to Podium by normalised name.

Rules:
- Opportunities already in Podium keep every value they have. The export only
  fills fields that are empty in Podium; every disagreement goes to conflicts.csv.
- Anything not in Podium is added with a stable id (uuid5 of its name), so a
  rerun produces the same ids and the apply step skips what already exists.
- Alerts and monitoring checks are not imported: Podium generates its own.
"""
import csv, json, re, sys, unicodedata, uuid
from datetime import datetime, timezone

SRC, LIVE, OUT = sys.argv[1:4]
src = open(SRC, encoding="utf-8").read()
live = json.load(open(LIVE))
schema = open("src/integrations/supabase/firestore/schema.generated.ts").read()
NOW = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
NS = uuid.UUID("6f1c7a2e-3b8d-4c55-9a61-0d2b6c9e4f10")
HAILEY = next(p["id"] for p in live["profiles"] if p["email"] == "hailey@inkhouse.com")


def columns(table):
    m = re.search(rf"\n  {table}: \{{\s*columns: \[(.*?)\],\s*nullable: \[(.*?)\]", schema, re.S)
    return re.findall(r'"(\w+)"', m.group(1))


def doc(table, data):
    """Every schema column present (null when unknown), nothing else."""
    return {c: data.get(c) for c in columns(table)}


def sid(*parts):
    return str(uuid.uuid5(NS, "|".join(parts)))


def norm(s):
    s = unicodedata.normalize("NFKD", s).replace("’", "'").lower()
    s = re.sub(r"\b20\d\d\b", "", s)
    return re.sub(r"[^a-z0-9]+", "", s)


def ts(d):
    return f"{d}T12:00:00.000Z" if d and re.fullmatch(r"\d{4}-\d{2}-\d{2}", d) else NOW


def section(n):
    return re.search(rf"^## {n}\. .*?$(.*?)(?=^## \d+\. |\Z)", src, re.M | re.S).group(1)


def table_rows(text):
    lines = [l for l in text.splitlines() if l.startswith("|")]
    if len(lines) < 2:
        return []
    head = [c.strip() for c in lines[0].strip("|").split("|")]
    rows = []
    for l in lines[2:]:
        cells = [c.strip() for c in l.strip().strip("|").split("|")]
        rows.append({h: (None if v in ("—", "") else v) for h, v in zip(head, cells)})
    return rows


def snake(label):
    return re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")


def parse_list(lines):
    """Nested '- **Key:** value' markdown lists -> dicts / lists."""
    items = []  # (indent, key, value)
    for l in lines:
        m = re.match(r"^(\s*)- (?:\*\*(.+?):\*\*\s?)?(.*)$", l)
        if m:
            items.append((len(m.group(1)), m.group(2), m.group(3).strip()))

    def build(i, indent):
        # Children at `indent`: either all keyed (dict) or unkeyed (list).
        out_d, out_l = {}, []
        while i < len(items) and items[i][0] >= indent:
            ind, key, val = items[i]
            if ind > indent:
                i += 1
                continue
            child, j = (None, i + 1)
            if j < len(items) and items[j][0] > indent:
                child, j = build(j, items[j][0])
            if key is None:
                out_l.append(child if child is not None else val)
            elif val and isinstance(child, dict):
                # "- **Why:** x" with indented sibling keys: one record in a list.
                out_l.append({snake(key): val, **child})
            else:
                out_d[snake(key)] = child if child is not None else val
            i = j
        return (out_l if out_l else out_d), i

    return build(0, items[0][0])[0] if items else {}


def fix_brief(b):
    def as_list(x):
        return x if isinstance(x, list) else ([x] if x else [])

    def items(x):
        # A list of keyed items shows up as a list of dicts.
        return [i for i in as_list(x) if isinstance(i, dict)]

    out = {
        "pursue": b.get("pursue") or {"verdict": "", "rationale": ""},
        "narrative": b.get("narrative") or {"headline": "", "summary": ""},
        "best_matches": [],
        "reusable": items(b.get("reusable")),
        "proof_points": items(b.get("proof_points")),
        "judge_signals": items(b.get("judge_signals")),
        "gaps": items(b.get("gaps")),
        "evidence": items(b.get("evidence")),
        "weaknesses": [w for w in as_list(b.get("weaknesses")) if isinstance(w, str)],
    }
    for m in items(b.get("best_matches")):
        m["refs"] = as_list(m.get("refs"))
        if str(m.get("criteria_similarity", "")).isdigit():
            m["criteria_similarity"] = int(m["criteria_similarity"])
        out["best_matches"].append(m)
    for k in ("reusable", "proof_points", "evidence"):
        for m in out[k]:
            m["refs"] = as_list(m.get("refs"))
    if isinstance(b.get("spokesperson"), dict):
        out["spokesperson"] = b["spokesperson"]
    return out


ops, conflicts = [], []
report = {"added": {}, "filled": {}, "skipped_existing": {}, "unmatched": {}}


def add(table, data):
    ops.append({"type": "set", "table": table, "id": data["id"], "data": doc(table, data)})
    report["added"][table] = report["added"].get(table, 0) + 1


# ---------- opportunities ----------
OPP_MAP = {
    "Type": "type", "Status": "status", "Priority": "priority", "Tier": "tier",
    "Recommendation": "recommendation", "Client approval": "client_approval",
    "Final deadline": "final_deadline", "Date confidence": "deadline_type",
    "Monitoring on": "monitoring_enabled", "Change detected": "change_detected",
    "Description": "description", "Notes": "notes", "Monitoring notes": "monitoring_notes",
    "Location": "location", "Event date": "event_date", "Announcement date": "announcement_date",
    "Organizer": "organizer", "Website": "url", "Region": "region",
    "Application link": "application_url", "Category": "category", "Fit score": "fit_score",
    "Application stage": "application_stage", "Opens": "open_date", "Audience": "audience",
    "Application state": "application_state", "Deadline source": "deadline_source_url",
}
DATE_KINDS = {"open_date": "opens", "early_deadline": "extended_deadline", "final_deadline": "deadline",
              "announcement_date": "notification", "event_date": "event_start"}
ALIAS = {
    norm("Fierce Healthcare's 2026 Women of Influence"): norm("Fierce Healthcare Women of Influence"),
    norm("The Conference Board Employee:"): norm("The Conference Board Employee:\nEmployee Health Care Conference"),
}


def conv(col, v):
    if v in ("Yes", "No"):
        return v == "Yes"
    if col in ("tier", "fit_score") and v.isdigit():
        return int(v)
    return v


live_opps = {}
for r in live["opportunities"]:
    live_opps.setdefault(norm(r["name"]), []).append(r)
opp_id = {}  # norm(name) -> id, for every opportunity after the import
for k, rs in live_opps.items():
    opp_id[k] = rs[0]["id"]
live_dates = {(d["opportunity_id"], d["kind"]) for d in live["opportunity_dates"]}


def add_dates(oid, row, confidence):
    for col, kind in DATE_KINDS.items():
        if row.get(col) and (oid, kind) not in live_dates:
            live_dates.add((oid, kind))
            add("opportunity_dates", {"id": sid("date", oid, kind), "opportunity_id": oid, "kind": kind,
                                      "date": row[col], "confidence": confidence or "estimated",
                                      "note": "auto", "created_at": NOW, "updated_at": NOW})


for blk in re.split(r"^### ", section(4), flags=re.M)[1:]:
    name, _, body = blk.partition("\n")
    name = name.strip()
    raw = dict(re.findall(r"^- \*\*(.+?):\*\* (.*)$", body, re.M))
    row = {OPP_MAP[k]: conv(OPP_MAP[k], v.strip()) for k, v in raw.items() if k in OPP_MAP}
    key = ALIAS.get(norm(name), norm(name))
    if key in live_opps:
        cands = live_opps[key]
        p = next((c for c in cands if c["name"] == name), cands[0])
        fill = {}
        for col, v in row.items():
            pv = p.get(col)
            if pv in (None, "", []):
                fill[col] = v
            elif str(pv)[:10] != str(v)[:10]:
                conflicts.append({"opportunity": p["name"], "field": col, "podium (kept)": pv, "lovable": v})
        if fill:
            ops.append({"type": "update", "table": "opportunities", "id": p["id"], "data": fill})
            report["filled"]["opportunities"] = report["filled"].get("opportunities", 0) + 1
            add_dates(p["id"], fill, p.get("deadline_type"))
        opp_id[norm(name)] = p["id"]
    else:
        oid = sid("opportunity", name)
        opp_id[key] = oid
        data = {"tags": [], "priority": "medium", "tier": 2, "recommendation": "needs_review",
                "client_approval": "needs_approval", "deadline_type": "tbd", "monitoring_enabled": True,
                "change_detected": False, **row, "id": oid, "name": name, "source": "lovable_import",
                "created_by": HAILEY, "owner_id": None,
                "created_at": ts(raw.get("Added")), "updated_at": ts(raw.get("Last updated"))}
        add("opportunities", data)
        add_dates(oid, row, row.get("deadline_type"))


def find_opp(name):
    if not name:
        return None
    k = norm(name)
    return opp_id.get(ALIAS.get(k, k))


# ---------- submissions + briefs ----------
sub6 = section(6)
sub_id = {}
for r in table_rows(sub6.split("\n### ")[0]):
    oid = find_opp(r["Opportunity"])
    if not oid:
        report["unmatched"].setdefault("submissions", []).append(r["Title"])
        continue
    s = sid("submission", r["Title"])
    sub_id[r["Title"]] = (s, oid)
    add("submissions", {"id": s, "opportunity_id": oid, "title": r["Title"], "stage": r["Stage"] or "draft",
                        "submitted_at": r["Submitted"], "outcome": r["Outcome"], "outcome_notes": r["Outcome notes"],
                        "created_by": HAILEY, "assignee_id": HAILEY,
                        "created_at": ts(r["Created"]), "updated_at": ts(r["Created"])})
for blk in re.split(r"^### ", sub6, flags=re.M)[1:]:
    title, _, body = blk.partition("\n")
    title = title.strip()
    if title not in sub_id:
        continue
    gen = re.search(r"\*\*Strategy brief\*\* \(generated (\d{4}-\d{2}-\d{2})\)", body)
    brief = fix_brief(parse_list(body.splitlines()))
    s, oid = sub_id[title]
    add("submission_briefs", {"id": sid("brief", title), "submission_id": s, "opportunity_id": oid,
                              "brief": brief, "sources": [], "model": "lovable_import", "generated_by": HAILEY,
                              "created_at": ts(gen and gen.group(1)), "updated_at": ts(gen and gen.group(1))})

# ---------- discoveries ----------
live_disc = {norm(d["name"]) for d in live["discoveries"]}
for grp in re.split(r"^### ", section(7), flags=re.M)[1:]:
    status = re.match(r"(\w+)", grp).group(1).lower()
    for r in table_rows(grp):
        k = norm(r["Name"])
        if k in live_disc:
            report["skipped_existing"]["discoveries"] = report["skipped_existing"].get("discoveries", 0) + 1
            continue
        live_disc.add(k)
        add("discoveries", {
            "id": sid("discovery", r["Name"]), "name": r["Name"], "type": r["Type"], "organizer": r["Organizer"],
            "relevance_score": int(r["Relevance"]) if (r["Relevance"] or "").isdigit() else None,
            "confidence": r["Confidence"] or "medium", "estimated_deadline": r["Est. deadline"],
            "event_date": r["Event date"], "region": r["Region"], "rationale": r["Why it fits"],
            "source_url": r["Link"], "application_url": None, "categories": [], "source": "lovable_import",
            "status": status, "promoted_opportunity_id": find_opp(r["Name"]) if status == "promoted" else None,
            "created_at": ts(r["Found"]), "updated_at": ts(r["Found"])})

# ---------- library ----------
lib = section(8)
docs_part, _, snip_part = lib.partition("### Snippets")
for r in table_rows(docs_part):
    fid = re.search(r"/d/([\w-]+)", r["Link"] or "")
    add("content_assets", {"id": sid("asset", r["Name"]), "name": r["Name"], "category": r["Category"] or "other",
                           "folder_path": r["Folder"], "summary": r["Summary"],
                           "tags": [t.strip() for t in (r["Tags"] or "").split(",") if t.strip()],
                           "web_view_link": r["Link"], "drive_file_id": fid and fid.group(1),
                           "mime_type": ("application/vnd.google-apps.spreadsheet" if "/spreadsheets/" in (r["Link"] or "")
                                         else "application/vnd.google-apps.document"),
                           "last_synced_at": ts(r["Last synced"]), "created_at": ts(r["Last synced"]),
                           "updated_at": ts(r["Last synced"])})
for blk in re.split(r"^#### ", snip_part, flags=re.M)[1:]:
    title, _, body = blk.partition("\n")
    meta = dict(re.findall(r"^- \*\*(.+?):\*\* (.*)$", body, re.M))
    text = re.sub(r"\A(\s*- \*\*.+?:\*\* .*\n)+", "", body.lstrip("\n")).strip()
    add("content_snippets", {"id": sid("snippet", title.strip()), "title": title.strip(), "body": text,
                             "category": meta.get("Category", "boilerplate"),
                             "tags": [t.strip() for t in meta.get("Tags", "").split(",") if t.strip()],
                             "usage_count": int(meta.get("Times used", "0") or 0), "created_by": HAILEY,
                             "source_asset_id": None, "created_at": NOW, "updated_at": NOW})

# ---------- activity log (history) ----------
for i, r in enumerate(table_rows(section(12))):
    oid = find_opp(r["Opportunity"])
    add("activity_log", {"id": sid("activity", str(i), r["Date"] or "", r["Opportunity"] or "", r["Action"] or ""),
                         "action": r["Action"], "field": r["Field"], "old_value": r["Old"], "new_value": r["New"],
                         "summary": r["Summary"], "opportunity_id": oid, "entity_type": "opportunity",
                         "entity_id": oid, "actor_id": HAILEY, "created_at": ts(r["Date"])})

# ---------- dropdown options: report only ----------
live_tax = {(t["kind"], t["value"]) for t in live["taxonomy_options"]}
missing = [f'{r["Kind"]}:{r["Value"]}' for r in table_rows(section(13)) if (r["Kind"], r["Value"]) not in live_tax]
report["dropdown_values_missing_in_podium"] = missing
report["not_imported"] = {"alerts": len(table_rows(section(11))), "monitoring_checks": len(table_rows(section(10).split("### Detected")[0]))}
report["conflicts_kept_podium"] = len(conflicts)

json.dump(ops, open(f"{OUT}/ops.json", "w"), indent=1, default=str)
json.dump(report, open(f"{OUT}/report.json", "w"), indent=1)
with open(f"{OUT}/conflicts.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=["opportunity", "field", "podium (kept)", "lovable"])
    w.writeheader()
    w.writerows(conflicts)
print(json.dumps(report, indent=1))
print(len(ops), "writes")
