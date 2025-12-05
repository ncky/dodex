import fs from "fs";
import path from "path";
import { execa } from "execa";
import { DODEX_DIRNAME, GUARD_DIRNAME, NOTIFY_LOG } from "./constants.js";

export function guardPaths(workspace) {
  const guardDir = path.join(workspace, GUARD_DIRNAME);
  const gitDir = path.join(guardDir, "git");
  const notifyDir = path.join(workspace, DODEX_DIRNAME);
  const notifyLog = path.join(notifyDir, NOTIFY_LOG);
  const notifyScript = path.join(notifyDir, "turn_end.py");
  return { guardDir, gitDir, notifyDir, notifyLog, notifyScript };
}

export async function ensureGuardRepo(workspace, addLog = () => {}) {
  const { guardDir, gitDir } = guardPaths(workspace);
  await fs.promises.mkdir(guardDir, { recursive: true });
  const gitExists = fs.existsSync(path.join(guardDir, ".git"));
  if (!gitExists) {
    await execa("git", ["-C", guardDir, "init"], { stdio: "pipe" });
    await execa("git", ["-C", guardDir, "config", "core.worktree", workspace]);
    await execa("git", ["-C", guardDir, "config", "core.excludesfile", ""], {
      stdio: "pipe",
      reject: false,
    });
    await execa("git", ["-C", guardDir, "config", "user.email", "dodex@local"]);
    await execa("git", ["-C", guardDir, "config", "user.name", "Dodex"]);
    const excludePath = path.join(guardDir, ".git", "info", "exclude");
    await fs.promises.appendFile(excludePath, `${GUARD_DIRNAME}/\n`, {
      encoding: "utf8",
    });
    await execa("git", ["-C", guardDir, "add", "-A"], {
      stdio: "pipe",
      reject: false,
    });
    await execa("git", ["-C", guardDir, "commit", "-m", "init checkpoint"], {
      stdio: "pipe",
      reject: false,
    });
  }
  const excludePath = path.join(guardDir, ".git", "info", "exclude");
  let exclude = "";
  try {
    exclude = await fs.promises.readFile(excludePath, "utf8");
  } catch {
    exclude = "";
  }
  const lines = exclude
    .split(/\r?\n/)
    .filter((l) => {
      const t = l.trim();
      return t && t !== `${DODEX_DIRNAME}/`;
    });
  if (!lines.includes(`${GUARD_DIRNAME}/`)) lines.push(`${GUARD_DIRNAME}/`);
  await fs.promises.writeFile(excludePath, lines.join("\n") + "\n", "utf8");
  addLog(`guard excludes set to: ${lines.join(", ") || "(none)"}`);
  return { guardDir, gitDir };
}

export async function createCheckpoint(workspace, title, body = "", addLog = () => {}) {
  const { guardDir } = await ensureGuardRepo(workspace, addLog);
  try {
    await execa(
      "git",
      ["-C", guardDir, "add", "-f", path.join("..", DODEX_DIRNAME, NOTIFY_LOG)],
      { stdio: "pipe", reject: false },
    );
    const status = await execa(
      "git",
      ["-C", guardDir, "status", "--porcelain"],
      { stdio: "pipe", reject: false },
    );
    addLog(`guard status: ${status.stdout.trim() || "clean"}`);
    if ((status.stdout || "").trim().length === 0) return;
    await execa("git", ["-C", guardDir, "add", "-A"], { stdio: "pipe" });
    const commitMsg = title || `checkpoint ${new Date().toISOString()}`;
    const commitArgs =
      body && body.trim().length
        ? ["-C", guardDir, "commit", "-m", commitMsg, "-m", body]
        : ["-C", guardDir, "commit", "-m", commitMsg];
    const commit = await execa("git", commitArgs, {
      stdio: "pipe",
      reject: false,
    });
    addLog(`guard commit exit ${commit.exitCode}: ${commitMsg}`);
  } catch (err) {
    addLog(`guard checkpoint failed: ${err.message}`);
  }
}
