#!/usr/bin/env python3
"""
refresh.py — Refresh the West Bank incident dataset for PALSHIELD's map.

Runs in GitHub Actions on a schedule. Pulls fresh data from ACLED's API
(OAuth password grant), filters to Israeli aggressor / Palestinian civilian
victim, deduplicates, merges with the static Masafer Yatta documentation
dataset, and writes `incidents.json` for the front-end to consume.

Env vars (set as GitHub Secrets):
  ACLED_EMAIL       - email registered with acleddata.com
  ACLED_PASSWORD    - account password

Modes:
  python refresh.py               fetch, filter, classify and write incidents.json
  python refresh.py --profile     fetch and print aggregate counts of the ACLED
                                  columns (no file is written, no rows printed)
  python refresh.py --reclassify  re-run harm-type tagging on the existing
                                  incidents.json without contacting ACLED (uses the
                                  stored, shortened notes, so it is less complete
                                  than a full refresh)

Files in the repo:
  masafer_yatta_static.json - persistent Masafer Yatta records (manual updates)
  incidents.json            - OUTPUT, served to the front-end
"""

import json
import os
import re
import sys
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

import requests

ROOT          = Path(__file__).parent
OUTPUT_PATH   = ROOT / "incidents.json"
MASAFER_PATH  = ROOT / "masafer_yatta_static.json"

TOKEN_URL     = "https://acleddata.com/oauth/token"
API_URL       = "https://acleddata.com/api/acled/read"
PAGE_SIZE     = 5000

ISRAELI_PATTERNS = [
    "Military Forces of Israel",
    "Settlers (Israel)",
    "Police Forces of Israel",
    "Settlement Emergency Squad",
    "Private Security Forces (Israel)",
    "Unidentified Armed Group (Israel)",
]
ISRAELI_RE = re.compile("|".join(re.escape(p) for p in ISRAELI_PATTERNS))

PERPETRATORS = [
    "Israeli Military",          # 0
    "Settlers",                  # 1
    "Israeli Police",            # 2
    "Private Security (Israel)", # 3
    "Unidentified (Israeli)",    # 4
]

SOURCES = [
    {"code": "ACLED", "name": "ACLED — Armed Conflict Location & Event Data",
     "url": "https://acleddata.com"},
    {"code": "MYDoc", "name": "Masafer Yatta Field Documentation",
     "url": ""},
]


# ── Harm types ──────────────────────────────────────────────────────────────
# What happened to people and property, for planning protective support.
# A record can carry several types; the front end reads them as a bitmask
# (bit i = HARM_TYPES[i]). Order is roughly by severity and is part of the
# data contract: append new types at the end, never reorder.
HARM_TYPES = [
    ("killing",   "Killing"),
    ("shooting",  "Shooting, explosives or armed threat"),
    ("assault",   "Assault or injury"),
    ("detention", "Abduction or detention"),
    ("raid",      "Raid or incursion"),
    ("arson",     "Arson or fire"),
    ("homes",     "Damage to or demolition of buildings"),
    ("agri",      "Crops, trees, livestock or water"),
    ("land",      "Land seizure, outposts or displacement"),
    ("theft",     "Theft or looting"),
    ("vehicles",  "Attack on vehicles or roads"),
    ("threat",    "Threats, harassment or blocked access"),
    ("crowd",     "Tear gas or stun grenades"),
    ("other",     "Other or unclassified"),
]
HARM_BIT = {code: 1 << i for i, (code, _) in enumerate(HARM_TYPES)}


def _rx(pattern: str) -> re.Pattern:
    return re.compile(pattern, re.IGNORECASE)


_PEOPLE = (r"(a |an |two |three |four |several |dozens of |\d+ )?(palestinians?|men|man|women|woman|"
           r"children|child|boys?|girls?|farmers?|shepherds?|herders?|residents|people|family|families|"
           r"workers?|students?|journalists?|paramedics?|elderly|youths?|teenagers?|worshipp?ers?)")
_BUILDING = (r"(houses?|homes?|residential|dwellings?|tents?|shelters?|structures?|buildings?|rooms?|"
             r"barracks?|caravans?|shops?|stores?|workshops?|mosques?|schools?|facilit(y|ies)|"
             r"windows?|doors?|sheds?)")

# Keyword rules over ACLED's English event summary. Tuned on 2016–2026
# West Bank records; see README for how to check and adjust them.
HARM_RULES = [
    ("shooting", _rx(r"\b(shot|shoot|shooting|opened (random )?fire|live (fire|ammunition|bullets|rounds)|"
                     r"gunfire|gunshots?|fired (live|shots|bullets|rounds|into)|rubber(-coated)? (steel )?bullets?|"
                     r"firearms?|gun ?point|rifles?|pistols?|armed with (guns|weapons|rifles|pistols)|"
                     r"drones?|air ?strikes?|airstrikes?|missiles?|explosives?|blew up|blown up|detonat\w*|"
                     r"(dropped|threw) (a )?bombs?)\b")),
    ("assault",  _rx(r"\b(assault\w*|beat(en|ing|s)?( up)?|injur\w*|wound\w*|stabb?\w*|bruis\w*|"
                     r"pepper[- ]spray\w*|sprayed|physically|kick\w*|punch\w*|clubs?|batons?|sticks|iron bars?|"
                     r"ran over|run over|rammed|sexual\w*|rape\w*|molest\w*|hospitali[sz]\w*|"
                     r"(threw|throwing|hurled) stones at " + _PEOPLE + r"|attacked " + _PEOPLE + r")\b")),
    ("detention", _rx(r"\b(abduct\w*|detain\w*|detention|arrest\w*|kidnap\w*|handcuff\w*|blindfold\w*|"
                      r"interrogat\w*|tied (him|her|them|up)|held (him|her|them|hostage|captive))\b")),
    ("raid",     _rx(r"\b(raid\w*|storm\w*|incursions?|invad\w*|broke into|break-in|"
                     r"entered (the |a )?(village|town|camp|house|home|area|community))\b")),
    ("arson",    _rx(r"\b(set fire|set on fire|set (\S+ ){1,4}on fire|sets? alight|torch\w*|arson|"
                     r"burn(ed|t|ing|s)?|fire to|firebomb\w*|incendiar\w*|blaze|ablaze|"
                     r"caus\w* (a )?fire|fire (broke out|erupted))\b")),
    ("homes",    _rx(r"\b(demolish\w*|demolition\w*|dismantl\w*|tore down|self-demoli\w*|"
                     r"(damag\w*|vandali[sz]\w*|smash\w*|destroy\w*|wreck\w*|broke|breaking)\b.{0,40}\b" + _BUILDING + r"|"
                     + _BUILDING + r"\b.{0,30}\b(damag\w*|vandali[sz]\w*|smash\w*|destroy\w*|wreck\w*))\b")),
    ("agri",     _rx(r"\b(olive\w*|trees?|saplings?|seedlings?|crops?|harvest\w*|orchards?|vineyards?|grapes?|"
                     r"wheat|barley|greenhouses?|agricultur\w*|farm\w*|uproot\w*|razed\b.{0,40}\b(lands?|fields?|plots?|dunums?)|"
                     r"livestock|sheep|goats?|"
                     r"cattle|cows?|camels?|horses?|donkeys?|herds?|flocks?|grazing|graze|pastur\w*|"
                     r"shepherd\w*|herder\w*|poultry|chickens?|beehives?|cisterns?|wells?|springs?|irrigation|"
                     r"solar panels?|piped|water (tanks?|pipes?|lines?|networks?|sources?|supply|tankers?|pumps?|"
                     r"reservoirs?|pools?|wells?|springs?))\b")),
    ("land",     _rx(r"\b(outposts?|(seiz\w*|confiscat\w*|took over|taking over|takeover of|annex\w*)\b.{0,30}\b"
                     r"(lands?|dunums?|areas?|plots?|hill(top)?s?)|fenc(e|ed|ing) off|land grab|"
                     r"(established|set up|setting up|placed|erected|installed)\b.{0,30}\b(outposts?|tents?|"
                     r"caravans?|mobile homes?|structures?|fences?)|displac\w*|expel\w*|evict\w*|"
                     r"forced (\w+ )?(to leave|out|from)|left their (area|homes?|community|lands?))\b")),
    ("theft",    _rx(r"\b(stole|stolen|steal\w*|theft|loot\w*|plunder\w*|"
                     r"(seiz\w*|confiscat\w*)\b.{0,30}\b(livestock|sheep|goats?|cattle|cows?|chickens?|horses?|"
                     r"donkeys?|crops|tanks?|tractors?|vehicles?|cars?|equipment|tools|money|phones?|"
                     r"belongings|bulldozers?|generators?|cameras?))\b")),
    ("vehicles", _rx(r"\b(vehicles?|cars?|trucks?|bus(es)?|tractors?|ambulances?|taxis?|motorcycles?|"
                     r"(on|along) (the |a )?(main |bypass |settler |settlement )?(road|street|highway))\b")),
    ("threat",   _rx(r"\b(threat\w*|intimidat\w*|harass\w*|chas(ed|ing) (\w+ )?(away|out|off)|roadblocks?|"
                     r"(blocked|closed|sealed)\b.{0,20}\b(roads?|entrances?|access|gates?)|"
                     r"prevent\w*\b.{0,40}\b(from|access|reaching)|denied\b.{0,20}\baccess|obstruct\w*)\b")),
    ("crowd",    _rx(r"\b(tear[- ]gas|stun grenades?|sound bombs?|skunk water|gas canisters?)\b")),
]

# ACLED sub-event types that settle a harm type on their own.
SUB_EVENT_HARM = {
    "Abduction/forced disappearance": ("detention",),
    "Arrests": ("detention",),
    "Sexual violence": ("assault",),
    "Air/drone strike": ("shooting",),
    "Shelling/artillery/missile attack": ("shooting",),
    "Remote explosive/landmine/IED": ("shooting",),
    "Grenade": ("shooting",),
}

# ACLED's West Bank summaries often open with a label ("Land seizure: …").
NOTE_PREFIX_RE = re.compile(r"^\s*([A-Za-z][A-Za-z /,&-]{2,40}):\s")
NOTE_PREFIX_HARM = {
    "land seizure":      ("land",),
    "displacement":      ("land",),
    "looting":           ("theft",),
    "property seizure":  ("theft",),
    "arrests":           ("detention",),
    "security measures": ("threat",),
}

# Masafer Yatta violation types (index in masafer_yatta_static.json) → harm types.
MASAFER_VT_HARM = {
    "Arbitrary arrest or detention of a Palestinian":                        ("detention",),
    "Armed assault on a Palestinian":                                        ("assault", "shooting"),
    "Arson or damage to Palestinian cars or other property":                 ("vehicles",),
    "Arson or damage to Palestinian farmland, crops, or irrigation systems": ("agri",),
    "Arson or damage to Palestinian homes":                                  ("homes",),
    "Assault on a Palestinian using sticks or other blunt objects":          ("assault",),
    "Attack on or theft of Palestinian livestock":                           ("agri", "theft"),
    "Construction or expansion of an Israeli outpost":                       ("land",),
    "Demolition of a Palestinian home":                                      ("homes",),
    "Invasion of private Palestinian property":                              ("raid",),
    "Other":                                                                 ("other",),
    "Raid on a Palestinian village by Israeli security forces":              ("raid",),
    "Roadblock restricting Palestinian movement":                            ("threat",),
    "Verbal or armed threat on Palestinians by Israeli security forces":     ("threat",),
}


# A vehicle mention only counts when it is not the perpetrators' own vehicle.
_OWN_VEHICLE_RE = _rx(r"\b(military|army|police|israeli|settlers?'?|settlement|border police|jeeps?|undercover)"
                      r"\s+(\w+\s+)?(vehicles?|cars?|trucks?|bus(es)?|jeeps?|bulldozers?)\b")


def _harm_rule_hits(code: str, rx: re.Pattern, notes: str) -> bool:
    if code != "vehicles":
        return bool(rx.search(notes))
    return bool(rx.search(_OWN_VEHICLE_RE.sub(" ", notes)))


def classify_harm(notes: str, fatalities: int, sub_event: str = "", extra=()) -> int:
    """Harm-type bitmask for one record. Unmatched records get "other"."""
    codes = set(extra)
    if fatalities > 0:
        codes.add("killing")
    codes.update(SUB_EVENT_HARM.get(sub_event or "", ()))
    notes = notes or ""
    m = NOTE_PREFIX_RE.match(notes)
    if m:
        codes.update(NOTE_PREFIX_HARM.get(m.group(1).strip().lower(), ()))
    for code, rx in HARM_RULES:
        if _harm_rule_hits(code, rx, notes):
            codes.add(code)
    if not codes:
        codes.add("other")
    return sum(HARM_BIT[c] for c in codes)


# Settlers and Israeli forces acting together, from ACLED's actor coding or the summary.
SETTLER_ACTOR_RE = re.compile(r"Settlers \(Israel\)|Settlement Emergency Squad")
FORCES_ACTOR_RE  = re.compile(r"Military Forces of Israel|Police Forces of Israel")
JOINT_NOTE_RE = _rx(r"\b((under the protection of|protected by|accompanied by|backed by|escorted by|"
                    r"with the (support|backing|protection|cover) of|alongside|together with)\s+"
                    r"(the\s+)?israeli\s+(military\s+|security\s+|border\s+|police\s+)?(forces|soldiers|army|police)|"
                    r"(israeli\s+)?(forces|soldiers)\s+(protected|accompanied|escorted|backed)\s+(the\s+)?settlers|"
                    r"settlers\s+(in|wearing)\s+(military\s+)?uniform)\b")


def joint_flag(actor1: str, assoc1: str, notes: str, perp: int) -> int:
    actors = f"{actor1};{assoc1}"
    if SETTLER_ACTOR_RE.search(actors) and FORCES_ACTOR_RE.search(actors):
        return 1
    if perp == 1 and JOINT_NOTE_RE.search(notes or ""):
        return 1
    return 0


def split_actors(value: str) -> list[str]:
    """'Farmers (Palestine); Women (Palestine)' → ['Farmers', 'Women']."""
    out = []
    for part in (value or "").split(";"):
        name = re.sub(r"\s*\((Palestine|Israel|International)\)\s*$", "", part.strip())
        if name and name != "Civilians":
            out.append(name)
    return out


def split_sources(value: str) -> list[str]:
    return [s.strip() for s in (value or "").split(";") if s.strip()]


def to_int(value, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def legacy_key(r: dict) -> tuple:
    return (r["d"], r["lat"], r["lng"], r["p"], (r.get("n") or "")[:80])


def categorize_actor(actor: str) -> int:
    if not actor:
        return 4
    if "Settler" in actor or "Settlement" in actor:
        return 1
    if "Military Forces" in actor:
        return 0
    if "Police Forces" in actor:
        return 2
    if "Private Security" in actor:
        return 3
    return 4


def clean_notes(n: str, limit: int = 220) -> str:
    if not n:
        return ""
    n = re.sub(r"\s+", " ", str(n)).strip()
    if len(n) <= limit:
        return n
    return n[:limit].rsplit(" ", 1)[0] + "…"


LOGIN_ATTEMPTS = 4      # waits of 15, 30 and 60 s between them


def _describe(resp: requests.Response) -> str:
    """Status, content type and size only: Actions logs on this repo are public."""
    ctype = resp.headers.get("Content-Type", "no content type").split(";")[0]
    return f"HTTP {resp.status_code}, {ctype}, {len(resp.content)} bytes"


def get_access_token(email: str, password: str, attempts: int = LOGIN_ATTEMPTS) -> str:
    """OAuth password grant. Returns a 24h bearer token.

    ACLED's token endpoint sometimes answers 2xx with an empty or HTML body
    instead of a token (runs on 2026-11-26 and 2026-12-20); a later attempt
    gets through, so those answers, 5xx, 408/429 and network errors are
    retried with backoff. Any other 4xx (e.g. wrong credentials) fails at once.
    """
    last = ""
    for i in range(attempts):
        try:
            resp = requests.post(TOKEN_URL, headers={
                "Content-Type": "application/x-www-form-urlencoded",
            }, data={
                "username":   email,
                "password":   password,
                "grant_type": "password",
                "client_id":  "acled",
                "scope":      "authenticated",
            }, timeout=30)
        except requests.RequestException as e:
            last = type(e).__name__
        else:
            if 400 <= resp.status_code < 500 and resp.status_code not in (408, 429):
                try:
                    code = resp.json().get("error", "")
                except ValueError:
                    code = ""
                raise SystemExit(f"ACLED login refused ({_describe(resp)}{', ' + code if code else ''}). "
                                 "Check the ACLED_EMAIL and ACLED_PASSWORD secrets.")
            if resp.ok:
                try:
                    token = resp.json().get("access_token")
                except ValueError:
                    token = None
                if token:
                    return token
            last = _describe(resp)
        if i < attempts - 1:
            wait = 15 * 2 ** i
            print(f"  ! login attempt {i + 1} of {attempts} got no token ({last}); retrying in {wait}s", flush=True)
            time.sleep(wait)
    raise SystemExit(f"ACLED login failed after {attempts} attempts; last answer: {last}")


def fetch_acled(token: str) -> list[dict]:
    """Fetch all West Bank events since 2016 using ACLED cursor pagination.

    ACLED deprecated offset (`page=`) pagination on 2026-10-27. Start with
    cursor=0; each response carries `next_cursor`, which is null on the last page.
    """
    rows = []
    cursor = 0
    n = 0
    while True:
        params = {
            "_format":     "json",
            "country":     "Palestine",
            "admin1":      "West Bank",
            "event_date":  "2016-01-01|2099-12-31",
            "event_date_where": "BETWEEN",
            "limit":       PAGE_SIZE,
            "cursor":      cursor,
        }
        r = requests.get(API_URL, params=params, headers={
            "Authorization": f"Bearer {token}",
        }, timeout=60)
        if not r.ok:
            # raise_for_status() alone hides ACLED's explanation of a 4xx
            raise RuntimeError(f"ACLED {r.status_code} for {r.url}\n{r.text[:1000]}")
        data = r.json()
        if data.get("success") is False:
            raise RuntimeError(f"ACLED error: {data}")
        batch = data.get("data", [])
        n += 1
        rows.extend(batch)
        print(f"  batch {n}: +{len(batch)} rows (cumulative {len(rows)})", flush=True)
        next_cursor = data.get("next_cursor")
        if not batch or next_cursor is None:
            break
        if next_cursor == cursor:
            raise RuntimeError(f"ACLED cursor did not advance (stuck at {cursor})")
        cursor = next_cursor
    return rows


def is_target_row(r: dict) -> bool:
    """Israeli aggressor, Palestinian civilian target."""
    return bool(ISRAELI_RE.search(r.get("actor1", "") or "")) and \
        (r.get("actor2", "") or "") == "Civilians (Palestine)"


def filter_and_shape(raw: list[dict], previous: dict, today: str) -> tuple[list[dict], dict]:
    """Apply Israeli-aggressor / Palestinian-civilian filter, shape for app.

    `previous` carries first-seen dates from the last incidents.json so that
    `a` (the date a record first appeared in the tracker) survives refreshes.
    Returns the records and the lookup tables they index into.
    """
    out    = []
    seen   = set()
    groups = Counter()
    outlets = Counter()
    staged = []
    for r in raw:
        if not is_target_row(r):
            continue
        actor1 = r.get("actor1", "") or ""
        try:
            lat = float(r.get("latitude"))
            lng = float(r.get("longitude"))
        except (TypeError, ValueError):
            continue
        date = r.get("event_date", "")
        notes = r.get("notes", "") or ""
        # dedupe key
        key = (date, round(lat, 5), round(lng, 5), actor1, notes[:80])
        if key in seen:
            continue
        seen.add(key)
        perp = categorize_actor(actor1)
        fatalities = to_int(r.get("fatalities"))
        rec = {
            "d":   date,
            "lat": round(lat, 5),
            "lng": round(lng, 5),
            "g":   r.get("admin2", ""),
            "l":   r.get("location", ""),
            "p":   perp,
            "f":   fatalities,
            "n":   clean_notes(notes),
            "s":   0,  # source: ACLED
            # classified on the full summary, before it is shortened
            "h":   classify_harm(notes, fatalities, r.get("sub_event_type", "")),
        }
        event_id = (r.get("event_id_cnty") or "").strip()
        if event_id:
            rec["id"] = event_id
        gp = to_int(r.get("geo_precision"), 1)
        if gp > 1:
            rec["gp"] = gp
        tp = to_int(r.get("time_precision"), 1)
        if tp > 1:
            rec["tp"] = tp
        if joint_flag(actor1, r.get("assoc_actor_1", "") or "", notes, perp):
            rec["jm"] = 1
        rec["a"] = first_seen(rec, r.get("timestamp"), previous, today)
        grp = split_actors(r.get("assoc_actor_2", "") or "")
        src = split_sources(r.get("source", "") or "")
        groups.update(set(grp))
        outlets.update(set(src))
        staged.append((rec, grp, src))

    group_list  = [g for g, _ in groups.most_common()]
    outlet_list = [o for o, _ in outlets.most_common()]
    gi = {g: i for i, g in enumerate(group_list)}
    oi = {o: i for i, o in enumerate(outlet_list)}
    for rec, grp, src in staged:
        if grp:
            rec["ag"] = [gi[g] for g in grp]
        if src:
            rec["o"] = [oi[o] for o in src]
        out.append(rec)
    return out, {"affected_groups": group_list, "outlets": outlet_list}


def load_previous() -> dict:
    """First-seen dates from the incidents.json currently in the repo."""
    prev = {"by_id": {}, "legacy": set(), "generated": None}
    if not OUTPUT_PATH.exists():
        return prev
    try:
        payload = json.loads(OUTPUT_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return prev
    prev["generated"] = payload.get("generated")
    for r in payload.get("incidents", []):
        if r.get("s") != 0:
            continue
        if r.get("id") and r.get("a"):
            prev["by_id"][r["id"]] = r["a"]
        prev["legacy"].add(legacy_key(r))
    return prev


def first_seen(rec: dict, timestamp, previous: dict, today: str) -> str:
    """Date the record first appeared in the tracker.

    Known IDs keep their stored date. Records already present before IDs were
    stored (first run after the upgrade) take ACLED's last-update date, capped
    at the previous refresh. Anything else is new today.
    """
    if rec.get("id") in previous["by_id"]:
        return previous["by_id"][rec["id"]]
    if legacy_key(rec) in previous["legacy"] and previous["generated"]:
        ts = to_int(timestamp, 0)
        ts_date = datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d") if ts else previous["generated"]
        return min(ts_date, previous["generated"])
    return today


def load_masafer_static() -> tuple[list[dict], list[str]]:
    """Load the static Masafer Yatta dataset from the repo, if present."""
    if not MASAFER_PATH.exists():
        print(f"  (no {MASAFER_PATH.name} found — skipping)", flush=True)
        return [], []
    with MASAFER_PATH.open() as f:
        payload = json.load(f)
    records = payload.get("incidents", [])
    vtypes  = payload.get("violation_types", [])
    updated = payload.get("updated")
    for r in records:
        tag_masafer(r, vtypes)
        if updated:
            r["a"] = updated
    return records, vtypes


def tag_masafer(r: dict, vtypes: list[str]) -> None:
    """Harm types for a Masafer Yatta record come from its documented violation types."""
    extra = []
    for i in r.get("vt", []):
        if 0 <= i < len(vtypes):
            extra.extend(MASAFER_VT_HARM.get(vtypes[i], ("other",)))
    # the record's text only lists violation types, so no keyword pass
    r["h"] = classify_harm("", to_int(r.get("f")), extra=extra)


def build_payload(incidents: list[dict], tables: dict, violation_types: list[str], today: str) -> dict:
    governorates = sorted({r["g"] for r in incidents if r.get("s") == 0 and r.get("g")})
    return {
        "schema":          2,
        "generated":       today,
        "date_range":      {"start": min(r["d"] for r in incidents), "end": max(r["d"] for r in incidents)},
        "perpetrators":    PERPETRATORS,
        "sources":         SOURCES,
        "governorates":    governorates,
        "violation_types": violation_types,
        "harm_types":      [{"code": c, "label": l} for c, l in HARM_TYPES],
        "affected_groups": tables.get("affected_groups", []),
        "outlets":         tables.get("outlets", []),
        "hrp_monthly":     [],
        "incidents":       incidents,
    }


def write_payload(payload: dict) -> None:
    OUTPUT_PATH.write_text(
        json.dumps(payload, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
    size_kb = OUTPUT_PATH.stat().st_size / 1024
    print(f"→ Wrote {OUTPUT_PATH.name}: {len(payload['incidents']):,} incidents, {size_kb:.0f} KB", flush=True)


def print_harm_summary(incidents: list[dict]) -> None:
    counts = Counter()
    for r in incidents:
        for i, (code, _) in enumerate(HARM_TYPES):
            if r.get("h", 0) & (1 << i):
                counts[code] += 1
    print("  harm types (records can carry several):", flush=True)
    for code, label in HARM_TYPES:
        print(f"    {counts[code]:7,}  {label}", flush=True)


def profile(raw: list[dict]) -> None:
    """Aggregate counts only: safe for public Actions logs (no notes, no rows)."""
    rows = [r for r in raw if is_target_row(r)]
    print(f"\n=== PROFILE: {len(rows):,} of {len(raw):,} West Bank rows match the tracker filter ===")
    if rows:
        print("columns returned:", ", ".join(sorted(rows[0].keys())))

    def show(title, counter, top=40):
        print(f"\n-- {title} ({len(counter)} distinct)")
        for value, n in counter.most_common(top):
            print(f"  {n:7,}  {value or '(blank)'}")

    for col in ("disorder_type", "event_type", "sub_event_type", "geo_precision",
                "time_precision", "civilian_targeting", "source_scale", "inter1", "interaction"):
        show(col, Counter(str(r.get(col, "")) for r in rows))
    show("assoc_actor_1 (split)", Counter(a for r in rows for a in split_sources(r.get("assoc_actor_1", ""))))
    show("assoc_actor_2 (split)", Counter(a for r in rows for a in split_sources(r.get("assoc_actor_2", ""))))
    show("tags (split)", Counter(t for r in rows for t in split_sources(r.get("tags", ""))))
    show("source outlets (split)", Counter(s for r in rows for s in split_sources(r.get("source", ""))))
    show("actor1 x geo_precision", Counter(f"{categorize_actor(r.get('actor1',''))}:{r.get('geo_precision')}" for r in rows))

    lags = []
    for r in rows:
        ts = to_int(r.get("timestamp"), 0)
        try:
            ev = datetime.strptime(r.get("event_date", ""), "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        if ts:
            lags.append((datetime.fromtimestamp(ts, timezone.utc) - ev).days)
    if lags:
        lags.sort()
        q = lambda p: lags[int(p * (len(lags) - 1))]
        print(f"\n-- days from event to ACLED last update: median {q(.5)}, p75 {q(.75)}, p90 {q(.9)}")

    harm = [classify_harm(r.get("notes", ""), to_int(r.get("fatalities")), r.get("sub_event_type", "")) for r in rows]
    print_harm_summary([{"h": h} for h in harm])
    other_only = sum(1 for h in harm if h == HARM_BIT["other"])
    print(f"  unclassified: {other_only:,} ({other_only / max(len(harm), 1):.0%})")
    show("sub_event_type of unclassified rows",
         Counter(r.get("sub_event_type", "") for r, h in zip(rows, harm) if h == HARM_BIT["other"]))


def reclassify() -> int:
    """Re-tag the existing incidents.json offline (shortened notes only)."""
    if not OUTPUT_PATH.exists():
        print(f"ERROR: {OUTPUT_PATH.name} not found", file=sys.stderr)
        return 1
    payload = json.loads(OUTPUT_PATH.read_text(encoding="utf-8"))
    vtypes = payload.get("violation_types", [])
    for r in payload["incidents"]:
        if r.get("s") == 1:
            tag_masafer(r, vtypes)
            continue
        r["h"] = classify_harm(r.get("n", ""), to_int(r.get("f")))
        if joint_flag("", "", r.get("n", ""), r.get("p", 4)):
            r["jm"] = 1
        else:
            r.pop("jm", None)
    payload["schema"] = 2
    payload["harm_types"] = [{"code": c, "label": l} for c, l in HARM_TYPES]
    payload.setdefault("affected_groups", [])
    payload.setdefault("outlets", [])
    print_harm_summary(payload["incidents"])
    write_payload(payload)
    return 0


def main(argv: list[str]) -> int:
    if "--reclassify" in argv:
        return reclassify()
    profile_only = "--profile" in argv

    email    = os.environ.get("ACLED_EMAIL")
    password = os.environ.get("ACLED_PASSWORD")
    if not email or not password:
        print("ERROR: set ACLED_EMAIL and ACLED_PASSWORD env vars", file=sys.stderr)
        return 1

    print("→ Authenticating with ACLED…", flush=True)
    token = get_access_token(email, password)
    print("  ✓ token acquired", flush=True)

    print("→ Fetching West Bank events…", flush=True)
    raw = fetch_acled(token)
    print(f"  ✓ {len(raw):,} raw rows", flush=True)
    if not raw:
        print("ERROR: ACLED returned 0 rows; refusing to overwrite incidents.json", file=sys.stderr)
        return 1

    if profile_only:
        profile(raw)
        return 0

    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    print("→ Filtering, shaping and classifying…", flush=True)
    acled_records, tables = filter_and_shape(raw, load_previous(), today)
    print(f"  ✓ {len(acled_records):,} ACLED records after filter+dedupe", flush=True)

    print("→ Loading Masafer Yatta static dataset…", flush=True)
    masafer_records, violation_types = load_masafer_static()
    print(f"  ✓ {len(masafer_records):,} Masafer Yatta records", flush=True)

    incidents = acled_records + masafer_records
    print_harm_summary(incidents)
    write_payload(build_payload(incidents, tables, violation_types, today))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
