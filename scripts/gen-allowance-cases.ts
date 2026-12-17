import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderAllowanceCasesFile } from "../packages/synthesizer/src/index.js";

const out = fileURLToPath(new URL("../contracts/allowance-guard/tests/cases.json", import.meta.url));
writeFileSync(out, renderAllowanceCasesFile());
console.log(`wrote ${out}`);
