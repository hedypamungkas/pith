// Fails when `npm audit` lists an advisory that is not in accepted-advisories.json,
// or when an accepted one is past its review date.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const accepted = JSON.parse(
  readFileSync(new URL("./accepted-advisories.json", import.meta.url), "utf8"),
);
for (const entry of accepted) {
  if (
    !/^GHSA(-[a-z0-9]{4}){3}$/.test(entry.id) ||
    !entry.reason ||
    !/^\d{4}-\d{2}-\d{2}$/.test(entry.reviewBy)
  ) {
    throw new Error(
      `Each accepted advisory needs an id, reason and reviewBy date: ${JSON.stringify(entry)}`,
    );
  }
}

// npm exits with 1 when it finds anything, so judge the run by its output.
const run = spawnSync("npm", ["audit", "--package-lock-only", "--json"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
let report;
try {
  report = JSON.parse(run.stdout);
} catch {
  /* reported below */
}
if (!report?.vulnerabilities || report.error) {
  console.error(
    "npm audit did not return a report:",
    report?.message || report?.error?.summary || run.stderr,
  );
  process.exit(2);
}

const found = new Map();
for (const { via } of Object.values(report.vulnerabilities)) {
  for (const advisory of via) {
    if (typeof advisory === "string") continue; // affected through another package
    found.set(advisory.url.split("/").pop(), advisory);
  }
}

const today = new Date().toISOString().slice(0, 10);
const problems = [];
for (const [id, { severity, name, title }] of found) {
  const entry = accepted.find((item) => item.id === id);
  if (!entry) problems.push(`New: ${id} (${severity}) in ${name}: ${title}`);
  else if (entry.reviewBy < today)
    problems.push(`Review overdue since ${entry.reviewBy}: ${id} in ${name}`);
}
for (const { id } of accepted) {
  if (!found.has(id)) console.log(`No longer reported, remove from the list: ${id}`);
}
for (const problem of problems) console.error(problem);
console.log(`${found.size} advisories found, ${problems.length} need attention.`);
process.exit(problems.length > 0 ? 1 : 0);
