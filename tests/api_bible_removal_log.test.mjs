import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runJournal } from "../cloud/bible-api/scripts/removal-log.mjs";

for (const [kind, scope, dueAt] of [
  ["takedown", "a556c5305ee15c3f-01", "2026-11-01T05:30:00.000Z"],
  ["termination", "all", "2026-11-03T05:30:00.000Z"],
]) {
  test(kind + " runs from the UTC trigger, including across a clock change", async t => {
    const dir = await mkdtemp(join(tmpdir(), "ems-journal-"));
    t.after(() => rm(dir, { recursive: true }));
    const file = join(dir, "incident.jsonl");
    const start = "2026-10-31T05:30:00Z";
    const due = Date.parse(dueAt);
    const open = ["open", file, "INC-1", kind, start, "ops", scope];
    assert.equal(runJournal(open, due - 1).dueAt, dueAt);
    assert.throws(() => runJournal(open, due), /EEXIST/);
    const record = (area, result, time) => runJournal(["record", file, area, result, "ops", "E-1"], time);
    for (const area of ["worker", "desktop", "remote"]) record(area, "verified", due - 1);
    assert.deepEqual(runJournal(["status", file], due).pending, ["live"]);
    assert.equal(runJournal(["status", file], due + 1).status, "OVERDUE");
    assert.equal(record("live", "verified", due).status, "verified on time");
    assert.equal(record("remote", "failed", due + 1).status, "OVERDUE");
    assert.equal(record("remote", "verified", due + 2).status, "verified late");
    assert.throws(() => record("worker", "arbitrary text", due));
    assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 7);
  });
}
