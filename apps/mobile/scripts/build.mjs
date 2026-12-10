import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.log("Skipping iPhone app build: xcodebuild is unavailable on this platform.");
  process.exit(0);
}

const root = fileURLToPath(new URL("..", import.meta.url));
const result = spawnSync("pnpm", ["run", "build:ios"], { cwd: root, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
