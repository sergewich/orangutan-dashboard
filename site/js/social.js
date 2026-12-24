/* Orangutan Conservation Dashboard — news reports tab
 *
 * Loads data/social/incidents.json — human-approved records only, produced by
 * scripts/scrape_social.py -> extract_incidents.py -> review_server.py. Never
 * reads drafts.json (unreviewed records must never reach the public site).
 */

const DATA_URL = "../../data/social/incidents.json";

const CATEGORY_META = {
  trade: { label: "Trade / trafficking / seizure", color: "#ea5b48" },
  translocation_rescue: { label: "Translocation / rescue / rehab", color: "#6fbf73" },
  killing: { label: "Deaths & killings", color: "#8b8b8b" },
  habitat_conservation: { label: "Habitat & conservation action", color: "#35a094" },
};

const loadingEl = document.getElementById("loading");
const layoutEl = document.getElementById("lit-layout");
const listEl = document.getElementById("lit-list");
const countEl = document.getElementById("lit-count");
const categoryFiltersEl = document.getElementById("category-filters");

function setLoading(msg, isError = false) {
  if (!msg) { loadingEl.style.display = "none"; return; }
  loadingEl.style.display = "block";
  loadingEl.textContent = msg;
  loadingEl.classList.toggle("error", isError);
}

function escapeHTML(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

// Date the scraper stored for every KSDAE page that had none of its own. It
// also ended up in `date` when the LLM found no date, so never show it.
const PLACEHOLDER_DATE = "2025-10-26";

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December"];
// English and Indonesian, by first three letters
const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, mei: 5, jun: 6, jul: 7, aug: 8, agu: 8,
  sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, des: 12,
};
const MONTH = `\\b(${Object.keys(MONTHS).join("|")})[a-z]*\\.?`;

// Each pattern returns [year, month, day]; day is missing for "February 2017".
const DATE_PATTERNS = [
  [/\b(\d{4})-(\d{2})-(\d{2})/, (m) => [m[1], m[2], m[3]]],
  // Slash dates are day first (Indonesian sources)
  [/\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/, (m) => [m[3].length === 2 ? `20${m[3]}` : m[3], m[2], m[1]]],
  [new RegExp(`(?<![\\d/])(\\d{1,2})\\s+${MONTH}\\s+(\\d{4})`, "i"), (m) => [m[3], MONTHS[m[2].toLowerCase()], m[1]]],
  [new RegExp(`${MONTH}\\s+(\\d{1,2})(?:\\s+and\\s+\\d{1,2})?,?\\s+(\\d{4})`, "i"), (m) => [m[3], MONTHS[m[1].toLowerCase()], m[2]]],
  [new RegExp(`${MONTH}\\s+(\\d{4})`, "i"), (m) => [m[2], MONTHS[m[1].toLowerCase()]]],
];

// The first date in the text, as a sort key (YYYY-MM-DD or YYYY-MM) and a label.
function parseDate(text) {
  let first = null;
  for (const [re, parts] of DATE_PATTERNS) {
    const m = re.exec(text || "");
    if (m && (!first || m.index < first.index)) first = { index: m.index, parts: parts(m) };
  }
  if (!first) return null;
  const [y, m, d] = first.parts.map(Number);
  if (m < 1 || m > 12 || d > 31) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return {
    key: d ? `${y}-${pad(m)}-${pad(d)}` : `${y}-${pad(m)}`,
    label: `${d ? `${d} ` : ""}${MONTH_NAMES[m - 1]} ${y}`,
  };
}

// Date in the report, else the article's publication date, else unknown
// (empty key, so it sorts last).
function reportDate(rec) {
  const stated = rec.date !== PLACEHOLDER_DATE && parseDate(rec.date);
  if (stated) return stated;
  const published = rec.date_hint !== PLACEHOLDER_DATE && parseDate(rec.date_hint);
  if (published) return { key: published.key, label: `Published ${published.label}` };
  return { key: "", label: "Date unknown" };
}

function buildCheckbox(container, id, label, color) {
  const wrap = document.createElement("label");
  wrap.className = "lit-checkbox";
  wrap.innerHTML = `
    <input type="checkbox" value="${escapeHTML(id)}" checked />
    <span class="lit-swatch" style="--type-color:${color}"></span>
    <span>${escapeHTML(label)}</span>
  `;
  container.appendChild(wrap);
  return wrap.querySelector("input");
}

function renderCard(rec) {
  const meta = CATEGORY_META[rec.category] || { label: rec.category, color: "#888" };
  const bits = [escapeHTML(reportDate(rec).label)];
  if (rec.location) bits.push(escapeHTML(rec.location));
  if (rec.species_mentioned) bits.push(escapeHTML(rec.species_mentioned));
  bits.push(escapeHTML(rec.org));

  return `
    <article class="lit-card">
      <span class="lit-type" style="--type-color:${meta.color}">${meta.label}</span>
      <h3><a href="${escapeHTML(rec.url)}" target="_blank" rel="noopener">${escapeHTML(rec.title)}</a></h3>
      <p>${escapeHTML(rec.summary)}</p>
      <div class="lit-meta">${bits.join(" · ")}</div>
    </article>
  `;
}

(async function init() {
  try {
    setLoading("Loading reports…");
    const resp = await fetch(DATA_URL);
    if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText} for ${DATA_URL}`);
    const records = (await resp.json()).filter((r) => r.decision === "approved");
    records.sort((a, b) => reportDate(b).key.localeCompare(reportDate(a).key));

    const presentCategories = [...new Set(records.map((r) => r.category))];
    const checkboxes = {};
    for (const cat of Object.keys(CATEGORY_META)) {
      if (!presentCategories.includes(cat)) continue;
      checkboxes[cat] = buildCheckbox(categoryFiltersEl, cat, CATEGORY_META[cat].label, CATEGORY_META[cat].color);
    }

    function applyFilters() {
      const active = new Set(Object.entries(checkboxes).filter(([, cb]) => cb.checked).map(([c]) => c));
      const filtered = records.filter((r) => active.has(r.category));
      listEl.innerHTML = filtered.map(renderCard).join("") ||
        `<p class="muted">No records match the current filters.</p>`;
      countEl.textContent = `Showing ${filtered.length.toLocaleString()} of ${records.length.toLocaleString()} reviewed reports. Several may cover the same event.`;
    }

    for (const cb of Object.values(checkboxes)) cb.addEventListener("change", applyFilters);
    document.getElementById("select-all").addEventListener("click", () => {
      for (const cb of Object.values(checkboxes)) cb.checked = true;
      applyFilters();
    });
    document.getElementById("select-none").addEventListener("click", () => {
      for (const cb of Object.values(checkboxes)) cb.checked = false;
      applyFilters();
    });

    applyFilters();
    setLoading(records.length ? null : "No reports have been reviewed and approved yet.");
    layoutEl.style.display = records.length ? "grid" : "none";
  } catch (err) {
    console.error(err);
    setLoading(
      "Could not load the reports: " + err.message +
      " — is the site being served over HTTP from the repo root?",
      true
    );
  }
})();
