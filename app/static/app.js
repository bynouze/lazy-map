/* Lazy Map — interface : carte, autocomplétion, calcul, profil altimétrique, GPX. */
"use strict";

/* ----------------------------------------------------------- état global */

const state = {
  from: null,            // {lon, lat, label}
  to: null,
  hasRoute: false,
  calcSeq: 0,            // dernière requête gagnante
};

const $ = (sel) => document.querySelector(sel);

/* ----------------------------------------------------------------- carte */

const map = L.map("map", { zoomControl: true }).setView([48.8566, 2.3522], 11);

const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
});
const cyclosm = L.tileLayer(
  "https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png",
  {
    maxZoom: 20,
    attribution:
      '<a href="https://www.cyclosm.org">CyclOSM</a> | &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }
);
osm.addTo(map);
L.control.layers({ "Plan (OSM)": osm, "Vélo (CyclOSM)": cyclosm }, null, {
  position: "topright",
}).addTo(map);
L.control.scale({ imperial: false }).addTo(map);

const routeLayer = L.layerGroup().addTo(map);

const pinIcon = (cls, txt) =>
  L.divIcon({
    className: "",
    html: `<div class="pin ${cls}"><span>${txt}</span></div>`,
    iconSize: [30, 40],
    iconAnchor: [15, 38],
  });

const markers = { from: null, to: null };

const hoverDot = L.circleMarker([0, 0], {
  radius: 6,
  color: "#fff",
  weight: 2,
  fillColor: "#6d28d9",
  fillOpacity: 1,
});

/* ----------------------------------------------------------- utilitaires */

async function fetchJSON(url) {
  const r = await fetch(url);
  let data = null;
  try {
    data = await r.json();
  } catch (_) {
    /* réponse non JSON */
  }
  if (!r.ok) {
    const msg = data && data.detail ? data.detail : `erreur HTTP ${r.status}`;
    throw new Error(msg);
  }
  return data;
}

const fmtKm = (m) => (m / 1000).toFixed(1).replace(".", ",") + " km";
const fmtDeniv = (m) => Math.round(m) + " m";

function fmtTime(s) {
  if (s == null) return "—";
  const min = Math.round(s / 60);
  if (min < 60) return min + " min";
  return Math.floor(min / 60) + " h " + String(min % 60).padStart(2, "0");
}

const fmtWh = (j) => (j == null ? "—" : Math.round(j / 3600) + " Wh");

function showStatus(msg, isError) {
  const el = $("#status");
  el.textContent = msg;
  el.hidden = !msg;
  el.classList.toggle("error", !!isError);
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

/* ----------------------------------------------------- choix utilisateur */

const getBike = () => document.querySelector('input[name="bike"]:checked').value;
const getLaziness = () => parseInt($("#laziness").value, 10);

const LAZY_LABELS = [
  [0, "classique"],
  [30, "légère"],
  [65, "modérée"],
  [95, "forte"],
  [100, "maximale 🦥"],
];

function lazinessLabel(v) {
  for (const [max, label] of LAZY_LABELS) if (v <= max) return label;
  return "";
}

function refreshLazinessUI() {
  const v = getLaziness();
  $("#laziness-val").value = v;
  $("#laziness-label").textContent = lazinessLabel(v);
}

function saveState() {
  try {
    localStorage.setItem(
      "lazy-map",
      JSON.stringify({
        from: state.from,
        to: state.to,
        bike: getBike(),
        laziness: getLaziness(),
        compare: $("#compare").checked,
      })
    );
  } catch (_) {/* stockage indisponible : tant pis */}
}

/* ------------------------------------------------------ points & marqueurs */

function setPoint(which, pt, opts = {}) {
  state[which] = pt;
  const input = $(which === "from" ? "#from" : "#to");
  if (pt && pt.label != null && !opts.keepInput) input.value = pt.label;

  if (pt) {
    if (!markers[which]) {
      markers[which] = L.marker([pt.lat, pt.lon], {
        draggable: true,
        icon: pinIcon(which === "from" ? "pin-a" : "pin-b", which === "from" ? "A" : "B"),
      }).addTo(map);
      markers[which].on("dragend", () => onMarkerDragged(which));
    } else {
      markers[which].setLatLng([pt.lat, pt.lon]);
    }
  } else if (markers[which]) {
    map.removeLayer(markers[which]);
    markers[which] = null;
    input.value = "";
  }

  if (!opts.silent) autoCalc();
}

async function onMarkerDragged(which) {
  const ll = markers[which].getLatLng();
  setPoint(which, { lon: ll.lng, lat: ll.lat, label: null }, { silent: true });
  const input = $(which === "from" ? "#from" : "#to");
  input.value = "…";
  try {
    const data = await fetchJSON(`/api/reverse?lat=${ll.lat}&lon=${ll.lng}`);
    state[which].label = data.label;
  } catch (_) {
    state[which].label = `${ll.lat.toFixed(5)}, ${ll.lng.toFixed(5)}`;
  }
  input.value = state[which].label;
  autoCalc();
}

map.on("click", async (e) => {
  const which = !state.from ? "from" : !state.to ? "to" : null;
  if (!which) return;
  const pt = { lon: e.latlng.lng, lat: e.latlng.lat, label: null };
  setPoint(which, pt, { silent: true });
  const input = $(which === "from" ? "#from" : "#to");
  input.value = "…";
  try {
    const data = await fetchJSON(`/api/reverse?lat=${pt.lat}&lon=${pt.lon}`);
    pt.label = data.label;
  } catch (_) {
    pt.label = `${pt.lat.toFixed(5)}, ${pt.lon.toFixed(5)}`;
  }
  input.value = pt.label;
  autoCalc();
});

/* --------------------------------------------------------- autocomplétion */

function attachAutocomplete(inputSel, listSel, which) {
  const input = $(inputSel);
  const list = $(listSel);
  let items = [];
  let active = -1;

  const hide = () => {
    list.hidden = true;
    list.innerHTML = "";
    items = [];
    active = -1;
  };

  const pick = (item) => {
    hide();
    setPoint(which, { lon: item.lon, lat: item.lat, label: item.label });
  };

  const search = debounce(async () => {
    const q = input.value.trim();
    if (q.length < 3) return hide();
    const c = map.getCenter();
    let data;
    try {
      data = await fetchJSON(
        `/api/geocode?q=${encodeURIComponent(q)}&lat=${c.lat.toFixed(4)}&lon=${c.lng.toFixed(4)}`
      );
    } catch (_) {
      return hide();
    }
    items = data.results || [];
    list.innerHTML = "";
    active = -1;
    if (!items.length) return hide();
    items.forEach((item, i) => {
      const li = document.createElement("li");
      const main = document.createElement("span");
      main.textContent = item.label;
      const ctx = document.createElement("small");
      ctx.textContent = item.context || "";
      li.append(main, ctx);
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        pick(item);
      });
      li.addEventListener("mousemove", () => setActive(i));
      list.appendChild(li);
    });
    list.hidden = false;
  }, 250);

  const setActive = (i) => {
    active = i;
    [...list.children].forEach((li, j) => li.classList.toggle("active", j === active));
  };

  input.addEventListener("input", () => {
    state[which] = null; // le texte ne correspond plus à un point validé
    search();
  });
  input.addEventListener("keydown", (e) => {
    if (list.hidden) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(Math.min(active + 1, items.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(Math.max(active - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(items[active >= 0 ? active : 0]);
    } else if (e.key === "Escape") {
      hide();
    }
  });
  input.addEventListener("blur", () => setTimeout(hide, 150));
}

attachAutocomplete("#from", "#from-sug", "from");
attachAutocomplete("#to", "#to-sug", "to");

/* ------------------------------------------------------------------ calcul */

const COLOR_LAZY = "#6d28d9";
const COLOR_CLASSIC = "#64748b";

let chart = null;

function routeURL(endpoint, laziness) {
  const f = state.from;
  const t = state.to;
  return (
    `${endpoint}?from=${f.lon.toFixed(6)},${f.lat.toFixed(6)}` +
    `&to=${t.lon.toFixed(6)},${t.lat.toFixed(6)}` +
    `&bike=${getBike()}&laziness=${laziness}`
  );
}

function autoCalc() {
  if (state.from && state.to) calc();
}

async function calc() {
  if (!state.from || !state.to) {
    showStatus("Choisis un départ et une arrivée d'abord.", true);
    return;
  }
  const seq = ++state.calcSeq;
  const btn = $("#go");
  btn.disabled = true;
  btn.textContent = "Calcul en cours…";
  showStatus("");

  const laziness = getLaziness();
  const compare = $("#compare").checked && laziness > 0;
  try {
    const reqs = [fetchJSON(routeURL("/api/route", laziness))];
    if (compare) reqs.push(fetchJSON(routeURL("/api/route", 0)));
    const [lazy, classic] = await Promise.all(reqs);
    if (seq !== state.calcSeq) return; // une requête plus récente a gagné
    render(lazy, classic || null);
    saveState();
  } catch (e) {
    if (seq === state.calcSeq) showStatus(e.message, true);
  } finally {
    if (seq === state.calcSeq) {
      btn.disabled = false;
      btn.textContent = "Calculer l'itinéraire";
    }
  }
}

/* ------------------------------------------------------------------ rendu */

const latlngs = (route) => route.points.map((p) => [p[1], p[0]]);

function render(lazy, classic) {
  state.hasRoute = true;
  routeLayer.clearLayers();

  if (classic) {
    L.polyline(latlngs(classic), {
      color: COLOR_CLASSIC,
      weight: 4,
      opacity: 0.75,
      dashArray: "8 7",
    }).addTo(routeLayer);
  }
  const lazyLine = L.polyline(latlngs(lazy), {
    color: COLOR_LAZY,
    weight: 5,
    opacity: 0.9,
  }).addTo(routeLayer);
  map.fitBounds(lazyLine.getBounds(), { padding: [40, 40] });

  renderStats(lazy, classic);
  renderChart(lazy, classic);

  $("#gpx").href = routeURL("/api/gpx", lazy.laziness);
  $("#results").hidden = false;
}

function statRow(label, lazyVal, classicVal, lowerIsBetter) {
  if (classicVal == null) {
    return `<div class="stat"><span class="stat-label">${label}</span><strong>${lazyVal.text}</strong></div>`;
  }
  let badge = "";
  if (lazyVal.num != null && classicVal.num != null && classicVal.num !== 0) {
    const d = lazyVal.num - classicVal.num;
    const good = lowerIsBetter ? d <= 0 : d >= 0;
    const sign = d > 0 ? "+" : "−";
    badge = `<em class="${good ? "good" : "bad"}">${sign}${lazyVal.fmt(Math.abs(d))}</em>`;
  }
  return (
    `<tr><th>${label}</th><td class="lazy-col">${lazyVal.text} ${badge}</td>` +
    `<td>${classicVal.text}</td></tr>`
  );
}

function renderStats(lazy, classic) {
  const el = $("#stats");
  const rows = (r) => ({
    dist: { num: r.distance_m, text: fmtKm(r.distance_m), fmt: fmtKm },
    up: { num: r.ascend_m, text: fmtDeniv(r.ascend_m), fmt: fmtDeniv },
    down: { num: r.descend_m, text: fmtDeniv(r.descend_m), fmt: fmtDeniv },
    time: { num: r.time_s, text: fmtTime(r.time_s), fmt: fmtTime },
    energy: { num: r.energy_j, text: fmtWh(r.energy_j), fmt: (j) => Math.round(j / 3600) + " Wh" },
  });
  const a = rows(lazy);

  if (!classic) {
    el.innerHTML = `
      <div class="stat-grid">
        <div class="stat"><span class="stat-label">Distance</span><strong>${a.dist.text}</strong></div>
        <div class="stat"><span class="stat-label">Temps estimé</span><strong>${a.time.text}</strong></div>
        <div class="stat"><span class="stat-label">D+ (montée)</span><strong>${a.up.text}</strong></div>
        <div class="stat"><span class="stat-label">D− (descente)</span><strong>${a.down.text}</strong></div>
        <div class="stat"><span class="stat-label">Énergie</span><strong>${a.energy.text}</strong></div>
      </div>`;
    return;
  }
  const b = rows(classic);
  el.innerHTML = `
    <table class="compare">
      <thead><tr><th></th><th class="lazy-col">🦥 paresseux</th><th>classique</th></tr></thead>
      <tbody>
        ${statRow("Distance", a.dist, b.dist, true)}
        ${statRow("D+", a.up, b.up, true)}
        ${statRow("D−", a.down, b.down, true)}
        ${statRow("Temps", a.time, b.time, true)}
        ${statRow("Énergie", a.energy, b.energy, true)}
      </tbody>
    </table>`;
}

/* Sous-échantillonne les points pour le graphique (l'affichage carte garde tout). */
function chartData(route, maxPts = 500) {
  const pts = route.points.filter((p) => p[2] != null);
  const step = Math.max(1, Math.floor(pts.length / maxPts));
  const data = [];
  const lls = [];
  for (let i = 0; i < pts.length; i += step) {
    data.push({ x: pts[i][3] / 1000, y: pts[i][2] });
    lls.push([pts[i][1], pts[i][0]]);
  }
  return { data, lls };
}

function renderChart(lazy, classic) {
  const lazyD = chartData(lazy);
  const datasets = [
    {
      label: `Paresse ${lazy.laziness}`,
      data: lazyD.data,
      borderColor: COLOR_LAZY,
      backgroundColor: "rgba(109, 40, 217, 0.18)",
      fill: true,
      borderWidth: 2,
      pointRadius: 0,
      tension: 0.25,
    },
  ];
  if (classic) {
    datasets.push({
      label: "Classique",
      data: chartData(classic).data,
      borderColor: COLOR_CLASSIC,
      borderDash: [6, 5],
      fill: false,
      borderWidth: 2,
      pointRadius: 0,
      tension: 0.25,
    });
  }

  if (chart) chart.destroy();
  chart = new Chart($("#profile-chart"), {
    type: "line",
    data: { datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "nearest", axis: "x", intersect: false },
      scales: {
        x: {
          type: "linear",
          title: { display: true, text: "distance (km)" },
          min: 0,
        },
        y: { title: { display: true, text: "altitude (m)" } },
      },
      plugins: {
        legend: { display: !!classic, labels: { boxWidth: 18 } },
        tooltip: {
          callbacks: {
            title: (items) => items[0].parsed.x.toFixed(1).replace(".", ",") + " km",
            label: (item) =>
              ` ${item.dataset.label} : ${Math.round(item.parsed.y)} m`,
          },
        },
      },
      onHover: (_e, elements) => {
        const el = elements.find((x) => x.datasetIndex === 0);
        if (el && lazyD.lls[el.index]) {
          hoverDot.setLatLng(lazyD.lls[el.index]);
          if (!map.hasLayer(hoverDot)) hoverDot.addTo(map);
        }
      },
    },
  });
  $("#profile-chart").addEventListener("mouseleave", () => {
    if (map.hasLayer(hoverDot)) map.removeLayer(hoverDot);
  });
}

/* -------------------------------------------------------------- écouteurs */

$("#go").addEventListener("click", calc);
$("#laziness").addEventListener("input", refreshLazinessUI);
$("#laziness").addEventListener("change", () => state.hasRoute && autoCalc());
$("#compare").addEventListener("change", () => state.hasRoute && autoCalc());
document.querySelectorAll('input[name="bike"]').forEach((r) =>
  r.addEventListener("change", () => state.hasRoute && autoCalc())
);

$("#swap").addEventListener("click", () => {
  const f = state.from;
  const t = state.to;
  const fLabel = $("#from").value;
  const tLabel = $("#to").value;
  setPoint("from", t, { silent: true });
  setPoint("to", f, { silent: true });
  $("#from").value = tLabel && t ? tLabel : "";
  $("#to").value = fLabel && f ? fLabel : "";
  if (t) $("#from").value = t.label || tLabel;
  if (f) $("#to").value = f.label || fLabel;
  autoCalc();
});

/* ------------------------------------------------------------ restauration */

(function restore() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem("lazy-map") || "null");
  } catch (_) {/* ignore */}
  if (!saved) return;
  if (saved.bike) {
    const radio = document.querySelector(`input[name="bike"][value="${saved.bike}"]`);
    if (radio) radio.checked = true;
  }
  if (typeof saved.laziness === "number") $("#laziness").value = saved.laziness;
  if (typeof saved.compare === "boolean") $("#compare").checked = saved.compare;
  refreshLazinessUI();
  if (saved.from) setPoint("from", saved.from, { silent: true });
  if (saved.to) setPoint("to", saved.to, { silent: true });
  autoCalc();
})();

refreshLazinessUI();
