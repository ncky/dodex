import fs from "fs";
import path from "path";
import { execa } from "execa";
import {
  DODEX_CONFIG,
  DODEX_DIRNAME,
  GUARD_DIRNAME,
  NOTIFY_LOG,
} from "./constants.js";

export function guardPaths(workspace) {
  const guardDir = path.join(workspace, GUARD_DIRNAME);
  const gitDir = path.join(guardDir, "git");
  const notifyDir = path.join(workspace, DODEX_DIRNAME);
  const configFile = path.join(notifyDir, DODEX_CONFIG);
  const notifyLog = path.join(notifyDir, NOTIFY_LOG);
  const notifyScript = path.join(notifyDir, "turn_end.py");
  return { guardDir, gitDir, notifyDir, configFile, notifyLog, notifyScript };
}

export async function ensureGuardRepo(workspace, addLog = () => {}, { reset = false } = {}) {
  const { guardDir, gitDir } = guardPaths(workspace);
  await fs.promises.mkdir(guardDir, { recursive: true });

  if (reset && fs.existsSync(path.join(guardDir, ".git"))) {
    addLog?.("guard reset requested; removing existing history");
    await fs.promises.rm(path.join(guardDir, ".git"), { recursive: true, force: true });
  }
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

export async function createCheckpoint(workspace, title, body = "", addLog = () => {}, { resetGuard = false } = {}) {
  const { guardDir } = await ensureGuardRepo(workspace, addLog, { reset: resetGuard });
  try {
    // Gather status and drop any entries that live inside .dodex/.
    const rawStatus = await execa(
      "git",
      ["-C", guardDir, "status", "--porcelain", "--untracked-files=all"],
      { stdio: "pipe", reject: false },
    );
    const relevant = (rawStatus.stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((line) => {
        // porcelain v1: XY<space>path (or rename "R  a -> b")
        const parts = line.replace(/\s+/g, " ").split(" ");
        const paths = parts.slice(1).filter((p) => p !== "->");
        const hasNonDodex = paths.some(
          (p) => !p.startsWith(`${DODEX_DIRNAME}/`),
        );
        return hasNonDodex;
      });

    if (!relevant.length) {
      addLog("guard skipped checkpoint: only .dodex changes (or clean)");
      return;
    }

    // Stage notify log so we keep a timeline when we do commit.
    await execa(
      "git",
      ["-C", guardDir, "add", "-f", path.join("..", DODEX_DIRNAME, NOTIFY_LOG)],
      { stdio: "pipe", reject: false },
    );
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
