import { writeFileSync } from "node:fs";
import { presetSql } from "../src/scoring/presetSql";
import { PRESETS } from "../src/scoring/presets";

const target = process.argv[2] ?? "supabase/migrations/20261213000100_scoring_presets.sql";
writeFileSync(target, presetSql(Object.values(PRESETS)));
console.log("wrote", target);
