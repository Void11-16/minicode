import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function data(path: string) {
  return JSON.parse(readFileSync(new URL("../" + path, import.meta.url), "utf8"));
}

test("历史对照两组使用相同案例，初稿通过时没有重复计费", () => {
  for (const [file, count] of [["repair", 12], ["revision", 8]] as const) {
    const rows = data("benchmarks/" + file + ".json") as {
      case_id: string; variant: string; seed_passed?: boolean; tokens: number; passed: boolean;
    }[];
    const groups = ["fresh-context", "repair-agent"].map(name => rows.filter(r => r.variant === name));
    assert.equal(rows.length, 2 * count);
    for (const group of groups) assert.equal(new Set(group.map(r => r.case_id)).size, count);
    assert.deepEqual(groups.map(group => group.filter(r => r.passed).length), file === "repair" ? [9, 10] : [6, 6]);
    for (const row of groups[0]) {
      const other = groups[1].find(r => r.case_id === row.case_id);
      assert.ok(other);
      assert.equal(row.seed_passed, other.seed_passed);
      if (row.seed_passed) assert.equal(row.tokens + other.tokens, 0);
    }
    if (file === "repair") {
      assert.deepEqual(groups.map(group => group.reduce((n,r) => n + r.tokens, 0)), [1267592, 788228]);
    }
  }
});

test("公开回放只收录精简工具元数据和时间表，保留失败样例", () => {
  const cases = data("demo/cases.json");
  assert.equal(cases.length, 4);
  let failed = 0;
  for (const c of cases) {
    assert.ok(c.tools.length > 0);
    for (const t of c.tools) {
      assert.deepEqual(Object.keys(t).sort(), ["execution", "ms", "outcome", "round", "tool"]);
      assert.match(t.tool, /^[a-z_]+$/);
    }
    for (const row of [...c.before.items, ...c.final.items]) {
      assert.deepEqual(Object.keys(row).sort(), ["end", "kind", "name", "start"]);
      assert.match(row.start, /^\d\d:\d\d$/);
    }
    assert.ok(c.final.version > c.before.version);
    if (!c.passed) failed++;
  }
  assert.equal(failed, 1);
});
