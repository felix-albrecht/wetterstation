# Wetterstation KHG — Web-Dashboard

An interactive, browser-based dashboard for the raw measurements of the KHG
weather station in Gräfelfing (near Munich). It visualises temperature, rain,
humidity, pressure, wind and solar radiation, compares the station's yearly
temperature with the **global** trend (NASA GISTEMP), and overlays long-term
**reference climatologies** for the other metrics so the local data can be put
in context.

The raw data is the public archive at
<https://ag.wetterstation.mykhg.de/Wetterdaten/Rohdaten/>.

**Live demo:** <https://felix-albrecht.github.io/wetterstation/>

## Running it locally

### Option A — local live server (pulls fresh data from the archive)

```bash
python3 server.py                # then open http://localhost:8000
```

`server.py` (Python standard library only — no pip installs) discovers the file
list from the live archive, downloads + parses + aggregates the raw `.dat` files
on the server, and serves compact JSON to the browser.

Options: `--port 9000`, `--host 0.0.0.0`, `--no-browser`.

### Option B — static folder (no live fetching)

The aggregated data is also pre-computed into `data/*.json` and committed, so the
page works as a pure static site. Just serve the folder with anything:

```bash
python3 -m http.server 8770      # then open http://localhost:8770
```

The page automatically uses the live `/api/…` endpoints when `server.py` is
running, and falls back to the static `data/…` files otherwise.

### Refreshing the pre-computed data

The archive grows over time. To update the static data set:

```bash
python3 server.py --build        # writes data/*.json
```

`--build` downloads whatever it needs straight from the live archive, so it works
even on a fresh clone with no local copy of the raw files.

## What you get

* **Temperatur** — yearly mean (bar), monthly mean per year (lines), year×month
  heatmap, plus an ERA5 monthly-climatology reference line.
* **Globaler Vergleich** — Gräfelfing vs. global temperature anomaly with linear
  trend lines and °C/decade warming rates. The global series goes back to **2000**
  for context; every station year is shown, but incomplete years appear as **grey
  diamonds** and are excluded from the station trend. Anomalies use the climatology
  method (deviation of each present month from its long-term monthly mean), so
  partial years are comparable without seasonal bias.
* **Niederschlag / Feuchte / Luftdruck / Wind** — yearly + monthly views, each with
  an ERA5 reference climatology overlaid for comparison.
* **Sonne** — yearly + monthly views with a **PVGIS** reference (the open EU
  counterpart of the Global Solar Atlas), converted to 24h-mean W/m² so it is
  directly comparable to the station's `SO` readings.
* **Windrose** — mean wind speed per 10° direction sector.

Years are coloured with the *inferno* palette, so they read as an ordered
progression rather than a busy rainbow.

## Data sources & how it works

| Layer | Source | Endpoint / file |
|-------|--------|-----------------|
| Station raw data | KHG archive | `/api/years`, `/api/year/<year>` → `data/years.json`, `data/year_<year>.json` |
| Global temperature | NASA GISTEMP v4 (J-D annual, base 1951–1980) | `/api/global` → `data/global.json` |
| Solar reference | PVGIS v5.2 (EU JRC), monthly GHI → 24h-mean W/m² | `/api/solar_reference` → `data/solar_reference.json` |
| Climate reference | Open-Meteo ERA5 reanalysis, monthly climatology 2015–2024 | `/api/reference` → `data/reference.json` |

The KHG archive, GISTEMP and PVGIS do **not** send CORS headers, so a browser
cannot fetch them directly from a page hosted elsewhere — that is exactly why the
data is pre-baked for the static deployment (and proxied by `server.py` in live
mode).

### Notes on the data

* The ground sensor (`Boden`, archived as `…KHG-Keller.dat`) provides temperature,
  pressure, humidity and rain; the roof sensor (`Dach`) provides wind and solar.
* Sanity filters: temperature −40…60 °C, humidity 0…100 %, pressure 900…1100 hPa.
* The station temperature trend is fitted only on years with **complete** 12-month
  coverage; partial years are still plotted (grey diamonds) but don't enter the fit.
* The reference comparisons are climatologies for the station location: pressure
  carries a small constant offset (sensor is at station elevation, the reanalysis
  at the model surface), and the reanalysis 10 m wind reads lower than the exposed
  roof anemometer. Both are expected — compare the *shape* of the seasonal cycle.
