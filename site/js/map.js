/* Orangutan Conservation Dashboard — map tab
 *
 * All three species' range boundaries load and show together by default
 * (data/ranges/*.geojson — simplified for web display by
 * scripts/simplify_ranges.py, pongo_pygmaeus's was 40MB of full shapefile
 * precision otherwise, unrenderable). Deforestation + fire alerts are
 * per-species and heavier, so a switcher control picks one species' alerts
 * to load at a time rather than fetching all three simultaneously.
 *
 * Data is fetched over HTTP relative to the repo root, so the site must be
 * served (e.g. `python -m http.server` from the repo root), not opened as a
 * file:// URL. Paths are relative to site/tabs/map.html.
 */

const SPECIES_LIST = [
  { id: "pongo_tapanuliensis", label: "Pongo tapanuliensis (Tapanuli orangutan)", color: "#e8792b", center: [1.62, 99.1], zoom: 9 },
  { id: "pongo_abelii", label: "Pongo abelii (Sumatran orangutan)", color: "#2f9e8f", center: [3.4, 97.4], zoom: 7 },
  { id: "pongo_pygmaeus", label: "Pongo pygmaeus (Bornean orangutan)", color: "#a06cd5", center: [0.8, 113.5], zoom: 6 },
];

// month is "current" (the live rolling-window files) or "YYYY-MM" (a
// permanent snapshot in data/archive/, see scripts/archive_alerts.py and
// CLAUDE.md's "Historic alert archive" section).
function speciesUrls(id, month) {
  if (!month || month === "current") {
    return {
      rangeUrl: `../../data/ranges/${id}.geojson`,
      alertsUrl: `../../data/deforestation/${id}_integrated_alerts.geojson`,
      alertsSummaryUrl: `../../data/deforestation/${id}_integrated_alerts_summary.csv`,
      fireAlertsUrl: `../../data/fire/${id}_fire_alerts.geojson`,
    };
  }
  return {
    rangeUrl: `../../data/ranges/${id}.geojson`,
    alertsUrl: `../../data/archive/deforestation/${id}_${month}.geojson`,
    fireAlertsUrl: `../../data/archive/fire/${id}_${month}.geojson`,
  };
}

let currentSpecies = SPECIES_LIST[0];
let currentMonth = "current";
let archiveManifest = null; // data/archive/manifest.json, loaded once at init
let latestLoad = 0; // lets a slow load notice that a newer species/month was picked

const CONFIDENCE_COLORS = { nominal: "#f2d13c", high: "#f2913c", highest: "#e2402c" };

function escapeHTML(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

const loadingEl = document.getElementById("loading");
function setLoading(msg, isError = false) {
  if (!msg) { loadingEl.style.display = "none"; return; }
  loadingEl.style.display = "block";
  loadingEl.textContent = msg;
  loadingEl.classList.toggle("error", isError);
}

// ── Base map ──────────────────────────────────────────────────────────────
const osm = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: "&copy; OpenStreetMap contributors",
});
const esri = L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  { maxZoom: 19, attribution: "Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics" }
);

const map = L.map("map", {
  center: [1.5, 106], // rough overview center across Sumatra + Borneo, refined by zoomToSpecies once ranges load
  zoom: 5,
  preferCanvas: true, // canvas rendering keeps ~27k alert points smooth
  layers: [esri],
});

// ── Forest loss overlay (Global Forest Watch raster tile cache) ────────────
// Pre-rendered PNG tiles from GFW's public tile cache — no auth, no backend
// processing needed. Colors are theirs; we don't have a verified legend for
// the exact palette, so link out rather than invent swatches. v1.13's "year"
// band covers 2001-2025 (confirmed via the GFW Data API asset metadata).
const forestLossLayer = L.tileLayer(
  "https://tiles.globalforestwatch.org/umd_tree_cover_loss/v1.13/dynamic/{z}/{x}/{y}.png",
  {
    maxZoom: 19,
    opacity: 0.85,
    attribution:
      'Hansen/UMD/Google/USGS/NASA tree cover loss (2001–2025) — ' +
      '<a href="https://data.globalforestwatch.org/documents/gfw::tree-cover-loss/about" target="_blank" rel="noopener">dataset details</a>',
  }
);

// ── Protected areas (WDPA, live embed) ──────────────────────────────────────
// WDPA's terms (protectedplanet.net/en/legal) forbid redistributing the data
// "by any means, including web downloads/services" without UNEP-WCMC's
// written permission — so unlike the other overlays here, this one is NOT
// fetched/stored/committed to data/. Instead it points straight at
// UNEP-WCMC's own cached ArcGIS tile service (confirmed live, no token
// needed, singleFusedMapCache) — same "reference, don't redistribute"
// pattern as the Hansen forest-loss layer above, just for an Esri cache
// instead of an XYZ one. Layer id 1 (WDPA_poly_latest) is the polygon layer;
// id 0 is points-only sites too small to render as a polygon at low zoom.
// The service's own maxLOD is 14 — request no deeper so Leaflet upscales
// the z14 tile instead of asking for tiles that don't exist.
const protectedAreasLayer = L.tileLayer(
  "https://data-gis.unep-wcmc.org/server/rest/services/ProtectedSites/" +
    "The_World_Database_of_Protected_Areas/MapServer/tile/{z}/{y}/{x}",
  {
    maxZoom: 19,
    maxNativeZoom: 14,
    opacity: 0.8,
    attribution:
      "UNEP-WCMC &amp; IUCN, World Database on Protected Areas (WDPA) — " +
      '<a href="https://www.protectedplanet.net" target="_blank" rel="noopener">Protected Planet</a>',
  }
);

// ── Overlay layer groups ──────────────────────────────────────────────────
function speciesColorForName(sciName) {
  const match = SPECIES_LIST.find((s) => s.label.startsWith(sciName || ""));
  return (match && match.color) || "#e8792b";
}

// IUCN ORIGIN codes: 1 = native, 2 = reintroduced, 3 = introduced. Both
// pongo_abelii and pongo_pygmaeus's range files include non-native patches
// (e.g. abelii has both a reintroduced and a separately-mapped introduced
// population) — distinguish them from native range rather than blending in.
// A faint dashArray-only distinction didn't read at map zoom (especially
// with preferCanvas — fine dash patterns render unreliably there). Use a
// bold, species-color-independent warning color instead so it's unmistakable.
const ORIGIN_STYLE = {
  2: { color: "#ffcc00", dashArray: "10 6" }, // reintroduced: amber, dashed
  3: { color: "#ff4444", dashArray: "2 6" },  // introduced: red, dotted
};

const rangeLayer = L.geoJSON(null, {
  style: (f) => {
    const props = f.properties || {};
    const possible = props.PRESENCE === 3;
    const origin = props.ORIGIN;
    const originStyle = ORIGIN_STYLE[origin];
    const color = originStyle ? originStyle.color : speciesColorForName(props.SCI_NAME);
    return {
      color,
      weight: originStyle ? 3.5 : 2,
      dashArray: originStyle ? originStyle.dashArray : (possible ? "6 5" : null),
      fill: true,
      fillColor: color,
      fillOpacity: originStyle ? 0.25 : 0.08,
    };
  },
  onEachFeature: (f, layer) => {
    const p = f.properties || {};
    const originNote = p.ORIGIN === 2 ? " ⚠ reintroduced population"
      : p.ORIGIN === 3 ? " ⚠ introduced population" : "";
    layer.bindPopup(`<b>${escapeHTML(p.SCI_NAME || "Orangutan range")}</b>${originNote}<br>${escapeHTML(p.LEGEND)}`);
  },
});

const alertGroups = {
  nominal: L.layerGroup(),
  high: L.layerGroup(),
  highest: L.layerGroup(),
};

const fireAlertsLayer = L.layerGroup();

// ── Threats layers (scripts/fetch_threats.py) ───────────────────────────────
// Real, source-attributed spatial data (GFW concession datasets + OSM), not
// scraped/LLM-derived — no review-queue gate needed, unlike the News tab's
// incident pipeline. Lazy-loaded on first toggle (see THREAT_LAYERS below):
// oil palm + mining concessions are ~2.5-3MB each and most page loads won't
// open them, so fetching eagerly on every visit isn't worth the cost.
const oilPalmLayer = L.geoJSON(null, {
  style: { color: "#c98a2b", weight: 1, fillColor: "#c98a2b", fillOpacity: 0.35 },
  onEachFeature: (f, layer) => {
    const p = f.properties || {};
    layer.bindPopup(
      `<b>Oil palm concession</b><br>${escapeHTML(p.conc_name || p.company || "Unnamed")}<br>` +
      `${p.company ? `company: ${escapeHTML(p.company)}<br>` : ""}` +
      `${p.gfw_area__ha ? `area: ${Math.round(p.gfw_area__ha).toLocaleString()} ha<br>` : ""}` +
      `source: ${escapeHTML(p.source || "?")} (${escapeHTML(p.source_yr || "?")})`
    );
  },
});
const miningLayer = L.geoJSON(null, {
  style: { color: "#8b3a3a", weight: 1, fillColor: "#8b3a3a", fillOpacity: 0.35 },
  onEachFeature: (f, layer) => {
    const p = f.properties || {};
    layer.bindPopup(
      `<b>Mining concession</b><br>${escapeHTML(p.conc_name || "Unnamed")}<br>` +
      `${p.mineral ? `mineral: ${escapeHTML(p.mineral)}<br>` : ""}` +
      `${p.gfw_area__ha ? `area: ${Math.round(p.gfw_area__ha).toLocaleString()} ha<br>` : ""}` +
      `source: ${escapeHTML(p.source || "?")} (${escapeHTML(p.source_yr || "?")})`
    );
  },
});
const hydroLayer = L.geoJSON(null, {
  pointToLayer: (f, latlng) => L.circleMarker(latlng, {
    radius: 6, weight: 2, color: "#3ba3d1", fillColor: "#3ba3d1", fillOpacity: 0.5,
  }),
  onEachFeature: (f, layer) => {
    const p = f.properties || {};
    layer.bindPopup(
      `<b>Hydroelectric plant</b><br>${escapeHTML(p.name || "Unnamed")}<br>` +
      `${p.operator ? `operator: ${escapeHTML(p.operator)}<br>` : ""}` +
      `${p.output_mw ? `output: ${escapeHTML(p.output_mw)} MW<br>` : ""}` +
      `<span class='muted'>source: ${escapeHTML(p.data_source || "OpenStreetMap")}</span>`
    );
  },
});

const THREAT_LAYERS = [
  { layer: oilPalmLayer, url: "../../data/threats/oil_palm.geojson", loaded: false },
  { layer: miningLayer, url: "../../data/threats/mining_concessions.geojson", loaded: false },
  { layer: hydroLayer, url: "../../data/threats/hydro_plants.geojson", loaded: false },
];

function addAlertPoint(feature) {
  const conf = (feature.properties && feature.properties.confidence) || "nominal";
  const group = alertGroups[conf] || alertGroups.nominal;
  const [lon, lat] = feature.geometry.coordinates;
  L.circleMarker([lat, lon], {
    radius: 3,
    stroke: false,
    fillColor: CONFIDENCE_COLORS[conf] || "#f2d13c",
    fillOpacity: 0.75,
  })
    .bindPopup(
      `<b>Alert</b><br>date: ${escapeHTML(feature.properties.date)}<br>` +
      `confidence: ${escapeHTML(conf)}<br>intensity: ${escapeHTML(feature.properties.intensity ?? "—")}`
    )
    .addTo(group);
}

function addFirePoint(feature) {
  const [lon, lat] = feature.geometry.coordinates;
  L.circleMarker([lat, lon], {
    radius: 3,
    stroke: false,
    fillColor: "#ff0000",
    fillOpacity: 0.75,
  })
    .bindPopup(
      `<b>Fire Alert</b><br>date: ${escapeHTML(feature.properties.date_acq)}<br>` +
      `confidence: ${escapeHTML(feature.properties.confidence)}<br>brightness: ${escapeHTML(feature.properties.brightness ?? "—")}`
    )
    .addTo(fireAlertsLayer);
}

// FIRMS' date_acq is "YYYY-MM-DDTHHMM" (no colon in the time part) — the
// YYYY-MM-DD prefix alone is enough for both display and min/max sorting.
function fireDateOnly(dateAcq) {
  return dateAcq ? dateAcq.slice(0, 10) : null;
}

// ── Info + legend controls ────────────────────────────────────────────────
const infoControl = L.control({ position: "topright" });
infoControl.onAdd = function () {
  this._div = L.DomUtil.create("div", "info-box map-details");
  this._div.innerHTML = "<h3>Deforestation alerts</h3><span class='muted'>loading…</span>";
  L.DomEvent.disableClickPropagation(this._div);
  L.DomEvent.disableScrollPropagation(this._div);
  return this._div;
};
infoControl.addTo(map);

const speciesControl = L.control({ position: "topright" });
speciesControl.onAdd = function () {
  const div = L.DomUtil.create("div", "info-box species-switcher");
  div.innerHTML =
    `<label for="species-select" style="display:block;margin-bottom:.3rem;color:var(--muted);font-size:.78rem">` +
    `Deforestation &amp; fire alerts for</label>` +
    `<select id="species-select">` +
    SPECIES_LIST.map((s) => `<option value="${s.id}">${s.label}</option>`).join("") +
    `</select>` +
    // phones only, see "Panels on phones" below
    `<div class="panel-buttons">` +
    `<button type="button" data-panel="details" aria-expanded="false">Details</button>` +
    `<button type="button" data-panel="layers" aria-expanded="false">Layers</button>` +
    `<button type="button" data-panel="legend" aria-expanded="false">Legend</button>` +
    `</div>` +
    `<div class="month-picker">` +
    `<label for="month-select" style="display:block;margin:.5rem 0 .3rem;color:var(--muted);font-size:.78rem">` +
    `Month</label>` +
    `<select id="month-select"><option value="current">Current</option></select>` +
    `<div id="month-note" class="muted" style="font-size:.72rem;margin-top:.35rem;display:none"></div>` +
    `</div>`;
  L.DomEvent.disableClickPropagation(div);
  L.DomEvent.disableScrollPropagation(div);
  return div;
};
speciesControl.addTo(map);

// Archived months are per-species (see data/archive/manifest.json) — rebuilt
// every species switch so a stale list from the previous species can't be
// picked. Always resets to "Current" on a species switch rather than trying
// to keep the same month selected, since not every species has the same
// months archived.
//
// Only offers a month when its deforestation data is FULLY complete
// (points_complete === true) — a partial sample (some points, but below the
// --max-points cap vs. the real total) still carries a "this isn't the full
// picture" warning that reads as broken to a casual visitor, even though
// it's technically honest. Stricter than just requiring points_count > 0
// (2026-11-24 change, after a partial month — real points shown, but still
// flagged incomplete — read as confusing/broken in practice). Fire doesn't
// gate this independently (no cap/completeness concept exists for it, see
// CLAUDE.md), so a month only appears if deforestation is fully trustworthy;
// for a high-volume species where no month ever reaches that bar (Bornean
// orangutans, consistently in the hundreds of thousands to millions/month),
// this can mean only "Current" is offered — that's an honest reflection of
// what's actually complete, not a bug.
function updateMonthOptions(species) {
  const monthSelect = document.getElementById("month-select");
  const monthNote = document.getElementById("month-note");
  if (!archiveManifest) {
    monthSelect.innerHTML = '<option value="current">Current</option>';
    monthNote.textContent = "The list of past months could not be loaded.";
    monthNote.style.display = "block";
    return;
  }
  const deforInfo = (archiveManifest.deforestation && archiveManifest.deforestation[species.id]) || {};
  const months = Object.keys(deforInfo).filter((m) => deforInfo[m].points_complete === true).sort().reverse();
  monthSelect.innerHTML = '<option value="current">Current</option>' +
    months.map((m) => `<option value="${m}">${m}</option>`).join("");

  // Explains an empty-looking dropdown rather than leaving it to look
  // broken — real for high-volume species/months, see updateMonthOptions'
  // file-level comment above.
  if (months.length === 0) {
    monthNote.textContent = "No past months currently meet the completeness bar for this species — "
      + "see the Protected areas tab for reliable historical counts.";
    monthNote.style.display = "block";
  } else {
    monthNote.style.display = "none";
  }
}

// "Current" is capped too (--max-points, oldest alerts first), so compare the
// plotted points with the uncapped summary total. alertTotal is null when the
// summary could not be loaded.
function currentGapNote(deforestation, alertTotal) {
  if (!deforestation.total) return "";
  if (!alertTotal) {
    return `<div class='warning'>⚠ Could not check whether these are all the alerts: the totals could not be loaded.</div>`;
  }
  if (alertTotal.count <= deforestation.total) return "";
  const percent = (100 * deforestation.total / alertTotal.count).toFixed(1);
  return `<div class='warning'>⚠ Only ${deforestation.total.toLocaleString()} of ` +
    `${alertTotal.count.toLocaleString()} alerts (${percent}%) are on this map` +
    (alertTotal.maxDate > deforestation.maxDate
      ? `, none after ${escapeHTML(deforestation.maxDate)}.` : ".") +
    `</div>`;
}

// deforestation / fire are null when their file could not be loaded — say so
// rather than showing a zero, which would read as "no alerts".
function updateInfo(deforestation, fire, month, deforIncomplete, deforPointsCount, alertTotal) {
  const capped = deforestation && alertTotal && alertTotal.count > deforestation.total;
  const monthLabel = month === "current" ? "Current" : month;
  // Two distinct gaps, not one — see CLAUDE.md's "Historic alert archive"
  // section. 0 points with a nonzero summary means the live rolling window
  // never reached back this far when the month was archived (no point data
  // was ever captured, not a volume issue); >0 but still below the summary
  // total means the live refresh's --max-points cap genuinely truncated a
  // high-volume month. Conflating the two would wrongly blame "too much
  // data" for a month that in fact has none at all.
  const incompleteNote = !deforIncomplete ? "" : deforPointsCount === 0
    ? `<div class='warning'>⚠ No individual alert points are available for this month — only the aggregate `
      + `totals could be recovered (see the Species overview in the monthly digest, or the Protected areas `
      + `tab, for exact counts).</div>`
    : `<div class='warning'>⚠ This month's deforestation alert volume was too high for every alert to be `
      + `stored as an individual point (see the Protected areas tab for complete counts) — the points shown `
      + `here are a partial sample, not the full picture.</div>`;
  infoControl._div.innerHTML =
    `<h3>${currentSpecies.label}</h3>` +
    `<div class='muted' style='margin-bottom:.3rem'>${monthLabel}</div>` +
    `<div>GFW integrated deforestation alerts</div>` +
    `<div class='muted'>satellite signals, not confirmed forest loss</div>` +
    (deforestation
      ? `<div class='muted'>window: ${escapeHTML(deforestation.minDate || "?")} → ${escapeHTML(deforestation.maxDate || "?")}</div>` +
        // when capped, the warning below gives this number next to the true total
        (capped ? "" : `<div style='margin-top:.2rem'><b>${deforestation.total.toLocaleString()}</b> alert points available</div>`) +
        `<div class='muted'>nominal ${deforestation.nominal.toLocaleString()} · ` +
        `high ${deforestation.high.toLocaleString()} · highest ${deforestation.highest.toLocaleString()}</div>` +
        (month === "current" ? currentGapNote(deforestation, alertTotal) : incompleteNote)
      : `<div class='warning'>⚠ Deforestation alerts could not be loaded.</div>`) +
    `<div style='margin-top:.5rem'>NASA FIRMS fire alerts</div>` +
    (!fire
      ? `<div class='warning'>⚠ Fire alerts could not be loaded.</div>`
      : fire.total > 0
      ? `<div class='muted'>window: ${escapeHTML(fire.minDate || "?")} → ${escapeHTML(fire.maxDate || "?")}</div>` +
        `<div style='margin-top:.2rem'><b>${fire.total.toLocaleString()}</b> alert point${fire.total === 1 ? "" : "s"} available ` +
        `<span class='muted'>(“Fire alerts” layer)</span></div>`
      : `<div class='muted'>no fire alerts detected in this window</div>`);
  // On phones the panel may be closed, so its button carries the warning too.
  const missingData = !!infoControl._div.querySelector(".warning");
  document.querySelector('.panel-buttons [data-panel="details"]').textContent = missingData ? "⚠ Details" : "Details";
  layersControl.expand(); // re-fits the list (scrolls if needed) below this panel's new height
}

const legend = L.control({ position: "bottomleft" });
legend.onAdd = function () {
  const div = L.DomUtil.create("div", "legend");
  div.innerHTML =
    "<div class='legend-heading'>Species ranges</div>" +
    SPECIES_LIST.map((s) =>
      `<div class='row'><span class='swatch' style='border-top-color:${s.color}'></span>${s.label.split(" (")[0]}</div>`
    ).join("") +
    "<div class='row'><span class='swatch possible'></span>possibly extant (any species)</div>" +
    "<div class='row'><span class='swatch reintroduced'></span>reintroduced population</div>" +
    "<div class='row'><span class='swatch introduced'></span>introduced population</div>" +
    // Alerts are per-species (see the switcher) — this heading updates on
    // switch so the confidence/fire legend doesn't silently read as "only
    // whichever species loaded first."
    "<div class='legend-heading' id='legend-alerts-heading' style='margin-top:.5rem'>" +
    `Alerts — ${currentSpecies.label.split(" (")[0]}</div>` +
    "<div class='row'><span class='dot highest'></span>deforestation, highest confidence</div>" +
    "<div class='row'><span class='dot high'></span>deforestation, high confidence</div>" +
    "<div class='row'><span class='dot nominal'></span>deforestation, nominal confidence</div>" +
    "<div class='row'><span class='dot fire'></span>fire (NASA FIRMS)</div>" +
    // Rendered by UNEP-WCMC's own tile cache, not our styling — like the
    // Hansen forest-loss layer above, we don't invent a swatch color for a
    // palette we don't control; the toggle label + attribution link cover it.
    "<div class='legend-heading' style='margin-top:.5rem'>Context layers</div>" +
    "<div class='row muted'>Protected areas (WDPA) — toggle in layer control, top right</div>" +
    "<div class='legend-heading' style='margin-top:.5rem'>Threats (all species, region-wide)</div>" +
    "<div class='row'><span class='swatch oil-palm'></span>oil palm concession</div>" +
    "<div class='row'><span class='swatch mining'></span>mining concession</div>" +
    "<div class='row'><span class='dot hydro'></span>hydroelectric plant</div>";
  L.DomEvent.disableClickPropagation(div);
  L.DomEvent.disableScrollPropagation(div);
  return div;
};
legend.addTo(map);

function updateLegendSpecies(species) {
  const el = document.getElementById("legend-alerts-heading");
  if (el) el.textContent = `Alerts — ${species.label.split(" (")[0]}`;
}

// ── Layer control ─────────────────────────────────────────────────────────
const layersControl = L.control.layers(
  { "Satellite (Esri)": esri, "Street (OSM)": osm },
  {
    "Species range": rangeLayer,
    "Alerts — highest": alertGroups.highest,
    "Alerts — high": alertGroups.high,
    "Alerts — nominal": alertGroups.nominal,
    "Fire alerts": fireAlertsLayer,
    "Forest loss 2001–2025 (Hansen/UMD)": forestLossLayer,
    "Protected areas (WDPA)": protectedAreasLayer,
    "Oil palm concessions": oilPalmLayer,
    "Mining concessions": miningLayer,
    "Hydroelectric plants": hydroLayer,
  },
  { collapsed: false }
).addTo(map);

// ── Panels on phones ──────────────────────────────────────────────────────
// Small screens can't fit all the panels, so three buttons open one at a time.
// style.css shows the buttons and hides the closed panels, using this same query.
const smallScreen = window.matchMedia("(max-width: 720px), (max-height: 500px)");
const panelButtons = document.querySelectorAll(".panel-buttons button");
panelButtons.forEach((button) => button.addEventListener("click", () => {
  const container = map.getContainer();
  const open = container.dataset.panel === button.dataset.panel ? "" : button.dataset.panel;
  container.dataset.panel = open;
  panelButtons.forEach((b) => b.setAttribute("aria-expanded", String(b.dataset.panel === open)));
  layersControl.expand(); // re-fits the list, which has no height while hidden
}));
// The legend opens below the buttons on phones, and stays bottom left elsewhere.
function placeLegend() {
  legend.setPosition(smallScreen.matches ? "topright" : "bottomleft");
  layersControl.expand();
}
placeLegend();
smallScreen.addEventListener("change", placeLegend);

// Lazy-load threat layers on first toggle rather than on page load — see
// the comment above THREAT_LAYERS for why.
map.on("overlayadd", async (e) => {
  const entry = THREAT_LAYERS.find((t) => t.layer === e.layer);
  if (!entry || entry.loaded) return;
  entry.loaded = true;
  try {
    const data = await loadJSON(entry.url);
    entry.layer.addData(data);
  } catch (err) {
    console.error(`Could not load ${entry.url}:`, err);
    entry.loaded = false; // allow retry on next toggle
    alert(
      `Could not load this layer: ${err.message}\n` +
      `Has scripts/fetch_threats.py been run?`
    );
  }
});

// ── Load data ─────────────────────────────────────────────────────────────
async function loadJSON(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText} for ${url}`);
  return resp.json();
}

// Every alert since fromDate, from the uncapped summary CSV. Counts only from
// the first plotted date because the summary goes back a full year.
async function loadAlertTotal(url, fromDate) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText} for ${url}`);
  const [header, ...rows] = (await resp.text()).trim().split(/\r?\n/).map((line) => line.split(","));
  const dateCol = header.indexOf("date");
  const countCol = header.indexOf("alert_count");
  if (dateCol < 0 || countCol < 0) throw new Error(`Unexpected columns in ${url}`);
  const total = { count: 0, maxDate: "" };
  for (const row of rows) {
    if (row[dateCol] < fromDate) continue;
    total.count += Number(row[countCol]);
    if (row[dateCol] > total.maxDate) total.maxDate = row[dateCol];
  }
  return total;
}

function zoomToSpecies(species) {
  const bounds = L.latLngBounds([]);
  rangeLayer.eachLayer((layer) => {
    const name = layer.feature.properties.SCI_NAME;
    if (name && species.label.startsWith(name)) bounds.extend(layer.getBounds());
  });
  if (bounds.isValid()) map.fitBounds(bounds, { padding: [20, 20] });
  else map.setView(species.center, species.zoom); // range file didn't load
}

// Deforestation + fire alerts are per-species and much heavier than the
// (now-simplified) range boundaries, so only one species' worth loads at a
// time, swapped by the switcher control — rather than fetching all three
// simultaneously on every page view.
async function loadSpeciesAlerts(species, month = "current") {
  const thisLoad = ++latestLoad;
  currentSpecies = species;
  currentMonth = month;
  updateLegendSpecies(species);
  const urls = speciesUrls(species.id, month);
  const deforInfo = month !== "current" &&
    archiveManifest && archiveManifest.deforestation &&
    archiveManifest.deforestation[species.id] &&
    archiveManifest.deforestation[species.id][month];
  const deforIncomplete = !!(deforInfo && deforInfo.points_complete === false);
  const deforPointsCount = deforInfo ? deforInfo.points_count : null;

  alertGroups.nominal.clearLayers();
  alertGroups.high.clearLayers();
  alertGroups.highest.clearLayers();
  fireAlertsLayer.clearLayers();

  try {
    const monthLabel = month === "current" ? "current" : month;
    setLoading(`Loading deforestation alerts for ${species.label} (${monthLabel})…`);
    let stats = null;
    let alertTotal = null;
    try {
      const alerts = await loadJSON(urls.alertsUrl);
      if (thisLoad !== latestLoad) return;
      stats = { total: 0, nominal: 0, high: 0, highest: 0, minDate: null, maxDate: null };
      for (const f of alerts.features) {
        addAlertPoint(f);
        const conf = (f.properties && f.properties.confidence) || "nominal";
        stats.total++;
        stats[conf] = (stats[conf] || 0) + 1;
        const d = f.properties && f.properties.date;
        if (d) {
          if (!stats.minDate || d < stats.minDate) stats.minDate = d;
          if (!stats.maxDate || d > stats.maxDate) stats.maxDate = d;
        }
      }
    } catch (alertErr) {
      console.warn("Deforestation alerts not loaded:", alertErr.message);
    }
    if (stats && stats.minDate && urls.alertsSummaryUrl) {
      try {
        alertTotal = await loadAlertTotal(urls.alertsSummaryUrl, stats.minDate);
      } catch (totalErr) {
        console.warn("Deforestation alert totals not loaded:", totalErr.message);
      }
    }
    if (thisLoad !== latestLoad) return;

    setLoading(`Loading fire alerts for ${species.label} (${monthLabel})…`);
    let fireStats = null;
    try {
      const fireAlerts = await loadJSON(urls.fireAlertsUrl);
      if (thisLoad !== latestLoad) return;
      fireStats = { total: 0, minDate: null, maxDate: null };
      for (const f of fireAlerts.features) {
        addFirePoint(f);
        fireStats.total++;
        const d = fireDateOnly(f.properties && f.properties.date_acq);
        if (d) {
          if (!fireStats.minDate || d < fireStats.minDate) fireStats.minDate = d;
          if (!fireStats.maxDate || d > fireStats.maxDate) fireStats.maxDate = d;
        }
      }
    } catch (fireErr) {
      // Fire data is a separate, optional layer (scripts/fetch_fire.py may not
      // have been run yet) — don't let its absence break the deforestation display.
      console.warn("Fire alerts not loaded:", fireErr.message);
    }
    if (thisLoad !== latestLoad) return;

    // Show all confidence layers by default.
    alertGroups.highest.addTo(map);
    alertGroups.high.addTo(map);
    alertGroups.nominal.addTo(map);

    updateInfo(stats, fireStats, month, deforIncomplete, deforPointsCount, alertTotal);
    setLoading(null);
  } catch (err) {
    console.error(err);
    setLoading(
      "Could not load alert data: " + err.message +
      " — is the site being served over HTTP from the repo root?",
      true
    );
  }
}

document.getElementById("species-select").addEventListener("change", (e) => {
  const species = SPECIES_LIST.find((s) => s.id === e.target.value);
  if (species) {
    updateMonthOptions(species);
    zoomToSpecies(species);
    loadSpeciesAlerts(species, "current");
  }
});

document.getElementById("month-select").addEventListener("change", (e) => {
  loadSpeciesAlerts(currentSpecies, e.target.value);
});

(async function init() {
  try {
    setLoading("Loading species ranges…");
    // All three ranges load together and stay visible — cheap now that
    // they're simplified (see the file-level comment). The map opens on the
    // selected species; zooming out still shows all three.
    const rangeSets = await Promise.all(
      SPECIES_LIST.map((s) => loadJSON(speciesUrls(s.id).rangeUrl).catch((err) => {
        console.warn(`Range not loaded for ${s.id}:`, err.message);
        return null;
      }))
    );
    for (const range of rangeSets) {
      if (range) rangeLayer.addData(range);
    }
    rangeLayer.addTo(map);
    zoomToSpecies(currentSpecies);

    try {
      archiveManifest = await loadJSON("../../data/archive/manifest.json");
    } catch (err) {
      console.warn("Archive manifest not loaded — month picker will only show 'Current':", err.message);
    }
    updateMonthOptions(currentSpecies);

    await loadSpeciesAlerts(currentSpecies, "current");
    // Checked last so the alert loading messages don't overwrite it.
    if (rangeSets.includes(null)) setLoading("Some species ranges could not be loaded.", true);
  } catch (err) {
    console.error(err);
    setLoading(
      "Could not load data: " + err.message +
      " — is the site being served over HTTP from the repo root?",
      true
    );
  }
})();
