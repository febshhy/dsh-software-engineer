import { cpSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Tests compile the standalone orchestrator below dist-test; keep its assets local.
const source = new URL("../../packages/dsh-software-engineer/", import.meta.url);
const target = new URL("../../dist-test/packages/dsh-software-engineer/", import.meta.url);
mkdirSync(target, { recursive: true });
for (const name of ["prompts", "skills"] as const) {
  cpSync(fileURLToPath(new URL(name, source)), fileURLToPath(new URL(name, target)), {
    recursive: true,
  });
}
