// Füllt Lücken in der D1-Tabelle "tageswerte" mit Modelldaten (Open-Meteo, ERA5) für Wincheringen.
//
//   node modell_import.mjs 2025-01-01 2025-11-08 modell.sql
//   npx wrangler d1 execute wetter --remote --file=modell.sql
//
// - Kennzeichen: n = 0 (keine Messwerte). statistik.html und tagesmittel.mjs werten Tage erst ab
//   n >= 144 als eigene Messung, Modelltage bleiben also als Modell erkennbar.
//   Rückgängig: DELETE FROM tageswerte WHERE n = 0;
// - Vorhandene Tage werden nie überschrieben (ON CONFLICT DO NOTHING).
// - Temperatur, Feuchte, Luftdruck und Regen sind unveränderte Modellwerte.
// - Sonnenenergie: je Kalendermonat an den eigenen Sensor angeglichen, wie in statistik.html.
// - Wind und Böen: mit einem festen Faktor an die Station angeglichen (Modell: freies Gelände, 10 m Höhe).
//   Maßstab sind die importierten AWEKAS-Stundenwerte, damit die Jahre untereinander vergleichbar sind.
// - UV-Index und Regenrate liefert das Modell nicht, sie bleiben leer.

import { writeFileSync } from "node:fs";

const ARCHIV = "https://wetter-archiv.eweiter.workers.dev";
const MIN_N = 144, SUN_MIN_DAYS = 20;
const FELD = {
  temp_min: "temperature_2m_min", temp_max: "temperature_2m_max", temp_avg: "temperature_2m_mean",
  hum_avg: "relative_humidity_2m_mean", press_avg: "pressure_msl_mean",
  wind_avg: "wind_speed_10m_mean", wind_max: "wind_speed_10m_max", gust_max: "wind_gusts_10m_max",
  rain_mm: "precipitation_sum", solar_kwh: "shortwave_radiation_sum",
};
const STELLEN = { hum_avg: 0, solar_kwh: 2 };

const [von, bis, ausgabe = "modell.sql"] = process.argv.slice(2);
if (!/^\d{4}-\d\d-\d\d$/.test(von || "") || !/^\d{4}-\d\d-\d\d$/.test(bis || "")) {
  console.error("Aufruf: node modell_import.mjs <von> <bis> [ausgabe.sql]");
  process.exit(1);
}

async function json(url) {
  const res = await fetch(url);
  const j = await res.json();
  if (!res.ok || j.error) throw new Error(`${url}: ${j.reason || j.error || res.status}`);
  return j;
}

const [archiv, health] = await Promise.all([json(`${ARCHIV}/api/daily`), json(`${ARCHIV}/api/health`)]);
const station = archiv.rows.filter((r) => r.n >= MIN_N);
const liveAb = new Date(health.messwerte.first * 1000).toISOString().slice(0, 10);
const start = [station[0].day, von].sort()[0], ende = [station.at(-1).day, bis].sort()[1];
const m = (await json("https://archive-api.open-meteo.com/v1/archive?latitude=49.61&longitude=6.40" +
  `&start_date=${start}&end_date=${ende}&timezone=Europe%2FBerlin&daily=${Object.values(FELD).join(",")}`)).daily;

const modell = new Map(m.time.map((day, i) => {
  const t = { day };
  for (const [k, f] of Object.entries(FELD)) t[k] = m[f][i];
  if (t.solar_kwh != null) t.solar_kwh /= 3.6;   // MJ/m² -> kWh/m²
  return [day, t];
}));

// Summe Station / Summe Modell über alle gemeinsamen Tage
function faktor(k, tage) {
  let s = 0, o = 0, n = 0;
  for (const r of tage) {
    const x = modell.get(r.day)?.[k];
    if (x == null || r[k] == null) continue;
    s += r[k]; o += x; n++;
  }
  return { f: o > 0 ? s / o : 1, n };
}
const wind = {};
for (const k of ["wind_avg", "wind_max", "gust_max"]) wind[k] = faktor(k, station.filter((r) => r.day < liveAb)).f;
const sonne = {};
for (let i = 1; i <= 12; i++) {
  const mm = String(i).padStart(2, "0"), x = faktor("solar_kwh", station.filter((r) => r.day.slice(5, 7) === mm));
  sonne[mm] = x.n >= SUN_MIN_DAYS ? x.f : 1;
}

const vorhanden = new Set(archiv.rows.map((r) => r.day));
const spalten = ["day", ...Object.keys(FELD), "n"];
const zeilen = [];
for (const [day, t] of modell) {
  if (day < von || day > bis || vorhanden.has(day) || t.temp_avg == null) continue;
  for (const k in wind) if (t[k] != null) t[k] *= wind[k];
  if (t.solar_kwh != null) t.solar_kwh *= sonne[day.slice(5, 7)];
  zeilen.push("(" + spalten.map((s) => s === "day" ? `'${day}'` : s === "n" ? 0
    : t[s] == null ? "NULL" : Number(t[s].toFixed(STELLEN[s] ?? 1))).join(",") + ")");
}
if (!zeilen.length) { console.log("Keine fehlenden Tage im Zeitraum."); process.exit(0); }

let sql = "-- Modelldaten (Open-Meteo, ERA5) für fehlende Tage, n = 0 kennzeichnet sie\n";
for (let i = 0; i < zeilen.length; i += 50)
  sql += `INSERT INTO tageswerte (${spalten.join(",")}) VALUES\n${zeilen.slice(i, i + 50).join(",\n")}\nON CONFLICT(day) DO NOTHING;\n`;
writeFileSync(ausgabe, sql);
const f2 = (o) => Object.entries(o).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(", ");
console.log(`${zeilen.length} Tage -> ${ausgabe}\nFaktoren Wind: ${f2(wind)}\nFaktoren Sonne je Monat: ${f2(sonne)}`);
