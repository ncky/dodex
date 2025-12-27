import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const repoRoot = path.resolve(__dirname, "..");

export const DEFAULT_IMAGE =
  process.env.DODEX_IMAGE || process.env.SAFETYDEX_IMAGE || "dodex:latest";
export function makeDefaultName() {
  const envName =
    process.env.DODEX_CONTAINER || process.env.SAFETYDEX_CONTAINER || "";
  if (envName) return envName;
  const rand = Math.random().toString(36).slice(2, 8);
  return `dodex-${rand}`;
}
export const DEFAULT_USER =
  process.env.DODEX_USER || process.env.SAFETYDEX_USER || "coder";
export const DEFAULT_PASSWORD =
  process.env.DODEX_PASSWORD || process.env.SAFETYDEX_PASSWORD || "dodex";
export const DEFAULT_PORT = Number(
  process.env.DODEX_PORT || process.env.SAFETYDEX_PORT || 4022,
);

export const MAX_LOG_LINES = 120;
export const REFRESH_MS = 90;
export const BLINK_MS = 600;
export const SSH_CONNECT_TIMEOUT = 20_000;
export const GUARD_DIRNAME = ".workspace-guard";
export const DODEX_DIRNAME = ".dodex";
export const DODEX_CONFIG = "config.json";
export const NOTIFY_LOG = "notify.log";
export const NOTIFY_SCRIPT = "turn_end.py";
export const LOG_FILE = path.join(repoRoot, "dodex.log");

export const AFK_MESSAGES = [
  "continue",
  "keep going with those next steps",
  "what are some ways we could enhance this project",
  "push this further",
  "continue working on that",
  "keep iterating on that idea",
  "try the next improvement you suggested",
  "propose a better version and apply it",
  "can you refine that result",
  "explore another approach to improve this",
  "continue working down that line",
  "check for any issues in our approach and suggest fixes for them",
  "continue",
  "continue with the next steps",
  "that sounds good we should continue along that line while looking for similar improvements and additons",
];
