# West Bank Civilian Harm Tracker

Static web app + data pipeline for [PALSHIELD's](https://palshield.org) interactive map of documented settler and Israeli military violence against Palestinian civilians in the West Bank.

Served via GitHub Pages. Embedded in WordPress via `<iframe>`.

## Repo layout

```
.
├── index.html                    # the tracker (loads incidents.json)
├── assets/
│   ├── tokens.css                # PALSHIELD design-system tokens, copied verbatim
│   ├── app.css                   # tracker components and layout, built on tokens.css
│   └── app.js                    # filters, map, records list, watchlist, monthly chart
├── vendor/                       # self-hosted Leaflet, leaflet.heat, markercluster, Inter, IBM Plex Mono (licences included)
├── incidents.json                # OUTPUT — refreshed daily by GitHub Actions
├── masafer_yatta_static.json     # persistent layer, manually updated
├── refresh.py                    # the refresh script
├── requirements.txt
└── .github/
    └── workflows/
        └── refresh.yml           # daily cron + manual trigger
```

No build step. Everything the page needs is in the repo, so the only third-party request a visitor makes is for OpenStreetMap tiles.

## Front end

The interface follows the PALSHIELD design system: institutional light mode by default, Tyrian purple as the single accent, IBM Plex Mono for labels and figures, one 1px border weight, sentence case. `assets/tokens.css` is a byte-for-byte copy of the system's `tokens.css`; when the tokens change, copy the new file over and bump the `?v=` query on the three asset links in `index.html`.

What it does:

- **Filters** — period (presets, year, or a month range; dragging across the monthly chart also sets it), perpetrator, harm type, governorate, source, and a locality/keyword search. Each option shows its record count under the other active filters. Perpetrators are grouped: settlers, Israeli military, Israeli police, and "Other Israeli actors" (private security and unidentified). If the data has no harm types (an `incidents.json` written before schema 2), the harm filter is hidden and the older "Fatal only" toggle comes back.
- **Map** — three views:
  - *Localities* (default): one circle per place named by the source. Area = number of records, colour = share attributed to settlers in four steps. Records placed at a governorate or city centre ("Jenin - Unspecified", ACLED geo-precision 3) are drawn dashed. Selecting a circle opens a profile: records, settler share, fatalities, latest record, the five most frequent harm types, and the last 90 complete days against the 90 before.
  - *Density*: heatmap; fatal incidents weigh more, approximate placements are left out. "Weight recent incidents more" halves an incident's weight every 90 days.
  - *Points*: one marker per record, clustered.
- **Localities to watch** — ranks localities by records in the last 90 complete days against the 90 days before, with settler share and the most frequent harm types. The most recent four weeks are left out because sources are still reporting them (see below). Rank by most records, largest rise, or "none in prior year". Follows every filter except the period.
- **Monthly chart** — stacked by settlers / Israeli military / other, with a table view. Months still inside the reporting delay are shaded and marked "Still being reported".
- **Who, what and where** — breakdown by perpetrator, harm type, governorate and locality; each row filters or moves the map.
- **New records** — records first seen in the last 7 days carry a "New" badge, and the list can be sorted by the date each record was added.

### Reporting delay

ACLED publishes with a lag. Across the tracker's own daily snapshots (Oct–Dec 2026, n = 829 new records) the median gap between event date and first appearance was 7 days, the 75th percentile 20 days and the 90th 29 days; about 85% of records had appeared within 28 days. The front end uses `LAG_DAYS = 28` in `assets/app.js` for the provisional band and the watchlist window. Re-measure it from the git history of `incidents.json` if the source's behaviour changes.

### URL parameters

| Parameter | Effect |
|---|---|
| `?theme=dark` | Campaign dark mode |
| `?embed=1` | Hides the page heading and intro for use inside an iframe |

Filter state lives in the hash (`#period=2024-01..2026-12&perp=1&harm=arson,agri&gov=Hebron&mode=density&recent=1`), so any view can be shared with the "Copy link" button. `mode` is `density` or `points` (Localities is the default and is left out); `harm` takes the codes listed below. Old links with `fatal=1` open as `harm=killing`.

### Embedding in WordPress

The page posts its height to the parent window so the iframe can size itself:

```html
<iframe id="palshield-tracker" src="https://<your-pages-host>/palshield-incident-map/?embed=1"
        title="West Bank civilian harm tracker" style="width:100%;border:0;min-height:1200px" loading="lazy"></iframe>
<script>
  window.addEventListener('message', function (e) {
    if (e.origin !== 'https://<your-pages-host>') return;
    if (e.data && e.data.type === 'palshield-tracker:height') {
      document.getElementById('palshield-tracker').style.height = e.data.height + 'px';
    }
  });
</script>
```

## How the refresh works

1. **GitHub Actions** runs `refresh.py` daily at 06:00 UTC (also triggerable manually from the Actions tab).
2. The script authenticates with ACLED via OAuth password grant.
3. Pulls all West Bank events since 2016 (paginated, 5000 rows per call).
4. Filters to: aggressor = Israeli military / settlers / police / settlement emergency squad / private security / unidentified Israeli; victim = Palestinian civilians. Drops everything else (Palestinian armed groups, intra-Palestinian incidents, protest activity — covered elsewhere).
5. Deduplicates by (date, lat, lng, actor, notes prefix).
6. Tags each record with harm types from the full event notes, ACLED's sub-event type and the "Looting:"/"Property destruction:" style prefixes (see below), and records the date each event first appeared in the tracker.
7. Merges with `masafer_yatta_static.json` so the South Hebron Hills granular layer is preserved. Its records get harm types from their violation types.
8. Writes `incidents.json`, commits if changed.
9. GitHub Pages serves the updated file. The map picks it up on next page load (no cache, no CDN propagation delay).

### Other modes

| Command | What it does |
|---|---|
| `python refresh.py --profile` | Fetches from ACLED and prints aggregate counts only: column names, value counts for the categorical columns (event type, sub-event type, geo- and time-precision, civilian targeting, source scale, associated actors, tags), the event-to-publication lag, and harm-type totals. Writes nothing. No row-level data is printed, because Actions logs on a public repository are public. |
| `python refresh.py --reclassify` | Re-tags harm types on the existing `incidents.json` without contacting ACLED. It works from the shortened notes stored in the file, so it finds fewer tags than a full refresh. Use it to test rule changes locally. |

The workflow's manual trigger has a `profile` checkbox that runs the first of these instead of a refresh (and skips the commit).

## Data contract (`incidents.json`, schema 2)

Top level: `schema`, `generated`, `date_range`, `sources`, `perpetrators`, `governorates`, `violation_types`, `harm_types` (`[{code, label}]`), `affected_groups`, `outlets`, `incidents`.

Per incident:

| Key | Meaning |
|---|---|
| `d` | event date (`YYYY-MM-DD`) |
| `lat`, `lng` | coordinates as recorded by the source |
| `l`, `g` | locality, governorate |
| `p` | perpetrator index into `perpetrators` |
| `f` | reported fatalities |
| `n` | notes, shortened |
| `s` | source index (0 = ACLED, 1 = Masafer Yatta) |
| `vt` | Masafer Yatta violation-type indices |
| `h` | harm types, bitmask: bit *i* = `harm_types[i]` |
| `id` | ACLED `event_id_cnty` |
| `gp`, `tp` | ACLED geo- and time-precision, present only when above 1 (approximate) |
| `a` | date the record first appeared in the tracker |
| `jm` | 1 when settlers and Israeli forces are both reported as involved |
| `ag` | indices into `affected_groups` (who was targeted, from ACLED's associated actors) |
| `o` | indices into `outlets` (the publications ACLED cites) |

All schema-2 keys are additive: the front end runs on a schema-1 file and hides what it lacks.

### Harm types

| Bit | Code | Label |
|---|---|---|
| 0 | `killing` | Killing |
| 1 | `shooting` | Shooting, explosives or armed threat |
| 2 | `assault` | Assault or injury |
| 3 | `detention` | Abduction or detention |
| 4 | `raid` | Raid or incursion |
| 5 | `arson` | Arson or fire |
| 6 | `homes` | Damage to or demolition of buildings |
| 7 | `agri` | Crops, trees, livestock or water |
| 8 | `land` | Land seizure, outposts or displacement |
| 9 | `theft` | Theft or looting |
| 10 | `vehicles` | Attack on vehicles or roads |
| 11 | `threat` | Threats, harassment or blocked access |
| 12 | `crowd` | Tear gas or stun grenades |
| 13 | `other` | Other or unclassified |

A record can carry several. `killing` is set only when fatalities > 0; `other` only when nothing else matched. The rules are regular expressions in `HARM_RULES` in `refresh.py`, plus `SUB_EVENT_HARM`, `NOTE_PREFIX_HARM` and `MASAFER_VT_HARM`. The bit order is part of the data contract and shared links: add new types at the end, never reorder or reuse a bit. Tagging is automatic and approximate; spot-check a sample of records after changing a rule (`--reclassify` locally, then read the records for that type in the app).

## Required GitHub Secrets

Settings → Secrets and variables → Actions:

- `ACLED_EMAIL` — the email registered at [acleddata.com](https://acleddata.com/user/register)
- `ACLED_PASSWORD` — that account's password

Use an institutional email (`@palshield.org` or `@oleaobscura.com`) for the ACLED registration to get higher rate limits and better support.

## Updating the Masafer Yatta layer

The Masafer Yatta data does not have a public API. When the documentation project publishes a new dataset, regenerate `masafer_yatta_static.json` locally and commit it. The next scheduled refresh (or a manual workflow run) will pick it up automatically.

## Running locally

```bash
pip install -r requirements.txt
export ACLED_EMAIL='you@palshield.org'
export ACLED_PASSWORD='...'
python refresh.py
python -m http.server 8000     # then open http://localhost:8000/
```

After a change to the data contract lands on `main`, run the workflow once by hand (Actions → Refresh incident data → Run workflow) so `incidents.json` picks up the new fields before the next scheduled run.

## Data terms

ACLED data is used under their [Terms of Use & Attribution Policy](https://acleddata.com/terms-of-use/). Attribution is displayed in the app methodology section. The output JSON is a heavily filtered, reformatted subset — not a redistribution of ACLED's raw data. For the same reason the tracker does not offer a bulk download of records.
