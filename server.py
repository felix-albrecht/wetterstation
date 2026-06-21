#!/usr/bin/env python3
"""
Wetterstation KHG – Web dashboard server
========================================
A tiny, dependency-free server (Python standard library only) that powers an
interactive web version of the weather-analysis plots.

What it does
------------
* Serves the static frontend (index.html / app.js / style.css) on http://localhost:8000
* Discovers the available .dat files *dynamically* from the live archive:
      https://ag.wetterstation.mykhg.de/Wetterdaten/Rohdaten/
* Downloads + parses + aggregates the raw measurements on the server side and
  returns compact JSON to the browser (so the browser never has to download
  hundreds of MB of raw data).
* Re-uses the already-downloaded local "Jahr YYYY/" folders as a cache when they
  exist, and fetches anything missing straight from the website.
* Fetches NASA GISTEMP global temperature anomalies for the global-trend overlay.

The weather archive sends **no CORS headers**, so a browser cannot fetch those
files directly from a page hosted elsewhere. Routing the requests through this
local server (same origin as the page) sidesteps that completely.

Usage
-----
    python3 webapp/server.py            # then open http://localhost:8000
    python3 webapp/server.py --port 9000 --no-browser

The aggregation results are cached under webapp/cache/ so repeated loads are
instant. Past months are immutable and cached forever; the current month is
always re-fetched so live data stays fresh.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import webbrowser
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

# ── Configuration ────────────────────────────────────────────────────────────

HERE = Path(__file__).resolve().parent          # .../Wetterstation/webapp
BASE_DIR = HERE.parent                            # .../Wetterstation  (local data root)
CACHE_DIR = HERE / "cache"
AGG_CACHE = CACHE_DIR / "agg"
AGG_CACHE.mkdir(parents=True, exist_ok=True)

REMOTE_ROOT = "https://ag.wetterstation.mykhg.de/Wetterdaten/Rohdaten/"
GISTEMP_URL = "https://data.giss.nasa.gov/gistemp/tabledata_v4/GLB.Ts+dSST.csv"

# Station location (Kurt-Huber-Gymnasium, Gräfelfing near Munich) for the solar
# reference. PVGIS (EU JRC) is the open counterpart of the Global Solar Atlas.
STATION_LAT, STATION_LON = 48.117, 11.430
PVGIS_URL = (
    "https://re.jrc.ec.europa.eu/api/v5_2/MRcalc"
    f"?lat={STATION_LAT}&lon={STATION_LON}&horirrad=1"
    "&startyear=2005&endyear=2020&outputformat=json"
)
DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

# Open-Meteo ERA5 reanalysis — long-term monthly reference for the other metrics
# (CORS-enabled, but we still bake it so the static site has no runtime deps).
CLIM_START, CLIM_END = 2015, 2024
OPENMETEO_URL = (
    "https://archive-api.open-meteo.com/v1/archive"
    f"?latitude={STATION_LAT}&longitude={STATION_LON}"
    f"&start_date={CLIM_START}-01-01&end_date={CLIM_END}-12-31"
    "&daily=temperature_2m_mean,precipitation_sum,wind_speed_10m_mean,"
    "relative_humidity_2m_mean,surface_pressure_mean&timezone=Europe%2FBerlin"
)

USER_AGENT = "WetterstationDashboard/1.0 (local analysis tool)"

# Measurement keys in the raw .dat key-value rows
#   Keller (ground):  TE temperature°C, DR pressure hPa, FE humidity %, RD rain mm/interval
#   Dach   (roof):    WG wind speed m/s, WR wind dir °, SO solar W/m²
FILE_RE = re.compile(r"(\d{4})-(\d{2})_Wetterstation_KHG-(Keller|Dach)\.dat", re.I)

# Sanity filters (matching the original analysis script)
def _ok_temp(v):     return -40 < v < 60
def _ok_hum(v):      return 0 <= v <= 100
def _ok_press(v):    return 900 < v < 1100
def _ok_nonneg(v):   return v >= 0

# Fallback global anomalies (NASA GISTEMP J-D, °C vs 1951-1980) in case the live
# fetch fails. Used only as a last resort.
GISTEMP_FALLBACK = {
    2015: 0.90, 2016: 1.02, 2017: 0.93, 2018: 0.86, 2019: 0.99,
    2020: 1.02, 2021: 0.86, 2022: 0.90, 2023: 1.18, 2024: 1.29, 2025: 1.10,
}

_TOKEN_RE = re.compile(r"([A-Z]{2})(-?\d+(?:\.\d+)?)")


# ── HTTP helpers ─────────────────────────────────────────────────────────────

def http_get(url: str, timeout: int = 60) -> bytes:
    req = Request(url, headers={"User-Agent": USER_AGENT})
    with urlopen(req, timeout=timeout) as resp:
        return resp.read()


# ── Discovery of available files ─────────────────────────────────────────────

def discover_years() -> list[int]:
    """Discover the available years from the live archive root listing,
    falling back to local 'Jahr YYYY' folders when offline."""
    years: set[int] = set()
    try:
        html = http_get(REMOTE_ROOT, timeout=30).decode("latin-1", "replace")
        for m in re.finditer(r"Jahr%20(\d{4})/", html):
            years.add(int(m.group(1)))
    except (URLError, HTTPError, OSError) as e:
        print(f"  ! Could not reach archive ({e}); using local folders.")
    if not years:
        for p in BASE_DIR.glob("Jahr *"):
            m = re.search(r"(\d{4})", p.name)
            if m:
                years.add(int(m.group(1)))
    return sorted(years)


def discover_files(year: int) -> list[str]:
    """Return the list of monthly .dat filenames for a year (both stations)."""
    files: set[str] = set()
    url = f"{REMOTE_ROOT}Jahr%20{year}/"
    try:
        html = http_get(url, timeout=30).decode("latin-1", "replace")
        for m in FILE_RE.finditer(html):
            files.add(m.group(0))
    except (URLError, HTTPError, OSError):
        pass
    # Merge in anything present locally too
    local_dir = BASE_DIR / f"Jahr {year}"
    if local_dir.is_dir():
        for p in local_dir.glob("*.dat"):
            if FILE_RE.fullmatch(p.name):
                files.add(p.name)
    return sorted(files)


def read_source(filename: str, year: int) -> bytes | None:
    """Read a .dat file: prefer the local cached copy, otherwise download it."""
    local = BASE_DIR / f"Jahr {year}" / filename
    if local.is_file():
        return local.read_bytes()
    url = f"{REMOTE_ROOT}Jahr%20{year}/{filename}"
    try:
        return http_get(url, timeout=120)
    except (URLError, HTTPError, OSError) as e:
        print(f"  ! download failed {filename}: {e}")
        return None


# ── Aggregation ──────────────────────────────────────────────────────────────

def aggregate_file(raw: bytes, station: str) -> dict:
    """Single streaming pass over one monthly file → compact aggregates.

    Returns dict with per-metric {sum, count} and (for Dach) 36 windrose bins.
    """
    text = raw.decode("utf-8", "replace")

    if station == "keller":
        t_s = t_n = h_s = h_n = p_s = p_n = 0.0
        rain = 0.0
        for line in text.splitlines():
            # row: HH:MM:SS,DD.MM.YY,TE..,DR..,FE..,RD..
            kv = dict(_TOKEN_RE.findall(line))
            if not kv:
                continue
            v = kv.get("TE")
            if v is not None:
                v = float(v)
                if _ok_temp(v):
                    t_s += v; t_n += 1
            v = kv.get("FE")
            if v is not None:
                v = float(v)
                if _ok_hum(v):
                    h_s += v; h_n += 1
            v = kv.get("DR")
            if v is not None:
                v = float(v)
                if _ok_press(v):
                    p_s += v; p_n += 1
            v = kv.get("RD")
            if v is not None:
                v = float(v)
                if _ok_nonneg(v):
                    rain += v
        return {
            "temperature": [t_s, t_n],
            "humidity":    [h_s, h_n],
            "pressure":    [p_s, p_n],
            "rain":        [rain, 0],
        }

    # station == "dach"
    w_s = w_n = sol_s = sol_n = 0.0
    rose = [[0.0, 0] for _ in range(36)]
    for line in text.splitlines():
        kv = dict(_TOKEN_RE.findall(line))
        if not kv:
            continue
        wg = kv.get("WG")
        if wg is not None:
            wg = float(wg)
            if _ok_nonneg(wg):
                w_s += wg; w_n += 1
                wr = kv.get("WR")
                if wr is not None:
                    wr = float(wr)
                    if wr >= 0:
                        b = int(wr // 10) % 36
                        rose[b][0] += wg
                        rose[b][1] += 1
        so = kv.get("SO")
        if so is not None:
            so = float(so)
            if _ok_nonneg(so):
                sol_s += so; sol_n += 1
    return {
        "wind":     [w_s, w_n],
        "solar":    [sol_s, sol_n],
        "windrose": rose,
    }


def _is_current_month(year: int, month: int) -> bool:
    now = datetime.now()
    return year == now.year and month == now.month


def file_aggregate(filename: str, year: int, month: int, station: str) -> dict | None:
    """Aggregate one file, with on-disk caching keyed by source size.

    Past months are immutable → cached forever. The current month is always
    recomputed so live data refreshes.
    """
    cache_path = AGG_CACHE / f"{filename}.json"
    raw = None
    if cache_path.exists() and not _is_current_month(year, month):
        try:
            return json.loads(cache_path.read_text())
        except (json.JSONDecodeError, OSError):
            pass

    raw = read_source(filename, year)
    if raw is None:
        # fall back to a stale cache if we have one
        if cache_path.exists():
            try:
                return json.loads(cache_path.read_text())
            except (json.JSONDecodeError, OSError):
                return None
        return None

    agg = aggregate_file(raw, station)
    try:
        cache_path.write_text(json.dumps(agg))
    except OSError:
        pass
    return agg


def aggregate_year(year: int) -> dict:
    """Aggregate every file of a year into the per-year JSON the frontend wants."""
    # metrics: monthly arrays [ [sum,count] | null ] x12
    metrics = {k: [None] * 12 for k in
               ("temperature", "humidity", "pressure", "rain", "wind", "solar")}
    windrose = [[0.0, 0] for _ in range(36)]

    for filename in discover_files(year):
        m = FILE_RE.fullmatch(filename)
        if not m:
            continue
        fyear, month, station = int(m.group(1)), int(m.group(2)), m.group(3).lower()
        if fyear != year or not (1 <= month <= 12):
            continue
        agg = file_aggregate(filename, year, month, station)
        if agg is None:
            continue
        idx = month - 1
        if station == "keller":
            for key in ("temperature", "humidity", "pressure", "rain"):
                metrics[key][idx] = agg[key]
        else:
            metrics["wind"][idx] = agg["wind"]
            metrics["solar"][idx] = agg["solar"]
            for b in range(36):
                windrose[b][0] += agg["windrose"][b][0]
                windrose[b][1] += agg["windrose"][b][1]

    return {"year": year, "metrics": metrics, "windrose": windrose}


# ── Global temperature (NASA GISTEMP) ────────────────────────────────────────

_global_cache: dict | None = None


def get_global_anomalies() -> dict:
    """Annual global mean surface temperature anomaly (°C, base 1951-1980)."""
    global _global_cache
    if _global_cache is not None:
        return _global_cache
    out: dict[int, float] = {}
    try:
        text = http_get(GISTEMP_URL, timeout=40).decode("utf-8", "replace")
        for line in text.splitlines():
            parts = line.split(",")
            if len(parts) < 14 or not parts[0].strip().isdigit():
                continue
            year = int(parts[0])
            jd = parts[13].strip().replace("*", "")   # J-D annual column
            if not jd:
                continue
            try:
                out[year] = float(jd)
            except ValueError:
                continue
        source = "NASA GISTEMP v4 (live)"
    except (URLError, HTTPError, OSError) as e:
        print(f"  ! GISTEMP fetch failed ({e}); using embedded fallback.")
        out = dict(GISTEMP_FALLBACK)
        source = "NASA GISTEMP v4 (embedded fallback)"
    _global_cache = {"anomalies": out, "source": source,
                     "baseline": "1951–1980", "column": "Jan–Dec annual mean"}
    return _global_cache


# ── Solar reference (PVGIS / Global Solar Atlas equivalent) ──────────────────

_solar_ref_cache: dict | None = None

# Long-term monthly mean GHI for the Munich area as W/m² (24h mean), used as a
# fallback if PVGIS is unreachable. Derived from PVGIS climatology.
SOLAR_REF_FALLBACK = [38, 60, 110, 165, 205, 225, 220, 190, 135, 80, 42, 30]


def get_solar_reference() -> dict:
    """Long-term monthly mean horizontal irradiance (W/m², 24h mean) for the
    station location, from PVGIS. Comparable to the station's mean SO values
    because both average over all hours (night included)."""
    global _solar_ref_cache
    if _solar_ref_cache is not None:
        return _solar_ref_cache
    months_w = [None] * 12
    try:
        data = json.loads(http_get(PVGIS_URL, timeout=40).decode("utf-8", "replace"))
        sums = [0.0] * 12
        counts = [0] * 12
        for row in data["outputs"]["monthly"]:
            m = int(row["month"]) - 1
            kwh = float(row["H(h)_m"])          # kWh/m² for that month
            # mean irradiance W/m² = energy / (hours in month)
            w = kwh * 1000.0 / (DAYS_IN_MONTH[m] * 24.0)
            sums[m] += w
            counts[m] += 1
        months_w = [round(sums[i] / counts[i], 1) if counts[i] else None
                    for i in range(12)]
        source = "PVGIS v5.2 (EU JRC), langjähriges Mittel 2005–2020"
    except (URLError, HTTPError, OSError, KeyError, ValueError) as e:
        print(f"  ! PVGIS fetch failed ({e}); using embedded fallback.")
        months_w = list(SOLAR_REF_FALLBACK)
        source = "PVGIS climatology (embedded fallback)"
    _solar_ref_cache = {
        "months": months_w,
        "source": source,
        "location": f"{STATION_LAT:.3f}°N, {STATION_LON:.3f}°E (Gräfelfing)",
        "note": "Horizontale Globalstrahlung als 24h-Mittel in W/m².",
    }
    return _solar_ref_cache


# ── Climate reference for the other metrics (Open-Meteo ERA5) ────────────────

_climate_cache: dict | None = None


def get_climate_reference() -> dict:
    """Long-term monthly climatology (2015–2024) for temperature, precipitation,
    humidity, pressure and wind at the station location, from Open-Meteo ERA5.

    Returns per-metric arrays of 12 monthly values, in units matching the station
    plots (°C, mm/month, %, hPa, m/s)."""
    global _climate_cache
    if _climate_cache is not None:
        return _climate_cache

    def _empty():
        return {m: {"sum": 0.0, "n": 0} for m in range(12)}

    try:
        data = json.loads(http_get(OPENMETEO_URL, timeout=60).decode("utf-8", "replace"))
        d = data["daily"]
        times = d["time"]
        temp = _empty(); hum = _empty(); pres = _empty(); wind = _empty()
        # precipitation: sum per (year, month) first, then average across years
        precip_ym: dict[tuple[int, int], float] = {}

        for i, t in enumerate(times):
            month = int(t[5:7]) - 1
            year = int(t[0:4])
            v = d["temperature_2m_mean"][i]
            if v is not None: temp[month]["sum"] += v; temp[month]["n"] += 1
            v = d["relative_humidity_2m_mean"][i]
            if v is not None: hum[month]["sum"] += v; hum[month]["n"] += 1
            v = d["surface_pressure_mean"][i]
            if v is not None: pres[month]["sum"] += v; pres[month]["n"] += 1
            v = d["wind_speed_10m_mean"][i]
            if v is not None: wind[month]["sum"] += v / 3.6; wind[month]["n"] += 1  # km/h→m/s
            v = d["precipitation_sum"][i]
            if v is not None:
                precip_ym[(year, month)] = precip_ym.get((year, month), 0.0) + v

        def _mean(acc):
            return [round(acc[m]["sum"] / acc[m]["n"], 2) if acc[m]["n"] else None
                    for m in range(12)]

        # average monthly precipitation total across the years present
        precip = []
        for m in range(12):
            totals = [precip_ym[(y, m)] for y in range(CLIM_START, CLIM_END + 1)
                      if (y, m) in precip_ym]
            precip.append(round(sum(totals) / len(totals), 1) if totals else None)

        out = {
            "temperature": _mean(temp),
            "humidity": _mean(hum),
            "pressure": _mean(pres),
            "wind": _mean(wind),
            "precipitation": precip,
        }
        source = f"Open-Meteo ERA5-Reanalyse, Klimatologie {CLIM_START}–{CLIM_END}"
    except (URLError, HTTPError, OSError, KeyError, ValueError) as e:
        print(f"  ! Open-Meteo fetch failed ({e}); reference unavailable.")
        out = {k: [None] * 12 for k in
               ("temperature", "humidity", "pressure", "wind", "precipitation")}
        source = "Open-Meteo (nicht verfügbar)"

    _climate_cache = {
        "metrics": out,
        "source": source,
        "period": f"{CLIM_START}–{CLIM_END}",
        "location": f"{STATION_LAT:.3f}°N, {STATION_LON:.3f}°E (Gräfelfing)",
    }
    return _climate_cache


# ── HTTP request handler ─────────────────────────────────────────────────────

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(HERE), **kwargs)

    def log_message(self, fmt, *args):  # quieter logging
        if self.path.startswith("/api/"):
            sys.stderr.write("  api %s\n" % (self.path,))

    def _send_json(self, obj, status=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?", 1)[0]

        if path == "/api/years":
            return self._send_json({"years": discover_years()})

        m = re.fullmatch(r"/api/year/(\d{4})", path)
        if m:
            try:
                return self._send_json(aggregate_year(int(m.group(1))))
            except Exception as e:  # noqa: BLE001 - report any aggregation error
                return self._send_json({"error": str(e)}, status=500)

        if path == "/api/global":
            return self._send_json(get_global_anomalies())

        if path == "/api/solar_reference":
            return self._send_json(get_solar_reference())

        if path == "/api/reference":
            return self._send_json(get_climate_reference())

        if path in ("/", ""):
            self.path = "/index.html"
        return super().do_GET()


def build_static():
    """Pre-compute every API response into webapp/data/*.json so the dashboard
    can be served as a fully static site (e.g. on GitHub Pages)."""
    out_dir = HERE / "data"
    out_dir.mkdir(exist_ok=True)

    def write(name: str, obj):
        (out_dir / name).write_text(json.dumps(obj))
        print(f"  → data/{name}")

    print("Building static data set …")
    years = discover_years()
    write("years.json", {"years": years})
    for y in years:
        print(f"  aggregating {y} …")
        write(f"year_{y}.json", aggregate_year(y))
    write("global.json", get_global_anomalies())
    write("solar_reference.json", get_solar_reference())
    write("reference.json", get_climate_reference())
    write("meta.json", {
        "built": datetime.now().isoformat(timespec="seconds"),
        "years": years,
        "source": REMOTE_ROOT,
    })
    print(f"\nDone. Static data in {out_dir}")


def main():
    ap = argparse.ArgumentParser(description="Wetterstation web dashboard server")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--build", action="store_true",
                    help="Pre-compute static JSON into webapp/data/ and exit")
    args = ap.parse_args()

    if args.build:
        build_static()
        return

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    url = f"http://{args.host}:{args.port}/"
    print("Wetterstation dashboard running:")
    print(f"  → {url}")
    print(f"  Local data root : {BASE_DIR}")
    print(f"  Cache           : {CACHE_DIR}")
    print("  (Ctrl+C to stop)\n")
    if not args.no_browser:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
