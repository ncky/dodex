import fs from "fs";
import path from "path";
import { guardPaths } from "./guard.js";

export function defaultDodexConfig() {
  return {
    afk: {
      responder: {
        model: "",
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
    cfg.afk.responder.model = parsed?.afk?.responder?.model || "";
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

