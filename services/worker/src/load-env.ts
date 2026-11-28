import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Load the repo-root .env for local runs. Variables already set in the shell
 * win. A missing file is fine (Docker/CI pass env directly).
 */
const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.env");
try {
  process.loadEnvFile(envPath);
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
}
