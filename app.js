/* Wetterstation KHG – dashboard frontend
 * Loads aggregated data from the local server (which proxies the live archive),
 * then renders the analysis plots with Chart.js. */

const MONTHS = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun",
                "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];

const store = {
  years: [],
  data: {},        // year -> { metrics, windrose }
  global: null,
  solarRef: null,
  reference: null,
};

const charts = {};

// ── small helpers ────────────────────────────────────────────────────────────

const $ = (sel) => document.querySelector(sel);

function setProgress(pct, text) {
  $("#bar-fill").style.width = pct + "%";
  if (text) $("#loader-text").textContent = text;
}

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
}

// Load a resource from the live server (/api/…) when available, otherwise from
// the pre-baked static JSON (data/…). Lets the same page run behind server.py
// OR as a static site on GitHub Pages.
let API_AVAILABLE = null;
async function loadData(name) {            // name e.g. "years", "year/2015"
  if (API_AVAILABLE !== false) {
    try {
      const r = await fetch("/api/" + name);
      if (r.ok) { API_AVAILABLE = true; return r.json(); }
      if (API_AVAILABLE === true) throw new Error("/api/" + name + " → " + r.status);
    } catch (e) {
      if (API_AVAILABLE === true) throw e;
    }
    API_AVAILABLE = false;
  }
  const r = await fetch("data/" + name.replace("/", "_") + ".json");
  if (!r.ok) throw new Error("data/" + name + " → HTTP " + r.status);
  return r.json();
}

// Year palette: matplotlib "viridis" (calm, ordered) instead of a busy rainbow.
// We sample only its bright half (teal → green → yellow), since the dark navy
// low end of viridis/inferno is hard to read on the dark page background.
const VIRIDIS = [
  [68, 1, 84], [72, 40, 120], [62, 73, 137], [49, 104, 142], [38, 130, 142],
  [31, 158, 137], [53, 183, 121], [109, 205, 89], [180, 222, 44], [253, 231, 37],
];
function viridisColor(t) {
  t = Math.max(0, Math.min(1, t));
  const seg = t * (VIRIDIS.length - 1);
  const i = Math.min(VIRIDIS.length - 2, Math.floor(seg));
  const f = seg - i;
  const c = VIRIDIS[i].map((a, k) => Math.round(a + (VIRIDIS[i + 1][k] - a) * f));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}
function yearColor(i, n) {
  // map years to the bright 0.42–1.0 stretch of viridis
  return viridisColor(0.42 + (n > 1 ? i / (n - 1) : 0) * 0.58);
}

// monthly value array for a metric of one year
function monthlyMean(year, metric) {
  const arr = store.data[year].metrics[metric];
  return arr.map((slot) => (slot && slot[1] > 0 ? slot[0] / slot[1] : null));
}
function monthlySum(year, metric) {
  const arr = store.data[year].metrics[metric];
  return arr.map((slot) => (slot ? slot[0] : null));
}
function yearlyMean(year, metric) {
  const arr = store.data[year].metrics[metric];
  let s = 0, c = 0;
  for (const slot of arr) if (slot) { s += slot[0]; c += slot[1]; }
  return c > 0 ? s / c : null;
}
function yearlySum(year, metric) {
  const arr = store.data[year].metrics[metric];
  let s = 0, has = false;
  for (const slot of arr) if (slot) { s += slot[0]; has = true; }
  return has ? s : null;
}
// how many of the 12 months carry data for a metric
function monthsPresent(year, metric) {
  return store.data[year].metrics[metric].filter((s) => s && s[1] > 0).length;
}

// least-squares slope & intercept of (x, y) ignoring nulls
function linreg(xs, ys) {
  let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < xs.length; i++) {
    const y = ys[i];
    if (y == null || isNaN(y)) continue;
    const x = xs[i];
    n++; sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  if (n < 2) return null;
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const intercept = (sy - slope * sx) / n;
  return { slope, intercept };
}

// ── chart factory ────────────────────────────────────────────────────────────

const GRID = "rgba(255,255,255,.07)";
const TICK = "#93a1b1";
Chart.defaults.color = TICK;
Chart.defaults.font.family = "-apple-system, Segoe UI, Roboto, sans-serif";

function barChart(id, labels, values, label, color, unit) {
  charts[id] = new Chart($("#" + id), {
    type: "bar",
    data: { labels, datasets: [{ label, data: values, backgroundColor: color, borderRadius: 4 }] },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (c) => `${c.parsed.y?.toFixed(1)} ${unit}` } },
      },
      scales: {
        x: { grid: { color: GRID } },
        y: { grid: { color: GRID }, title: { display: true, text: unit } },
      },
    },
  });
}

function monthLineChart(id, metric, kind, unit) {
  const datasets = store.years.map((y, i) => ({
    label: String(y),
    data: kind === "sum" ? monthlySum(y, metric) : monthlyMean(y, metric),
    borderColor: yearColor(i, store.years.length),
    backgroundColor: yearColor(i, store.years.length),
    tension: 0.3, pointRadius: 2, borderWidth: 1.8, spanGaps: true,
  }));
  charts[id] = new Chart($("#" + id), {
    type: "line",
    data: { labels: MONTHS, datasets },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: "nearest", intersect: false },
      plugins: {
        legend: { labels: { boxWidth: 10, font: { size: 10 } } },
        tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${c.parsed.y?.toFixed(1)} ${unit}` } },
      },
      scales: {
        x: { grid: { color: GRID } },
        y: { grid: { color: GRID }, title: { display: true, text: unit } },
      },
    },
  });
}

function yearlyBarAndLine(prefix, metric, kind, unit, color) {
  const labels = store.years.map(String);
  const yvals = store.years.map((y) =>
    kind === "sum" ? yearlySum(y, metric) : yearlyMean(y, metric));
  barChart(prefix + "-year", labels, yvals, metric, color, unit);
  monthLineChart(prefix + "-month", metric, kind, unit);
}

// ── temperature heatmap (HTML table) ────────────────────────────────────────

function tempColor(v, lo, hi) {
  // RdYlBu reversed: blue(cold) → yellow → red(hot)
  const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
  // interpolate through blue → cyan → yellow → red
  const stops = [
    [49, 130, 189],   // cold blue
    [120, 198, 121],  // green
    [255, 221, 100],  // yellow
    [227, 74, 51],    // red
  ];
  const seg = t * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(seg));
  const f = seg - i;
  const c = stops[i].map((a, k) => Math.round(a + (stops[i + 1][k] - a) * f));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function renderHeatmap() {
  // gather all monthly temps to find scale
  let lo = Infinity, hi = -Infinity;
  const rows = store.years.map((y) => {
    const vals = monthlyMean(y, "temperature");
    vals.forEach((v) => { if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); } });
    return { y, vals };
  });
  let html = "<table><thead><tr><th></th>" +
    MONTHS.map((m) => `<th>${m}</th>`).join("") + "</tr></thead><tbody>";
  for (const { y, vals } of rows) {
    html += `<tr><th>${y}</th>`;
    for (const v of vals) {
      if (v == null) html += `<td class="empty">·</td>`;
      else html += `<td style="background:${tempColor(v, lo, hi)}">${v.toFixed(1)}</td>`;
    }
    html += "</tr>";
  }
  html += "</tbody></table>";
  $("#temp-heatmap").innerHTML = html;
}

// ── windrose ────────────────────────────────────────────────────────────────

function renderWindrose() {
  const bins = new Array(36).fill(0).map(() => [0, 0]);
  for (const y of store.years) {
    const wr = store.data[y].windrose;
    for (let b = 0; b < 36; b++) { bins[b][0] += wr[b][0]; bins[b][1] += wr[b][1]; }
  }
  const means = bins.map((b) => (b[1] > 0 ? b[0] / b[1] : 0));
  const maxV = Math.max(...means, 1e-6);
  const labels = bins.map((_, i) => {
    if (i === 0) return "N"; if (i === 9) return "O";
    if (i === 18) return "S"; if (i === 27) return "W"; return "";
  });
  const colors = means.map((v) => {
    const t = v / maxV;
    const c = [Math.round(60 + t * 195), Math.round(120 - t * 40), Math.round(220 - t * 180)];
    return `rgba(${c[0]},${c[1]},${c[2]},0.85)`;
  });
  charts["wind-rose"] = new Chart($("#wind-rose"), {
    type: "polarArea",
    data: { labels, datasets: [{ data: means, backgroundColor: colors, borderWidth: 0.5, borderColor: "#0f1419" }] },
    options: {
      responsive: true, maintainAspectRatio: false,
      startAngle: -90,  // index 0 (North) at top, clockwise
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (c) => {
          const deg = c.dataIndex * 10;
          return `${deg}–${deg + 10}°: ${c.raw.toFixed(2)} m/s`;
        } } },
      },
      scales: { r: { grid: { color: GRID }, angleLines: { color: GRID },
        ticks: { backdropColor: "transparent", callback: (v) => v + " m/s" } } },
    },
  });
}

// ── global temperature comparison ────────────────────────────────────────────

function renderGlobal() {
  const years = store.years.slice();

  // For a fair trend comparison only use years with COMPLETE station coverage
  // (all 12 months). Partial years like 2015 (starts in March) or the current
  // year would otherwise bias the annual mean toward the months present.
  const gmap = store.global.anomalies;
  const complete = years.filter((y) => monthsPresent(y, "temperature") === 12);
  const common = complete.filter((y) => gmap[y] != null);
  const partial = years.filter(
    (y) => yearlyMean(y, "temperature") != null && monthsPresent(y, "temperature") < 12);

  // Climatological monthly means over the complete years → the station baseline.
  const clim = [];
  for (let m = 0; m < 12; m++) {
    let s = 0, c = 0;
    for (const y of complete) {
      const v = monthlyMean(y, "temperature")[m];
      if (v != null) { s += v; c++; }
    }
    clim[m] = c ? s / c : null;
  }
  // A year's anomaly = mean over its *available* months of (month − climatology).
  // This is unbiased even for partial years (no winter/summer skew).
  const stAnomOf = (y) => {
    if (years.indexOf(y) < 0) return null;
    const mm = monthlyMean(y, "temperature");
    let s = 0, c = 0;
    for (let m = 0; m < 12; m++) {
      if (mm[m] != null && clim[m] != null) { s += mm[m] - clim[m]; c++; }
    }
    return c ? s / c : null;
  };

  // Global series centred on its mean over the common years, so both ≈0 there.
  const gVals = common.map((y) => gmap[y]);
  const gBase = gVals.reduce((a, b) => a + b, 0) / gVals.length;

  // x-axis: long context for the global series (from 2000) through the latest
  // year present in either series.
  const START = 2000;
  const globalYears = Object.keys(gmap).map(Number)
    .filter((y) => y >= START && y <= new Date().getFullYear());
  const endGlobal = Math.max(...globalYears);
  const END = Math.max(endGlobal, years[years.length - 1]);
  const labelYears = [];
  for (let y = START; y <= END; y++) labelYears.push(y);

  const completeSet = new Set(complete);
  const partialSet = new Set(partial);

  const stationData = labelYears.map((y) =>
    (completeSet.has(y) || partialSet.has(y)) ? stAnomOf(y) : null);
  const globalData = labelYears.map((y) => (gmap[y] != null ? gmap[y] - gBase : null));

  // Trends
  const minC = Math.min(...complete), maxC = Math.max(...complete);
  const stReg = linreg(complete, complete.map((y) => stAnomOf(y)));
  const gYearsLong = labelYears.filter((y) => gmap[y] != null);
  const gRegLong = linreg(gYearsLong, gYearsLong.map((y) => gmap[y] - gBase));
  const gRegOverlap = linreg(common, common.map((y) => gmap[y] - gBase));

  const stTrend = labelYears.map((y) =>
    stReg && y >= minC && y <= maxC ? stReg.slope * y + stReg.intercept : null);
  const gTrend = labelYears.map((y) =>
    gRegLong && gmap[y] != null ? gRegLong.slope * y + gRegLong.intercept : null);

  const GREY = "rgba(150,160,173,.85)";
  const isPartialIdx = (i) => partialSet.has(labelYears[i]);

  charts["global-anom"] = new Chart($("#global-anom"), {
    type: "line",
    data: {
      labels: labelYears.map(String),
      datasets: [
        {
          label: "Gräfelfing (Station)", data: stationData, borderColor: "#e07b54",
          tension: 0.25, borderWidth: 2.4, spanGaps: true,
          pointRadius: (c) => (stationData[c.dataIndex] == null ? 0 : 4),
          pointStyle: (c) => (isPartialIdx(c.dataIndex) ? "rectRot" : "circle"),
          pointBackgroundColor: (c) => (isPartialIdx(c.dataIndex) ? GREY : "#e07b54"),
          pointBorderColor: (c) => (isPartialIdx(c.dataIndex) ? GREY : "#e07b54"),
          segment: {
            // grey + dashed for any segment touching an incomplete year
            borderColor: (c) =>
              (isPartialIdx(c.p0DataIndex) || isPartialIdx(c.p1DataIndex)) ? GREY : "#e07b54",
            borderDash: (c) =>
              (isPartialIdx(c.p0DataIndex) || isPartialIdx(c.p1DataIndex)) ? [5, 4] : undefined,
          },
        },
        {
          label: "Global (NASA GISTEMP)", data: globalData, borderColor: "#4fa3e3",
          backgroundColor: "#4fa3e3", tension: 0.25, pointRadius: 2, borderWidth: 2.2, spanGaps: true,
        },
        { label: "Trend Station (vollst. Jahre)", data: stTrend, borderColor: "#e07b54",
          borderDash: [6, 5], pointRadius: 0, borderWidth: 1.3, spanGaps: true },
        { label: "Trend global (ab 2000)", data: gTrend, borderColor: "#4fa3e3",
          borderDash: [6, 5], pointRadius: 0, borderWidth: 1.3, spanGaps: true },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { labels: { boxWidth: 12, filter: (it) => it.text !== undefined } },
        tooltip: { callbacks: {
          title: (items) => items[0].label,
          label: (c) => c.parsed.y == null ? null
            : `${c.dataset.label}: ${c.parsed.y >= 0 ? "+" : ""}${c.parsed.y.toFixed(2)} °C`,
        } },
      },
      scales: {
        x: { grid: { color: GRID }, ticks: { maxRotation: 0, autoSkipPadding: 12 } },
        y: { grid: { color: GRID }, title: { display: true, text: "Anomalie (°C vs. Bezugsmittel)" } },
      },
    },
  });

  const perDec = (r) => (r ? (r.slope >= 0 ? "+" : "") + (r.slope * 10).toFixed(2) : "–");
  $("#trend-stats").innerHTML = `
    <div class="card"><div class="lbl">Trend Gräfelfing (${minC}–${maxC}, vollst. Jahre)</div>
      <div class="big" style="color:#e07b54">${perDec(stReg)} °C / Dekade</div></div>
    <div class="card"><div class="lbl">Trend global (${START}–${endGlobal})</div>
      <div class="big" style="color:#4fa3e3">${perDec(gRegLong)} °C / Dekade</div></div>
    <div class="card"><div class="lbl">Trend global (gleicher Zeitraum, ${minC}–${maxC})</div>
      <div class="big" style="color:#4fa3e3">${perDec(gRegOverlap)} °C / Dekade</div></div>`;

  const partialNote = partial.length
    ? ` Graue Rauten = unvollständige Jahre (${partial.join(", ")}) – angezeigt, aber nicht im Station-Trend.`
    : "";
  $("#global-note").textContent =
    `Stationsanomalie = Abweichung der vorhandenen Monate von ihrem langjährigen Monatsmittel ` +
    `(${minC}–${maxC}); so sind auch unvollständige Jahre unverzerrt vergleichbar. Die globale Reihe ` +
    `ist auf denselben Zeitraum zentriert und reicht zum Vergleich bis ${START} zurück.` +
    partialNote +
    ` Globaldaten: ${store.global.source}, Basisperiode ${store.global.baseline}, ${store.global.column}.`;
}

// ── reference overlays (PVGIS solar + Open-Meteo ERA5 climatology) ───────────

// Add a long-term reference curve to a monthly line chart.
function addMonthlyReference(chartId, data, label) {
  const ch = charts[chartId];
  if (!ch || !data || data.every((v) => v == null)) return;
  ch.data.datasets.push({
    label, data,
    borderColor: "#ffffff", backgroundColor: "#ffffff",
    borderWidth: 3, borderDash: [2, 3], pointRadius: 0, tension: 0.35,
  });
  ch.update();
}

// Insert/update an explanatory note at the top of a panel.
function panelNote(tab, text) {
  const panel = document.querySelector(`.panel[data-tab="${tab}"]`);
  if (!panel) return;
  let p = panel.querySelector(".refnote");
  if (!p) {
    p = document.createElement("p");
    p.className = "note refnote";
    panel.querySelector("h2").after(p);
  }
  p.textContent = text;
}

function renderSolarReference() {
  const ref = store.solarRef;
  if (!ref) return;
  addMonthlyReference("solar-month", ref.months, "Referenz (PVGIS, langj. Mittel)");
  $("#solar-note").textContent =
    `Weiße gestrichelte Linie: langjähriges Mittel der horizontalen Globalstrahlung ` +
    `(${ref.source}, Standort ${ref.location}). Die Stationswerte (SO) sind 24h-Mittel ` +
    `in W/m² und daher direkt vergleichbar.`;
}

function renderClimateReferences() {
  const ref = store.reference;
  if (!ref) return;
  const map = {
    temperature: "temp-month", precipitation: "rain-month",
    humidity: "hum-month", pressure: "press-month", wind: "wind-month",
  };
  const label = `Referenz ERA5 (${ref.period})`;
  for (const [metric, chartId] of Object.entries(map)) {
    addMonthlyReference(chartId, ref.metrics[metric], label);
  }
  const base = `Weiße gestrichelte Linie: ERA5-Reanalyse-Klimatologie ${ref.period} ` +
    `für ${ref.location} (${ref.source}).`;
  panelNote("temperature", base);
  panelNote("rain", base + " Verglichen wird die mittlere Monatssumme.");
  panelNote("humidity", base);
  panelNote("pressure", base +
    " Hinweis: Der Stationsdruck ist auf Stationshöhe gemessen – ein kleiner Niveau-Versatz zur Reanalyse ist normal.");
  panelNote("wind", base +
    " Hinweis: ERA5 ist 10-m-Wind; die Dachstation liegt expositionsbedingt meist höher.");
}

// ── tabs ─────────────────────────────────────────────────────────────────────

function setupTabs() {
  const panels = [...document.querySelectorAll(".panel")];
  const nav = $("#tabs");
  const titles = {
    temperature: "🌡️ Temperatur", global: "🌍 Globaler Vergleich", rain: "🌧️ Niederschlag",
    humidity: "💧 Feuchte", pressure: "📊 Luftdruck", wind: "🌬️ Wind", solar: "☀️ Sonne",
  };
  panels.forEach((p, idx) => {
    const tab = p.dataset.tab;
    const btn = document.createElement("button");
    btn.textContent = titles[tab] || tab;
    btn.onclick = () => {
      panels.forEach((pp) => pp.classList.toggle("dim", pp !== p));
      [...nav.children].forEach((b) => b.classList.toggle("active", b === btn));
    };
    nav.appendChild(btn);
    if (idx === 0) { btn.classList.add("active"); }
    p.classList.toggle("dim", idx !== 0);
  });
  nav.classList.remove("hidden");
}

// ── boot ─────────────────────────────────────────────────────────────────────

async function boot() {
  try {
    setProgress(3, "Lade Jahresliste von der Datenquelle …");
    const { years } = await loadData("years");
    store.years = years;
    if (!years.length) throw new Error("Keine Jahre gefunden.");
    $("#range-label").textContent = `${years[0]}–${years[years.length - 1]}`;

    for (let i = 0; i < years.length; i++) {
      const y = years[i];
      setProgress(5 + (i / years.length) * 80, `Lade & aggregiere ${y} … (${i + 1}/${years.length})`);
      store.data[y] = await loadData(`year/${y}`);
    }

    setProgress(85, "Lade globale Temperaturdaten (NASA GISTEMP) …");
    store.global = await loadData("global");

    setProgress(89, "Lade Solar-Referenz (PVGIS) …");
    try { store.solarRef = await loadData("solar_reference"); }
    catch (e) { console.warn("Solar reference unavailable:", e); }

    setProgress(92, "Lade Klima-Referenz (ERA5 / Open-Meteo) …");
    try { store.reference = await loadData("reference"); }
    catch (e) { console.warn("Climate reference unavailable:", e); }

    setProgress(95, "Erzeuge Grafiken …");
    yearlyBarAndLine("temp", "temperature", "mean", "°C", "#e07b54");
    renderHeatmap();
    renderGlobal();
    yearlyBarAndLine("rain", "rain", "sum", "mm", "#5b9bd5");
    yearlyBarAndLine("hum", "humidity", "mean", "%", "#7dc87d");
    yearlyBarAndLine("press", "pressure", "mean", "hPa", "#c39bd3");
    yearlyBarAndLine("wind", "wind", "mean", "m/s", "#f0a500");
    renderWindrose();
    yearlyBarAndLine("solar", "solar", "mean", "W/m²", "#f9c74f");
    renderSolarReference();
    renderClimateReferences();

    setupTabs();
    $("#loader").classList.add("hidden");
    $("#dashboard").classList.remove("hidden");
    const mode = API_AVAILABLE
      ? "live aus dem KHG-Rohdatenarchiv"
      : "vorberechnet (statischer Modus)";
    $("#foot-status").textContent =
      `Daten ${mode} · ${years.length} Jahre · ${store.global.source}`;
  } catch (err) {
    setProgress(100, "Fehler: " + err.message);
    $("#bar-fill").style.background = "#e05454";
    console.error(err);
  }
}

boot();
