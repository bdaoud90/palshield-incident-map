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
│   └── app.js                    # filters, map, records list, monthly chart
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

- **Filters** — period (presets, year, or a month range; dragging across the monthly chart also sets it), perpetrator, governorate, source, fatal-only, and a locality/keyword search. Each option shows its record count under the other active filters.
- **Map** — density view (fatal incidents weigh more) or points view with clustering. Selecting a record opens it on the map; "Only records in map view" keeps the list in step with the map.
- **Monthly chart** — stacked by settlers / Israeli military / other, with a table view for screen readers and anyone who wants the numbers.
- **Who and where** — breakdown by perpetrator, governorate and locality; each row filters or moves the map.

### URL parameters

| Parameter | Effect |
|---|---|
| `?theme=dark` | Campaign dark mode |
| `?embed=1` | Hides the page heading and intro for use inside an iframe |

Filter state lives in the hash (`#period=2024-01..2026-12&perp=1&gov=Hebron&fatal=1&mode=points`), so any view can be shared with the "Copy link" button.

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
6. Merges with `masafer_yatta_static.json` so the South Hebron Hills granular layer is preserved.
7. Writes `incidents.json`, commits if changed.
8. GitHub Pages serves the updated file. The map picks it up on next page load (no cache, no CDN propagation delay).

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

## Data terms

ACLED data is used under their [Terms of Use & Attribution Policy](https://acleddata.com/terms-of-use/). Attribution is displayed in the app methodology section. The output JSON is a heavily filtered, reformatted subset — not a redistribution of ACLED's raw data. For the same reason the tracker does not offer a bulk download of records.
