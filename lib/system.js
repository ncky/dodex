import fs from "fs";
import { execa } from "execa";

export async function commandExists(cmd) {
  try {
    await execa("bash", ["-lc", `command -v ${cmd}`]);
    return true;
  } catch {
    return false;
  }
}

export function hasLocalStmux(repoRoot) {
  const stmuxPath = `${repoRoot}/node_modules/.bin/stmux`;
  try {
    fs.accessSync(stmuxPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
