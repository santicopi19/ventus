/**
 * compact-grid.js — Reduce el peso de un JSON generado por grib2json.
 *
 * Quita los espacios y redondea los valores a un decimal (0,1 m/s), sin cambiar la estructura.
 * Uso: node scripts/compact-grid.js archivo.json
 */
const fs = require("fs");

const file = process.argv[2];
const before = fs.statSync(file).size;
const records = JSON.parse(fs.readFileSync(file, "utf8"));
records.forEach((record) => {
  record.data = record.data.map((value) => (value === null ? null : Math.round(value * 10) / 10));
});
fs.writeFileSync(file + ".tmp", JSON.stringify(records));
fs.renameSync(file + ".tmp", file);
console.log(`   JSON aligerado: ${before} → ${fs.statSync(file).size} bytes`);
