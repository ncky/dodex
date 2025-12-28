import fs from "fs";
import path from "path";
import { guardPaths } from "./guard.js";

const DEFAULT_AFK_RESPONDER_MODEL = "gpt-5.2";
const DEFAULT_AFK_RESPONDER_REASONING_EFFORT = "xhigh";
const DEFAULT_AFK_RESPONDER_TIMEOUT_MS = 1200000;

export function defaultDodexConfig() {
  return {
    afk: {
      responder: {
        model: DEFAULT_AFK_RESPONDER_MODEL,
        reasoning_effort: DEFAULT_AFK_RESPONDER_REASONING_EFFORT,
        timeout_ms: DEFAULT_AFK_RESPONDER_TIMEOUT_MS,
      },
    },
  };
}

export async function ensureDodexConfig(workspace) {
  const { configFile } = guardPaths(workspace);
  await fs.promises.mkdir(path.dirname(configFile), { recursive: true });
  if (fs.existsSync(configFile)) return { configFile };
  const cfg = defaultDodexConfig();
  await fs.promises.writeFile(configFile, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { configFile };
}

export async function loadDodexConfig(workspace, addLog) {
  const { configFile } = guardPaths(workspace);
  await ensureDodexConfig(workspace);
  try {
    const raw = await fs.promises.readFile(configFile, "utf8");
    const parsed = JSON.parse(raw || "{}");
    const cfg = defaultDodexConfig();
    let changed = false;
    const parsedModel =
      typeof parsed?.afk?.responder?.model === "string"
        ? parsed.afk.responder.model.trim()
        : "";
    if (parsedModel) {
      cfg.afk.responder.model = parsedModel;
    } else {
      changed = true;
    }

    const parsedReasoningEffort =
      typeof parsed?.afk?.responder?.reasoning_effort === "string"
        ? parsed.afk.responder.reasoning_effort.trim()
        : "";
    if (parsedReasoningEffort) {
      cfg.afk.responder.reasoning_effort = parsedReasoningEffort;
    } else {
      changed = true;
    }

    const parsedTimeoutMsRaw = parsed?.afk?.responder?.timeout_ms;
    const parsedTimeoutMs = Number(parsedTimeoutMsRaw);
    if (Number.isFinite(parsedTimeoutMs) && parsedTimeoutMs > 0) {
      cfg.afk.responder.timeout_ms = Math.floor(parsedTimeoutMs);
    } else {
      changed = true;
    }

    if (changed) {
      try {
        await saveDodexConfig(workspace, cfg);
      } catch (err) {
        addLog?.(`dodex config write failed: ${err.message}`);
      }
    }
    return cfg;
  } catch (err) {
    addLog?.(`dodex config read failed: ${err.message}`);
    return defaultDodexConfig();
  }
}

export async function saveDodexConfig(workspace, config) {
  const { configFile } = guardPaths(workspace);
  await fs.promises.mkdir(path.dirname(configFile), { recursive: true });
  await fs.promises.writeFile(
    configFile,
    JSON.stringify(config || defaultDodexConfig(), null, 2) + "\n",
    "utf8",
  );
  return { configFile };
}
