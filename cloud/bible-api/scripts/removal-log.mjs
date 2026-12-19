// Private, append-only operator journal. Keep evidence in the incident ticket.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const areas = ["worker", "desktop", "remote", "live"];
const hours = { takedown: 24, termination: 72 };

function code(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,30}$/.test(value || "")) {
    throw new Error("Use short ticket, operator and evidence IDs only.");
  }
  return value;
}

export function removalStatus(entries, now = Date.now()) {
  const { ticket, dueAt } = entries[0];
  const pending = areas.filter(area => entries.findLast(e => e.area === area)?.result !== "verified");
  const last = entries.at(-1).at;
  const late = (pending.length ? now : Date.parse(last)) > Date.parse(dueAt);
  return { ticket, dueAt, pending, status: pending.length ? (late ? "OVERDUE" : "open") :
    (late ? "verified late" : "verified on time") };
}

export function runJournal([action, file, ...args], now = Date.now()) {
  if (!file) throw new Error("Specify a private journal file. See REMOVALS.md.");
  const at = new Date(now).toISOString();
  if (action === "open") {
    const [ticket, kind, start, actor, scope] = args;
    if (args.length !== 5 || !Object.hasOwn(hours, kind)) throw new Error("Expected ticket, takedown or termination, UTC start, operator and scope.");
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(start) || !Number.isFinite(Date.parse(start)) ||
        new Date(start).toISOString() !== start.replace("Z", ".000Z") || Date.parse(start) > now) {
      throw new Error("Use the actual UTC trigger time in YYYY-MM-DDTHH:mm:ssZ format.");
    }
    if (scope !== "all" && (kind === "termination" || !scope.split(",").every(id => /^[a-f0-9]{16}-\d{2}$/.test(id)))) {
      throw new Error("Use comma-separated translation IDs or all. Termination requires all.");
    }
    const dueAt = new Date(Date.parse(start) + hours[kind] * 3_600_000).toISOString();
    const opened = { at, ticket: code(ticket), kind, start, dueAt, actor: code(actor), scope };
    writeFileSync(file, JSON.stringify(opened) + "\n", { flag: "wx", mode: 0o600 });
    return removalStatus([opened], now);
  }
  const entries = readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  if (!Number.isFinite(Date.parse(entries[0].dueAt))) throw new Error("Invalid removal journal.");
  if (action === "record") {
    const [area, result, actor, evidence] = args;
    if (args.length !== 4 || !areas.includes(area) || !["started", "failed", "escalated", "verified"].includes(result)) {
      throw new Error("Expected area, result, operator and evidence ID. See REMOVALS.md.");
    }
    const event = { at, area, result, actor: code(actor), evidence: code(evidence) };
    appendFileSync(file, JSON.stringify(event) + "\n");
    entries.push(event);
  } else if (action !== "status" || args.length) throw new Error("Use open, record or status.");
  return removalStatus(entries, now);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = runJournal(process.argv.slice(2));
  console.log(JSON.stringify(summary));
  if (["OVERDUE", "verified late"].includes(summary.status)) process.exitCode = 2;
}
