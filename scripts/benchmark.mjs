import { readFileSync } from "node:fs";

for (const name of ["repair", "revision"]) {
  const rows = JSON.parse(readFileSync(new URL("../benchmarks/" + name + ".json", import.meta.url), "utf8"));
  console.log(name === "repair" ? "12 城初稿修复" : "8 例追加修改");
  console.table(["fresh-context", "repair-agent"].map(variant => {
    const all = rows.filter(r => r.variant === variant);
    const active = all.filter(r => !r.seed_passed);
    const sum = field => active.reduce((n, r) => n + r[field], 0);
    return {
      variant,
      passed: all.filter(r => r.passed).length + "/" + all.length,
      active: active.length,
      activePassed: active.filter(r => r.passed).length,
      meanSeconds: (sum("duration_ms") / active.length / 1000).toFixed(2),
      tokens: sum("tokens"), calls: sum("calls"), errors: sum("errors"),
      estimatedCNY: sum("yuan").toFixed(4),
    };
  }));
}
