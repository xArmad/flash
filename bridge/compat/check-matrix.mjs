// Validates bridge/compat/matrix.json and reports where Flash stands.
// Offline only: it reads one JSON file and prints a summary. It never talks
// to the slot, the proxy, a provider, or a login file.
//
//   node bridge/compat/check-matrix.mjs           summary, exit 0 when the file is valid
//   node bridge/compat/check-matrix.mjs --strict  also exit 1 while any cell is not done
//
// A cell is "done" when its state is native, bridged or honest-limit AND it
// has both an offline and a live proof (plan section 4). Phase 2 turns this
// into the release gate: a cell that was done must never regress.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, "matrix.json");
const strict = process.argv.includes("--strict");

const GOOD = new Set(["native", "bridged", "honest-limit"]);

function load() {
  const matrix = JSON.parse(readFileSync(file, "utf8"));
  const problems = [];
  const states = new Set(matrix.states || []);
  const columns = matrix.columns || [];
  const seen = new Set();
  if (!Array.isArray(matrix.rows) || !matrix.rows.length) problems.push("no rows");
  for (const row of matrix.rows || []) {
    if (!row.id) problems.push(`row without id: ${row.surface || "?"}`);
    if (seen.has(row.id)) problems.push(`duplicate row id ${row.id}`);
    seen.add(row.id);
    if (!row.surface) problems.push(`${row.id}: no surface`);
    for (const column of columns) {
      const cell = row[column];
      if (!cell) {
        problems.push(`${row.id}: missing ${column} cell`);
        continue;
      }
      if (!states.has(cell.state)) problems.push(`${row.id}.${column}: unknown state ${cell.state}`);
      for (const key of ["offline", "live", "proven"]) {
        if (!(key in cell)) problems.push(`${row.id}.${column}: missing ${key}`);
      }
      if (cell.proven != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(cell.proven))) {
        problems.push(`${row.id}.${column}: proven is not a date`);
      }
    }
  }
  return { matrix, problems, columns };
}

export function isDone(cell) {
  return Boolean(cell && GOOD.has(cell.state) && cell.offline && cell.live);
}

const { matrix, problems, columns } = load();
if (problems.length) {
  console.log(`matrix.json is invalid (${problems.length}):`);
  for (const problem of problems) console.log(`  ${problem}`);
  process.exit(1);
}

let notDone = 0;
for (const column of columns) {
  const counts = {};
  let done = 0;
  for (const row of matrix.rows) {
    const cell = row[column];
    counts[cell.state] = (counts[cell.state] || 0) + 1;
    if (isDone(cell)) done += 1;
    else notDone += 1;
  }
  const parts = (matrix.states || []).filter((s) => counts[s]).map((s) => `${s} ${counts[s]}`);
  console.log(`${column}: ${done}/${matrix.rows.length} done | ${parts.join(", ")}`);
}
const broken = matrix.rows.flatMap((row) =>
  columns.filter((c) => row[c].state === "broken").map((c) => `${row.id}.${c}`),
);
console.log(`broken (${broken.length}): ${broken.join(", ") || "none"}`);

// The readable page is generated from the same data, so the two never drift.
//   node bridge/compat/check-matrix.mjs --write-md
if (process.argv.includes("--write-md")) {
  const cellText = (cell) => {
    const proofs = [cell.offline && `offline: ${cell.offline}`, cell.live && `live: ${cell.live}`]
      .filter(Boolean)
      .join("; ");
    const mark = isDone(cell) ? "done" : cell.state;
    return `**${mark}**${proofs ? ` (${proofs})` : ""}`.replace(/\|/g, "\\|");
  };
  const lines = [
    "# Cursor compatibility matrix",
    "",
    `Generated from \`bridge/compat/matrix.json\` by \`node bridge/compat/check-matrix.mjs --write-md\`. Do not edit by hand. Assessed ${matrix.assessed}.`,
    "",
    "A cell is **done** only when the surface works (native, bridged, or an honest limit with its reason) and has both an offline and a live proof.",
    "",
  ];
  for (const column of columns) {
    const done = matrix.rows.filter((row) => isDone(row[column])).length;
    lines.push(`- **${column}:** ${done} of ${matrix.rows.length} done.`);
  }
  lines.push(`- **Broken (${broken.length}):** ${broken.join(", ") || "none"}.`, "");
  let group = "";
  for (const row of matrix.rows) {
    if (row.group !== group) {
      group = row.group;
      lines.push("", `## ${group}`, "", `| Surface | ${columns.join(" | ")} | Note |`, `| --- | ${columns.map(() => "---").join(" | ")} | --- |`);
    }
    const note = String(row.note || "").replace(/\|/g, "\\|");
    lines.push(`| ${row.surface.replace(/\|/g, "\\|")} | ${columns.map((c) => cellText(row[c])).join(" | ")} | ${note} |`);
  }
  const out = path.join(here, "..", "..", "docs", "COMPAT-MATRIX.md");
  writeFileSync(out, `${lines.join("\n")}\n`);
  console.log(`wrote ${out}`);
}
process.exit(strict && notDone ? 1 : 0);
