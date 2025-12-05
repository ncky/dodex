#!/usr/bin/env node

import fs from "fs";
import os from "os";
import net from "net";
import path from "path";
import { fileURLToPath } from "url";
import { setTimeout as delay } from "timers/promises";
import { randomBytes } from "crypto";
import logUpdate from "log-update";
import chalk from "chalk";
import { execa } from "execa";
import split2 from "split2";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const DEFAULT_IMAGE =
  process.env.DODEX_IMAGE || process.env.SAFETYDEX_IMAGE || "dodex:latest";
const DEFAULT_NAME =
  process.env.DODEX_CONTAINER ||
  process.env.SAFETYDEX_CONTAINER ||
  "dodex-default";
const DEFAULT_USER =
  process.env.DODEX_USER || process.env.SAFETYDEX_USER || "coder";
const DEFAULT_PASSWORD =
  process.env.DODEX_PASSWORD || process.env.SAFETYDEX_PASSWORD || "dodex";
const DEFAULT_PORT = Number(
  process.env.DODEX_PORT || process.env.SAFETYDEX_PORT || 4022,
);
const MAX_LOG_LINES = 120;
const REFRESH_MS = 90;
const BLINK_MS = 600;
const SSH_CONNECT_TIMEOUT = 20_000;
const GUARD_DIRNAME = ".workspace-guard";
const DODEX_DIRNAME = ".dodex";
const NOTIFY_LOG = "notify.log";
const NOTIFY_SCRIPT = "turn_end.py";

function hasLocalStmux() {
  const stmuxPath = path.join(repoRoot, "node_modules", ".bin", "stmux");
  try {
    fs.accessSync(stmuxPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const LOG_FILE = path.join(repoRoot, "dodex.log");
let logFileEnabled = false;
let tmuxSocketPath = null;
let codexPaneTarget = null;
let afkMode = false;
let afkStart = null;
let afkSendCount = 0;
let afkPollInterval = null;
let afkUiInterval = null;

const AFK_MESSAGES = [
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

const state = {
  steps: [
    { key: "docker", label: "Check Docker", status: "pending", detail: "" },
    { key: "image", label: "Ensure image", status: "pending", detail: "" },
    {
      key: "container",
      label: "Start container",
      status: "pending",
      detail: "",
    },
    { key: "keys", label: "Authorize SSH key", status: "pending", detail: "" },
    { key: "ssh", label: "Wait for SSH", status: "pending", detail: "" },
    { key: "codex", label: "Launch codex", status: "pending", detail: "" },
  ],
  logs: [],
  timer: null,
  startTime: Date.now(),
};

function setStep(key, status, detail = "") {
  const step = state.steps.find((s) => s.key === key);
  if (step) {
    step.status = status;
    step.detail = detail;
  }
}

function addLog(line) {
  if (!line) return;
  const lines = line.toString().split(/\r?\n/).filter(Boolean);
  for (const l of lines) {
    state.logs.push(l);
    if (logFileEnabled) {
      try {
        fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${l}\n`);
      } catch {
        /* ignore */
      }
    }
    if (state.logs.length > MAX_LOG_LINES) {
      state.logs.splice(0, state.logs.length - MAX_LOG_LINES);
    }
  }
}

async function tmuxSendMessage(message) {
  if (!tmuxSocketPath || !codexPaneTarget) {
    addLog("afk send skipped: no tmux target");
    return;
  }
  try {
    // Send literal text, then Enter.
    await execa("tmux", [
      "-S",
      tmuxSocketPath,
      "send-keys",
      "-t",
      codexPaneTarget,
      "-l",
      message,
    ]);
    await execa("tmux", [
      "-S",
      tmuxSocketPath,
      "send-keys",
      "-t",
      codexPaneTarget,
      "C-m",
    ]);
    addLog(`afk send -> ${message}`);
  } catch (err) {
    addLog(`afk send failed: ${err.message}`);
  }
}

function codexDotSpinner(startTimeMs) {
  // Based on the Codex TUI blink-dot spinner: toggles a filled/dim dot every ~600ms.
  const elapsedMs = Date.now() - startTimeMs;
  const blinkOn = Math.floor(elapsedMs / BLINK_MS) % 2 === 0;
  return blinkOn ? chalk.cyan("•") : chalk.dim("◦");
}

function formatDuration(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600)
    .toString()
    .padStart(2, "0");
  const m = Math.floor((total % 3600) / 60)
    .toString()
    .padStart(2, "0");
  const s = (total % 60).toString().padStart(2, "0");
  return `${h}:${m}:${s}`;
}

function pickAfkMessage() {
  if (!AFK_MESSAGES.length) return "continue";
  const idx = Math.floor(Math.random() * AFK_MESSAGES.length);
  return AFK_MESSAGES[idx];
}

async function updateAfkStatusLine() {
  if (!tmuxSocketPath) return;
  const elapsed = afkStart ? formatDuration(Date.now() - afkStart) : "00:00:00";
  const right = ` AFK ${afkMode ? elapsed : "OFF"} sent:${afkSendCount} `;
  try {
    await execa("tmux", [
      "-S",
      tmuxSocketPath,
      "set-option",
      "-g",
      "status-right",
      right,
    ]);
  } catch {
    /* ignore */
  }
}

function startAfkUiLoop() {
  if (afkUiInterval) return;
  afkUiInterval = setInterval(() => {
    if (afkMode) updateAfkStatusLine();
  }, 1000);
}

function stopAfkUiLoop() {
  if (afkUiInterval) clearInterval(afkUiInterval);
  afkUiInterval = null;
}

function formatStep(step) {
  const spinner = codexDotSpinner(state.startTime);
  if (step.status === "pending") return `${chalk.gray("○")} ${step.label}`;
  if (step.status === "running")
    return `${spinner} ${step.label}${step.detail ? chalk.gray(` — ${step.detail}`) : ""}`;
  if (step.status === "ok")
    return `${chalk.green("✔")} ${step.label}${step.detail ? chalk.gray(` — ${step.detail}`) : ""}`;
  if (step.status === "fail")
    return `${chalk.red("✖")} ${step.label}${step.detail ? chalk.red(` — ${step.detail}`) : ""}`;
  return `${step.label}`;
}

function render() {
  const stepText = state.steps.map(formatStep).join("\n");
  const logs = state.logs.slice(-MAX_LOG_LINES);
  const logText = logs.join("\n");

  const header =
    chalk.bold.cyan("Dodex") + chalk.gray(" · containerized codex launcher");
  const divider = chalk.gray("─".repeat(80));
  const body = `${header}\n${chalk.bold("Logs (tail)")}\n${logText || chalk.gray("…waiting for output…")}\n${divider}\n${chalk.bold("Checklist")}\n${stepText}`;
  logUpdate(body);
}

function startRenderLoop() {
  state.timer = setInterval(() => {
    render();
  }, REFRESH_MS);
}

// AFK flag is stored as a tmux user option (@dodex_afk) and polled from node.
function setAfk(on) {
  afkMode = on;
  if (on) {
    afkStart = Date.now();
    afkSendCount = 0;
    startAfkUiLoop();
  } else {
    afkStart = null;
    afkSendCount = 0;
    stopAfkUiLoop();
  }
  updateAfkStatusLine();
  setStatusColor(on);
  addLog(`afk ${on ? "ON" : "OFF"}`);
}

async function setStatusColor(on) {
  if (!tmuxSocketPath) return;
  const style = on ? "bg=yellow,fg=black" : "bg=colour240,fg=white";
  try {
    await execa("tmux", [
      "-S",
      tmuxSocketPath,
      "set-option",
      "-g",
      "status-style",
      style,
    ]);
  } catch {
    /* ignore */
  }
}

function stopRenderLoop() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  logUpdate.clear();
  logUpdate.done();
}

function summarizeMessage(msg) {
  if (!msg) return "codex turn complete";
  const clean = msg.replace(/\s+/g, " ").trim();
  if (!clean) return "codex turn complete";
  return clean.length > 72 ? `${clean.slice(0, 69)}…` : clean;
}

function splitMessage(msg) {
  if (!msg) return { title: "codex turn complete", body: "" };
  const lines = msg.split(/\r?\n/);
  const title = (lines[0] || "").trim() || "codex turn complete";
  const body = lines.slice(1).join("\n").trim();
  return { title, body };
}

// AFK popup removed; status bar color/right text indicate AFK.

function shellQuote(arg) {
  if (arg === undefined || arg === null) return "";
  if (/^[A-Za-z0-9._-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function parseArgs(argv) {
  const opts = {
    image: DEFAULT_IMAGE,
    name: DEFAULT_NAME,
    port: null,
    keep: false,
    dryRun: false,
    skipBuild: false,
    forceRebuild: false,
    editDockerfile: false,
    guard: true,
    logFile: false,
    wrap: process.env.DODEX_WRAP || process.env.SAFETYDEX_WRAP || "tmux",
    help: false,
  };
  const codexArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--sd-image" && argv[i + 1]) {
      opts.image = argv[++i];
      continue;
    }
    if (arg.startsWith("--sd-image=")) {
      opts.image = arg.split("=")[1];
      continue;
    }
    if (arg === "--sd-name" && argv[i + 1]) {
      opts.name = argv[++i];
      continue;
    }
    if (arg.startsWith("--sd-name=")) {
      opts.name = arg.split("=")[1];
      continue;
    }
    if (arg === "--sd-port" && argv[i + 1]) {
      opts.port = Number(argv[++i]);
      continue;
    }
    if (arg.startsWith("--sd-port=")) {
      opts.port = Number(arg.split("=")[1]);
      continue;
    }
    if (arg === "--sd-keep") {
      opts.keep = true;
      continue;
    }
    if (arg === "--sd-dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (arg === "--sd-no-build") {
      opts.skipBuild = true;
      continue;
    }
    if (arg === "--sd-rebuild") {
      opts.forceRebuild = true;
      continue;
    }
    if (arg === "--sd-edit") {
      opts.editDockerfile = true;
      continue;
    }
    if (arg === "--sd-no-guard") {
      opts.guard = false;
      continue;
    }
    if (arg === "--sd-log") {
      opts.logFile = true;
      continue;
    }
    if (arg === "--sd-wrap" && argv[i + 1]) {
      opts.wrap = argv[++i];
      continue;
    }
    if (arg.startsWith("--sd-wrap=")) {
      opts.wrap = arg.split("=")[1];
      continue;
    }
    if (arg === "-h" || arg === "--help" || arg === "--sd-help") {
      opts.help = true;
      continue;
    }
    codexArgs.push(arg);
  }

  return { opts, codexArgs };
}

function printHelp() {
  const help = `
Usage: dodex [codex args...]

Runs codex inside an isolated Ubuntu container. All non --sd-* flags are forwarded to codex.

Options:
  --sd-image <name>   Docker image to use (default: ${DEFAULT_IMAGE})
  --sd-name <name>    Container name (default: ${DEFAULT_NAME})
  --sd-port <port>    Host SSH port to bind (default: ${DEFAULT_PORT})
  --sd-rebuild        Force docker build for the image before run
  --sd-edit           Open the Dockerfile in your \$EDITOR and exit
  --sd-no-guard       Disable workspace guard auto-checkpoints
  --sd-log            Enable writing session logs to dodex.log (default: off)
  --sd-wrap <mode>    Wrap session with tmux|stmux|none|auto (default: tmux)
  --sd-keep           Leave container running after exit
  --sd-dry-run        Show planned actions without starting anything
  --sd-no-build       Skip image build even if missing
  --sd-help, -h       Show this help

Examples:
  dodex --yolo --search
  dodex --sd-image my/custom:tag -- --help   (pass --help through)
`;
  process.stdout.write(help);
}

async function commandExists(cmd) {
  try {
    await execa("bash", ["-lc", `command -v ${cmd}`]);
    return true;
  } catch {
    return false;
  }
}

async function ensureDocker() {
  setStep("docker", "running", "pinging daemon");
  try {
    await execa("docker", ["version"], { stdio: "pipe" });
    setStep("docker", "ok");
  } catch (err) {
    setStep("docker", "fail", "docker unavailable");
    throw new Error(
      "Docker is not available. Please install/enable Docker first.",
    );
  }
}

async function openDockerfileInEditor() {
  const editor = process.env.EDITOR || process.env.VISUAL || "nano";
  const filePath = path.join(repoRoot, "Dockerfile");
  const proc = execa(editor, [filePath], { stdio: "inherit" });
  await proc;
}

function guardPaths(workspace) {
  const guardDir = path.join(workspace, GUARD_DIRNAME);
  const gitDir = path.join(guardDir, "git");
  const notifyDir = path.join(workspace, DODEX_DIRNAME);
  const notifyLog = path.join(notifyDir, NOTIFY_LOG);
  const notifyScript = path.join(notifyDir, NOTIFY_SCRIPT);
  return { guardDir, gitDir, notifyDir, notifyLog, notifyScript };
}

async function ensureGuardRepo(workspace) {
  const { guardDir, gitDir } = guardPaths(workspace);
  await fs.promises.mkdir(guardDir, { recursive: true });
  const gitExists = fs.existsSync(path.join(guardDir, ".git"));
  if (!gitExists) {
    await execa("git", ["-C", guardDir, "init"], { stdio: "pipe" });
    await execa("git", ["-C", guardDir, "config", "core.worktree", workspace]);
    // Avoid host/global excludes interfering with guard tracking.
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
    // initial baseline commit
    await execa("git", ["-C", guardDir, "add", "-A"], {
      stdio: "pipe",
      reject: false,
    });
    await execa("git", ["-C", guardDir, "commit", "-m", "init checkpoint"], {
      stdio: "pipe",
      reject: false,
    });
  }
  // Ensure we do NOT ignore .dodex (so notify log changes are tracked).
  const excludePath = path.join(guardDir, ".git", "info", "exclude");
  let exclude = "";
  try {
    exclude = await fs.promises.readFile(excludePath, "utf8");
  } catch {
    exclude = "";
  }
  const lines = exclude.split(/\r?\n/).filter((l) => {
    const t = l.trim();
    return t && t !== `${DODEX_DIRNAME}/`;
  });
  if (!lines.includes(`${GUARD_DIRNAME}/`)) lines.push(`${GUARD_DIRNAME}/`);
  await fs.promises.writeFile(excludePath, lines.join("\n") + "\n", "utf8");
  addLog(`guard excludes set to: ${lines.join(", ") || "(none)"}`);
  return { guardDir, gitDir };
}

async function createCheckpoint(workspace, title, body = "") {
  const { guardDir } = await ensureGuardRepo(workspace);
  try {
    // Force-add notify log even if globally ignored.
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

async function ensureNotifyArtifacts(workspace) {
  const { notifyDir, notifyLog, notifyScript } = guardPaths(workspace);
  await fs.promises.mkdir(notifyDir, { recursive: true });
  // Always rewrite to keep permissions/contents correct.
  const script = `#!/usr/bin/env python3
import json, sys, pathlib

LOG_PATH = pathlib.Path("/workspace/${DODEX_DIRNAME}/${NOTIFY_LOG}")

def parse_payload():
    # Prefer last argv (Codex appends JSON as the final arg), but also allow stdin piping.
    raw = sys.argv[-1] if len(sys.argv) >= 2 else sys.stdin.read()
    raw = (raw or "").strip()

    # Tolerate prefixes like +{...}
    if raw.startswith("+"):
        raw = raw[1:].lstrip()

    return json.loads(raw)

def main():
    try:
        payload = parse_payload()
    except Exception:
        return

    event_type = payload.get("type") or "agent-turn-complete"
    if event_type != "agent-turn-complete":
        return

    # Accept both shapes: Codex payload and your condensed log payload.
    msg = (
        payload.get("last-assistant-message")
        or payload.get("last_assistant_message")
        or payload.get("last")
        or payload.get("summary")
        or ""
    )

    out = {"type": "agent-turn-complete", "last-assistant-message": msg}
    line = json.dumps(out, ensure_ascii=False)

    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(line + "\\n")


if __name__ == "__main__":
    main()
  `;

  await fs.promises.writeFile(notifyScript, script, {
    encoding: "utf8",
    mode: 0o755,
  });
  await fs.promises.writeFile(notifyLog, "", { flag: "a" }); // touch
  return { notifyLog, notifyScript };
}

async function prepareCodexConfig({ workspace }) {
  const hostCodex = path.join(os.homedir(), ".codex");
  const tmpCodex = fs.mkdtempSync(path.join(os.tmpdir(), "dodex-codex-"));

  // Copy host codex dir if it exists
  if (fs.existsSync(hostCodex)) {
    await fs.promises.cp(hostCodex, tmpCodex, {
      recursive: true,
      errorOnExist: false,
    });
  }

  const configFile = path.join(tmpCodex, "config.toml");
  await fs.promises.mkdir(path.dirname(configFile), { recursive: true });
  if (!fs.existsSync(configFile)) {
    await fs.promises.writeFile(configFile, "", "utf8");
  }

  const current = await fs.promises.readFile(configFile, "utf8");
  const targetLine = `notify=["python3", "/workspace/${DODEX_DIRNAME}/${NOTIFY_SCRIPT}"]`;
  const trustedBlock = `[projects."/workspace"]\ntrust_level = "trusted"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n`;
  const tuiBlock = `[tui]\nnotifications = true\n`;

  const filtered = current
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      return (
        !t.startsWith("notify =") &&
        !t.includes("# dodex auto-notify") &&
        !t.includes("/workspace/.dodex/notify.sh")
      );
    })
    .join("\n")
    .trimEnd();

  const parts = [filtered];
  if (!filtered.includes(targetLine)) {
    parts.push("\n", "# dodex auto-notify", targetLine);
  }
  if (!filtered.includes('[projects."/workspace"]')) {
    parts.push("", trustedBlock.trim());
  }
  if (
    !/^\[tui\]/m.test(filtered) ||
    !/^\s*notifications\s*=\s*true/m.test(filtered)
  ) {
    parts.push("", tuiBlock.trim());
  }
  parts.push("");
  await fs.promises.writeFile(
    configFile,
    parts.filter(Boolean).join("\n"),
    "utf8",
  );

  const cleanup = () => {
    try {
      fs.rmSync(tmpCodex, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };

  return { codexDir: tmpCodex, cleanup };
}

async function startNotifyWatcher(workspace, onTurnComplete) {
  const { notifyLog } = guardPaths(workspace);
  let offset = 0;
  let active = true;
  addLog(`notify watcher started for ${notifyLog}`);

  // Ensure file exists
  await fs.promises.mkdir(path.dirname(notifyLog), { recursive: true });
  if (!fs.existsSync(notifyLog)) {
    await fs.promises.writeFile(notifyLog, "", "utf8");
  }

  async function readNew(reason = "tail") {
    const stat = await fs.promises.stat(notifyLog).catch(() => null);
    if (!stat) return;
    if (stat.size < offset) offset = 0;
    if (stat.size === offset) return;
    const fd = await fs.promises.open(notifyLog, "r");
    const buf = Buffer.alloc(stat.size - offset);
    await fd.read(buf, 0, buf.length, offset);
    await fd.close();
    offset = stat.size;
    const lines = buf.toString("utf8").split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const evt = JSON.parse(line);
        if (evt.type === "agent-turn-complete") {
          const last =
            evt["last-assistant-message"] ||
            evt["last_assistant_message"] ||
            "";
          const { title, body } = splitMessage(last);
          addLog(`notify (${reason}): ${title}`);
          onTurnComplete(title, body);
          readAfkFlagOnce().then((flag) => {
            if (flag) {
              tmuxSendMessage(pickAfkMessage())
                .then(() => {
                  afkSendCount += 1;
                  updateAfkStatusLine();
                })
                .catch(() => {});
            }
          });
        }
      } catch (err) {
        addLog(`notify parse error: ${err.message}`);
      }
    }
  }

  const watcher = fs.watch(notifyLog, () => {
    readNew("watch").catch((err) =>
      addLog(`notify watch error: ${err.message}`),
    );
  });

  // Also poll every second in case of missed events
  const interval = setInterval(() => {
    readNew("poll").catch((err) => addLog(`notify poll error: ${err.message}`));
  }, 1000);

  return () => {
    active = false;
    watcher.close();
    clearInterval(interval);
  };
}

function quoteForStmux(cmd) {
  return `"${cmd.replace(/(["\\])/g, "\\$1")}"`;
}

async function captureCodexPaneTarget(socketPath, sessionName) {
  try {
    const out = await execa("tmux", [
      "-S",
      socketPath,
      "display-message",
      "-p",
      "#{session_name}:#{window_index}.#{pane_index}",
    ]);
    codexPaneTarget = out.stdout.trim();
    addLog(`codex pane: ${codexPaneTarget}`);
  } catch (err) {
    addLog(`codex pane capture failed: ${err.message}`);
  }
}

async function readAfkFlagOnce() {
  if (!tmuxSocketPath) return afkMode;
  try {
    const res = await execa("tmux", [
      "-S",
      tmuxSocketPath,
      "show-options",
      "-gqv",
      "@dodex_afk",
    ]);
    const flag = res.stdout.trim() === "on";
    if (flag !== afkMode) setAfk(flag);
    return flag;
  } catch {
    return afkMode;
  }
}

function startAfkPoller() {
  if (afkPollInterval) return;
  afkPollInterval = setInterval(() => {
    readAfkFlagOnce().catch(() => {});
  }, 1000);
}

function stopAfkPoller() {
  if (afkPollInterval) clearInterval(afkPollInterval);
  afkPollInterval = null;
}

async function runWithTmux({
  sshPort,
  keyPath,
  user,
  codexArgs,
  containerName,
  workspace,
}) {
  const remoteCmd = buildRemoteCodexCommand(codexArgs);
  const sshCmd = [
    "ssh",
    ...sshCommonArgs(sshPort, keyPath),
    "-tt",
    `${user}@127.0.0.1`,
    singleQuote(remoteCmd),
  ].join(" ");

  const { guardDir } = guardPaths(workspace);
  const gitDir = path.join(guardDir, ".git");
  const lazygitAvailable =
    (await commandExists("lazygit")) ||
    fs.existsSync(path.join(repoRoot, "node_modules", ".bin", "lazygit"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dodex-tmux-"));

  const lazygitScript = path.join(tmpDir, "lazygit.sh");
  fs.writeFileSync(
    lazygitScript,
    lazygitAvailable
      ? `#!/usr/bin/env bash\nset -e\nexport GIT_DIR=${gitDir}\nexport GIT_WORK_TREE=${workspace}\nexec lazygit\n`
      : `#!/usr/bin/env bash\nset -e\necho "lazygit not found on host; install to enable guard UI"\nread -p "Press enter to close"\n`,
    { mode: 0o755 },
  );

  const portsScript = path.join(tmpDir, "ports.sh");
  const portsScriptContent = String.raw`#!/usr/bin/env bash
set -euo pipefail
SSH_OPTS=(-p ${sshPort} -i ${keyPath} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o GlobalKnownHostsFile=/dev/null -o LogLevel=ERROR -o IdentitiesOnly=yes -o ConnectTimeout=20)
HOST=127.0.0.1
USER=${user}

while true; do
  clear
  echo "dodex port/tunnel helper (container: ${containerName})"
  echo "Fetching listening ports..." >&2
  mapfile -t LINES < <(ssh "\${SSH_OPTS[@]}" "\${USER}@\${HOST}" "ss -lntup 2>/dev/null || netstat -lntup 2>/dev/null" | tail -n +2 || true)
  if [ "\${#LINES[@]}" -eq 0 ] || { [ "\${#LINES[@]}" -eq 1 ] && [ -z "\${LINES[0]}" ]; }; then
    echo "No listening TCP ports found."
    read -p "Press Enter to refresh or q to quit: " ans
    [ "\${ans:-}" = "q" ] && exit 0
    continue
  fi
  echo
  printf "%-4s %-8s %-30s %-30s\\n" "#" "Proto" "Local" "Process"
  PORTS=()
  PROCS=()
  i=1
  for line in "\${LINES[@]}"; do
    proto=$(echo "$line" | awk '{print $1}')
    local=$(echo "$line" | awk '{print $4}')
    proc=$(echo "$line" | awk '{print $NF}')
    port=\${local##*:}
    PORTS+=("$port")
    PROCS+=("$proc")
    printf "%-4s %-8s %-30s %-30s\\n" "$i" "$proto" "$local" "$proc"
    i=$((i+1))
  done
  echo
  read -p "Select # to tunnel (empty to refresh, q to quit): " sel
  [ -z "\${sel:-}" ] && continue
  [ "\${sel}" = "q" ] && exit 0
  if ! [[ "$sel" =~ ^[0-9]+$ ]] || [ "$sel" -lt 1 ] || [ "$sel" -gt \${#PORTS[@]} ]; then
    echo "Invalid selection"; sleep 1; continue
  fi
  idx=$((sel-1))
  rport=\${PORTS[$idx]}
  proc=\${PROCS[$idx]}
  read -p "Local port to bind (default \${rport}): " lport
  lport=\${lport:-$rport}
  echo "Starting tunnel: localhost:\${lport} -> \${HOST}:\${rport} (\${proc})"
  ssh "\${SSH_OPTS[@]}" -N -L \${lport}:127.0.0.1:\${rport} \${USER}@\${HOST} >/dev/null 2>&1 &
  tp=$!
  echo "Tunnel PID $tp. Ctrl+C to stop this helper; tunnel stays until killed (kill $tp)."
  read -p "Press Enter to refresh list" _
done
`;
  const portsScriptFixed = portsScriptContent.replace(/\\\${/g, "${");
  fs.writeFileSync(portsScript, portsScriptFixed, { mode: 0o755 });

  const logsScript = path.join(tmpDir, "logs.sh");
  fs.writeFileSync(
    logsScript,
    `#!/usr/bin/env bash\nexec docker logs -f ${containerName}\n`,
    { mode: 0o755 },
  );

  const helpScript = path.join(tmpDir, "help.sh");
  fs.writeFileSync(
    helpScript,
    `#!/usr/bin/env bash\ncat <<'EOF'\ndodex tmux controls:\n  Ctrl-g: workspace guard to avoid ever losing data, automatically checkpoints every agent turn\n  Ctrl-p: ports tunneling helper\n  Ctrl-l: container logs\n  Ctrl-s: ssh into dev container (session: dodex) type 'exit' to close\n  Ctrl-h: this help\n  Ctrl-a: toggle AFK (status bar shows timer & sent count)\n  Ctrl-q: quit session\n\nStatus bar:\n  Grey = normal, Yellow = AFK on\n  Right side shows: AFK <hh:mm:ss/off> sent:<count>\n\nAFK mode:\n  - Host tmux user option @dodex_afk tracks AFK state\n  - When AFK is ON, each Codex turn auto-sends a random nudge (sent counter)\n  - Toggle via Ctrl-a or by setting @dodex_afk\n\nGuard checkpoints (default on):\n  - On each Codex turn complete, workspace snapshot saved to ./.workspace-guard\n  - See changes via Ctrl-g (lazygit)\n\nPorts helper:\n  - Ctrl-p lists container ports and opens SSH tunnels\n\nLogs:\n  - Ctrl-l tails docker logs for the running container\n\nPress enter to close\nEOF\nread\n`,
    { mode: 0o755 },
  );

  const sshTmuxScript = path.join(tmpDir, "ssh-tmux.sh");
  const sshTmuxContent = [
    "#!/usr/bin/env bash",
    "set -e",
    `SSH_OPTS=(-p ${sshPort} -i ${keyPath} -tt -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o GlobalKnownHostsFile=/dev/null -o LogLevel=ERROR -o IdentitiesOnly=yes -o ConnectTimeout=20)`,
    "HOST=127.0.0.1",
    `USER=${user}`,
    'exec ssh "${SSH_OPTS[@]}" "${USER}@${HOST}" "tmux has-session -t dodex 2>/dev/null && tmux attach-session -t dodex || ( tmux new-session -d -s dodex; tmux set-option -t dodex status off; tmux bind-key -n C-q detach-client; tmux send-keys -t dodex:0 \\"alias exit=\'tmux detach\' && cd /workspace && clear\\" C-m; tmux attach-session -t dodex )"',
  ].join("\n");

  fs.writeFileSync(sshTmuxScript, sshTmuxContent, { mode: 0o755 });

  const confPath = path.join(tmpDir, "tmux.conf");
  let supportsPopup = false;
  try {
    const verOut = await execa("tmux", ["-V"]);
    const m = verOut.stdout.match(/tmux\\s+(\\d+)\\.(\\d+)/);
    if (m) {
      const major = Number(m[1]);
      const minor = Number(m[2]);
      supportsPopup = major > 3 || (major === 3 && minor >= 2);
    }
  } catch {
    supportsPopup = false;
  }
  const closePopupScript = path.join(tmpDir, "close-popups.sh");
  fs.writeFileSync(
    closePopupScript,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      // If any popup panes exist, kill them; otherwise kill the session.
      'if tmux list-panes -F "#{pane_in_popup}" 2>/dev/null | grep -q "1"; then',
      "  tmux list-panes -F \"#{pane_id} #{pane_in_popup}\" 2>/dev/null | awk '$2==1{print $1}' | xargs -r -n1 tmux kill-pane -t",
      "else",
      "  tmux kill-session",
      "fi",
    ].join("\n"),
    { mode: 0o755 },
  );

  const status = [
    "set -g status on",
    'set -g status-right ""',
    "set -g status-interval 5",
    "set -g status-left-length 80",
    "set -g status-right-length 80",
    "set -g status-style bg=colour240,fg=white",
    "set -g @dodex_afk off",
    'set -g status-left " dodex CTRL | G:guard P:ports L:logs S:ssh H:help A:afk Q:quit"',
  ].join("\n");

  const binds = [
    `bind-key -n C-g display-popup -E -w 90% -h 85% "bash ${lazygitScript}"`,
    `bind-key -n C-p display-popup -E -w 90% -h 85% "bash ${portsScript}"`,
    `bind-key -n C-l display-popup -E -w 90% -h 85% "bash ${logsScript}"`,
    `bind-key -n C-s display-popup -E -w 90% -h 85% "bash ${sshTmuxScript}"`,
    `bind-key -n C-h display-popup -E -w 90% -h 85% "bash ${helpScript}"`,
    // Ctrl-a: toggle AFK mode via tmux user option @dodex_afk.
    `bind-key -n C-a run-shell "if [ \\\"$(tmux show-options -gqv @dodex_afk)\\\" = \\\"on\\\" ]; then tmux set -gu @dodex_afk; tmux display-message 'AFK OFF'; else tmux set -g @dodex_afk on; tmux display-message 'AFK ON'; fi"`,
    // Ctrl-q: close any popup; if none are open, quit the session.
    `bind-key -n C-q run-shell "bash ${closePopupScript}"`,
    // Escape: close popup; otherwise pass through.
    "bind-key -n Escape if -F '#{pane_in_popup}' 'kill-pane' 'send-keys Escape'",
    // Inside popup key-table, ensure close shortcuts always work.
    "bind-key -T popup C-q kill-pane",
    "bind-key -T popup Escape kill-pane",
  ].join("\n");

  const conf = `set -g mouse on\nset -g escape-time 0\n${status}\n${binds}\n`;
  fs.writeFileSync(confPath, conf, "utf8");

  const sessionName = `dodex-${Date.now()}`;
  const socketPath = path.join(tmpDir, "tmux.sock");
  tmuxSocketPath = socketPath;
  startAfkPoller();
  updateAfkStatusLine();
  setStatusColor(false);
  try {
    const tmuxProc = execa(
      "tmux",
      [
        "-S",
        socketPath,
        "-f",
        confPath,
        "new-session",
        "-s",
        sessionName,
        sshCmd,
      ],
      { stdio: "inherit" },
    );
    tmuxProc.on("exit", () => {
      stopAfkPoller();
      stopAfkUiLoop();
      tmuxSocketPath = null;
      codexPaneTarget = null;
      afkMode = false;
    });
    // Give tmux a moment, then capture Codex pane target.
    setTimeout(() => {
      captureCodexPaneTarget(socketPath, sessionName).catch(() => {});
    }, 500);
    await tmuxProc;
  } finally {
    stopAfkPoller();
    stopAfkUiLoop();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

async function runWithStmux({
  sshPort,
  keyPath,
  user,
  codexArgs,
  containerName,
  workspace,
}) {
  const remoteCmd = buildRemoteCodexCommand(codexArgs);
  const sshCmd = [
    "ssh",
    ...sshCommonArgs(sshPort, keyPath),
    "-tt",
    `${user}@127.0.0.1`,
    singleQuote(remoteCmd),
  ].join(" ");

  const { guardDir } = guardPaths(workspace);
  const gitDir = path.join(guardDir, ".git");
  const lazygitAvailable =
    (await commandExists("lazygit")) ||
    fs.existsSync(path.join(repoRoot, "node_modules", ".bin", "lazygit"));
  const lazygitCmd = lazygitAvailable
    ? `GIT_DIR=${gitDir} GIT_WORK_TREE=${workspace} lazygit`
    : `bash -lc 'echo "lazygit not found on host; install to enable guard UI"; read -p "Press enter to close"'`;

  const portsCmd = `bash -lc 'while true; do clear; date; echo ""; echo "Ports for ${containerName}"; docker port ${containerName} || true; echo ""; echo "Containers:"; docker ps --filter name=${containerName}; echo ""; echo "Ctrl+C to close pane"; sleep 3; done'`;

  const spec = `[ [ -s 2/3 ${quoteForStmux(sshCmd)} .. [ ${quoteForStmux(lazygitCmd)} : ${quoteForStmux(portsCmd)} ] ] ]`;
  const stmuxBin = path.join(repoRoot, "node_modules", ".bin", "stmux");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dodex-stmux-"));
  const specPath = path.join(tmpDir, "spec.stmux");
  fs.writeFileSync(specPath, spec, "utf8");
  try {
    await execa(stmuxBin, ["-f", specPath], { stdio: "inherit" });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
async function ensureImage(imageName, { skipBuild, forceRebuild }) {
  setStep("image", "running", imageName);
  const inspect = await execa(
    "bash",
    ["-lc", `docker image inspect ${shellQuote(imageName)} >/dev/null 2>&1`],
    { reject: false },
  );
  if (inspect.exitCode === 0 && !forceRebuild) {
    setStep("image", "ok", "found locally");
    return;
  }
  if (skipBuild) {
    setStep("image", "fail", "missing");
    throw new Error(`Image ${imageName} not found and --sd-no-build set.`);
  }
  addLog(`${forceRebuild ? "Rebuilding" : "Building"} image ${imageName} ...`);
  const build = execa("docker", ["build", "-t", imageName, "."], {
    cwd: repoRoot,
  });
  build.stdout?.on("data", addLog);
  build.stderr?.on("data", addLog);
  await build;
  setStep("image", "ok", forceRebuild ? "rebuilt" : "built");
}

async function waitForContainer(name, timeoutMs = 20000) {
  const start = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const res = await execa(
      "bash",
      [
        "-lc",
        `docker inspect -f '{{.State.Running}}' ${shellQuote(name)} 2>/dev/null`,
      ],
      { reject: false },
    );
    if (res.exitCode === 0 && res.stdout.trim() === "true") return;
    if (Date.now() - start > timeoutMs)
      throw new Error("Container did not reach running state");
    await delay(300);
  }
}

async function findOpenPort(preferred = DEFAULT_PORT, maxAttempts = 20) {
  for (let offset = 0; offset < maxAttempts; offset += 1) {
    const candidate = preferred + offset;
    const available = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.unref();
      srv.on("error", () => resolve(false));
      srv.listen(candidate, "127.0.0.1", () => {
        srv.close(() => resolve(true));
      });
    });
    if (available) return candidate;
  }
  throw new Error("Unable to find an open port for SSH");
}

async function startContainer(opts) {
  const {
    name,
    image,
    sshPort,
    workspace,
    codexDir,
    user,
    password,
    hostUid,
    hostGid,
    extraMounts = [],
  } = opts;

  setStep("container", "running", `${name} @ ${sshPort}`);

  // Remove any stale container with the same name.
  await execa("bash", [
    "-lc",
    `docker rm -f ${shellQuote(name)} >/dev/null 2>&1 || true`,
  ]);

  const args = [
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "--hostname",
    "dodex",
    "--init",
    "-p",
    `${sshPort}:22`,
    "-v",
    `${workspace}:/workspace`,
    "-v",
    `${codexDir}:/home/${user}/.codex`,
    "-e",
    `HOST_UID=${hostUid}`,
    "-e",
    `HOST_GID=${hostGid}`,
    "-e",
    `CONTAINER_USER=${user}`,
    "-e",
    `CONTAINER_PASSWORD=${password}`,
    "-e",
    "WORKDIR=/workspace",
    image,
  ];

  for (const m of extraMounts) {
    args.splice(args.length - 1, 0, "-v", m);
  }

  const run = execa("docker", args);
  run.stdout?.on("data", addLog);
  run.stderr?.on("data", addLog);
  const { stdout } = await run;
  const containerId = stdout.trim();

  await waitForContainer(name);
  setStep("container", "ok", containerId.slice(0, 12));
  return containerId;
}

async function pickHostKey() {
  const candidates = [
    path.join(os.homedir(), ".ssh", "id_ed25519"),
    path.join(os.homedir(), ".ssh", "id_rsa"),
  ];

  for (const key of candidates) {
    if (fs.existsSync(key) && fs.existsSync(`${key}.pub`)) {
      const publicKey = fs.readFileSync(`${key}.pub`, "utf8").trim();
      return { privateKey: key, publicKey, generated: false, cleanup: null };
    }
  }

  if (!(await commandExists("ssh-keygen"))) {
    throw new Error(
      "No SSH key found and ssh-keygen is not available to create one.",
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dodex-key-"));
  const keyPath = path.join(tmpDir, "id_ed25519");
  const comment = `dodex-${randomBytes(4).toString("hex")}`;
  await execa(
    "ssh-keygen",
    ["-t", "ed25519", "-N", "", "-C", comment, "-f", keyPath],
    { stdio: "ignore" },
  );
  const publicKey = fs.readFileSync(`${keyPath}.pub`, "utf8").trim();
  const cleanup = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (err) {
      addLog(`warn: failed to remove temp key ${tmpDir}: ${err.message}`);
    }
  };
  return { privateKey: keyPath, publicKey, generated: true, cleanup };
}

async function injectAuthorizedKey(
  containerName,
  user,
  publicKey,
  hostUid,
  hostGid,
) {
  const authTemp = path.join(os.tmpdir(), `dodex-auth-${Date.now()}.txt`);
  fs.writeFileSync(authTemp, `${publicKey}\n`, "utf8");

  await execa("docker", [
    "exec",
    containerName,
    "bash",
    "-lc",
    `mkdir -p /home/${shellQuote(user)}/.ssh`,
  ]);
  await execa("docker", [
    "cp",
    authTemp,
    `${containerName}:/home/${user}/.ssh/authorized_keys`,
  ]);
  await execa("docker", [
    "exec",
    containerName,
    "bash",
    "-lc",
    `chown -R ${hostUid}:${hostGid} /home/${shellQuote(user)}/.ssh && chmod 700 /home/${shellQuote(user)}/.ssh && chmod 600 /home/${shellQuote(user)}/.ssh/authorized_keys`,
  ]);
  fs.rmSync(authTemp, { force: true });
}

async function waitForSshPort(port, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1");
      socket.on("connect", () => {
        socket.end();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    if (ok) return;
    await delay(300);
  }
  throw new Error("Timed out waiting for SSH to become ready");
}

function sshCommonArgs(sshPort, keyPath) {
  return [
    "-p",
    String(sshPort),
    "-i",
    keyPath,
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "LogLevel=ERROR",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    `ConnectTimeout=${Math.ceil(SSH_CONNECT_TIMEOUT / 1000)}`,
  ];
}

function buildRemoteCodexCommand(codexArgs) {
  const defaultFlags = [
    "--yolo",
    "--search",
    "-c",
    'notify=["python3","/workspace/.dodex/turn_end.py"]',
  ];
  const mergedArgs = [...defaultFlags, ...codexArgs];
  const codexCmd = mergedArgs.length
    ? `codex ${mergedArgs.map(shellQuote).join(" ")}`
    : "codex";
  return `cd /workspace && ${codexCmd}`;
}

function singleQuote(str) {
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

function tailLogs(containerName) {
  const proc = execa("docker", ["logs", "-f", "--tail", "50", containerName]);
  proc.stdout?.on("data", addLog);
  proc.stderr?.on("data", addLog);
  return proc;
}

async function verifySsh({ user, sshPort, keyPath }) {
  const baseArgs = [
    ...sshCommonArgs(sshPort, keyPath),
    "-o",
    "BatchMode=yes",
    `${user}@127.0.0.1`,
    "true",
  ];

  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const res = await execa("ssh", baseArgs, { stdio: "pipe", reject: false });
    if (res.exitCode === 0) return;
    lastErr =
      res.stderr || res.stdout || `ssh auth failed (attempt ${attempt})`;
    addLog(lastErr);
    await delay(350);
  }
  throw new Error(
    `SSH authentication failed after retries. Last error: ${lastErr}`,
  );
}

async function ensureCodexBinary(containerName) {
  const res = await execa(
    "docker",
    ["exec", containerName, "bash", "-lc", "command -v codex >/dev/null 2>&1"],
    { reject: false },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      "codex binary not found inside container. Install codex in the sandbox first.",
    );
  }
}

async function launchCodex({ user, sshPort, keyPath, codexArgs }) {
  const remote = buildRemoteCodexCommand(codexArgs);
  const args = [
    ...sshCommonArgs(sshPort, keyPath),
    "-tt",
    `${user}@127.0.0.1`,
    remote,
  ];
  await execa("ssh", args, { stdio: "inherit" });
}

async function stopContainer(name) {
  await execa(
    "bash",
    ["-lc", `docker stop ${shellQuote(name)} >/dev/null 2>&1 || true`],
    { reject: false },
  );
}

async function main() {
  const { opts, codexArgs } = parseArgs(process.argv.slice(2));
  logFileEnabled = opts.logFile;
  if (opts.help) {
    printHelp();
    return;
  }

  const workspace = path.resolve(process.cwd());
  const codexDir = path.join(os.homedir(), ".codex");
  fs.mkdirSync(codexDir, { recursive: true });

  if (opts.editDockerfile) {
    await openDockerfileInEditor();
    return;
  }

  const hostUid =
    typeof process.getuid === "function" ? process.getuid() : 1000;
  const hostGid =
    typeof process.getgid === "function" ? process.getgid() : 1000;
  const sshPort = opts.port || (await findOpenPort(DEFAULT_PORT));
  const containerName = opts.name || DEFAULT_NAME;
  const image = opts.image || DEFAULT_IMAGE;

  if (opts.dryRun) {
    console.log("Dry run — nothing started.");
    console.log(`Image: ${image}`);
    console.log(`Container: ${containerName}`);
    console.log(`Workspace: ${workspace}`);
    console.log(`SSH port: ${sshPort}`);
    console.log(`Codex args: ${codexArgs.join(" ") || "(none)"}`);
    return;
  }

  const cleanups = [];
  let logTail;
  let stopNotify = null;
  const maskDir = fs.mkdtempSync(path.join(os.tmpdir(), "dodex-mask-"));
  cleanups.push(() => {
    try {
      fs.rmSync(maskDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const handleExit = async (signal) => {
    stopRenderLoop();
    if (logTail) logTail.kill("SIGTERM");
    if (stopNotify) stopNotify();
    await stopContainer(containerName);
    cleanups.forEach((fn) => fn && fn());
    if (signal) process.exit(1);
  };

  process.on("SIGINT", () => handleExit("SIGINT"));
  process.on("SIGTERM", () => handleExit("SIGTERM"));

  startRenderLoop();

  try {
    await ensureDocker();
    await ensureImage(image, {
      skipBuild: opts.skipBuild,
      forceRebuild: opts.forceRebuild,
    });

    let codexConfigCleanup = null;
    const codexPrepared = await prepareCodexConfig({ workspace });
    codexConfigCleanup = codexPrepared.cleanup;
    if (codexConfigCleanup) cleanups.push(codexConfigCleanup);

    if (opts.guard) {
      await ensureGuardRepo(workspace);
      await ensureNotifyArtifacts(workspace);
      await createCheckpoint(workspace, "dodex start");
    }

    await startContainer({
      name: containerName,
      image,
      sshPort,
      workspace,
      codexDir: codexPrepared.codexDir,
      user: DEFAULT_USER,
      password: DEFAULT_PASSWORD,
      hostUid,
      hostGid,
      extraMounts: [`${maskDir}:/workspace/${GUARD_DIRNAME}`],
    });

    logTail = tailLogs(containerName);

    if (opts.guard) {
      stopNotify = await startNotifyWatcher(
        workspace,
        async (title, body = "") => {
          await createCheckpoint(
            workspace,
            title || "codex turn complete",
            body,
          );
        },
      );
    }

    setStep("keys", "running", "copying");
    const keyInfo = await pickHostKey();
    if (keyInfo.cleanup) cleanups.push(keyInfo.cleanup);
    await injectAuthorizedKey(
      containerName,
      DEFAULT_USER,
      keyInfo.publicKey,
      hostUid,
      hostGid,
    );
    setStep("keys", "ok", keyInfo.generated ? "temp key" : "host key");

    setStep("ssh", "running", `127.0.0.1:${sshPort}`);
    await waitForSshPort(sshPort);
    await verifySsh({
      user: DEFAULT_USER,
      sshPort,
      keyPath: keyInfo.privateKey,
    });
    setStep("ssh", "ok");

    setStep("codex", "running", codexArgs.join(" ") || "codex");
    try {
      await ensureCodexBinary(containerName);
    } catch (checkErr) {
      setStep("codex", "fail", "missing binary");
      stopRenderLoop();
      console.error(chalk.red(checkErr.message));
      console.error(chalk.yellow("Next steps:"));
      console.error(`  docker exec -it ${containerName} bash`);
      console.error(
        "  # install codex inside the container, then re-run dodex",
      );
      console.error(
        chalk.gray(
          `Container left running: ${containerName} (ssh -p ${sshPort} ${DEFAULT_USER}@127.0.0.1)`,
        ),
      );
      // Leave container up for manual install; do not stop here.
      return;
    }
    render();
    stopRenderLoop();

    const wrapMode = (opts.wrap || "tmux").toLowerCase();
    const stmuxAvail = hasLocalStmux() || (await commandExists("stmux"));
    const tmuxAvail = await commandExists("tmux");
    const useStmux =
      wrapMode === "stmux" || (wrapMode === "auto" && stmuxAvail && !tmuxAvail);
    const useTmux = wrapMode === "tmux" || (wrapMode === "auto" && tmuxAvail);

    console.log(
      chalk.cyan(`Connecting to ${DEFAULT_USER}@127.0.0.1:${sshPort} ...`),
    );
    let ran = false;
    if (useTmux) {
      addLog("tmux hotkeys: g=guard p=ports l=logs h=help q=quit");
      try {
        await runWithTmux({
          user: DEFAULT_USER,
          sshPort,
          keyPath: keyInfo.privateKey,
          codexArgs,
          containerName,
          workspace,
        });
        ran = true;
      } catch (wrapErr) {
        addLog(`tmux failed: ${wrapErr.message}`);
        console.error(chalk.yellow("tmux failed, falling back to plain ssh"));
      }
    }
    if (!ran && useStmux) {
      addLog("stmux layout active (codex / lazygit / ports)");
      try {
        await runWithStmux({
          user: DEFAULT_USER,
          sshPort,
          keyPath: keyInfo.privateKey,
          codexArgs,
          containerName,
          workspace,
        });
        ran = true;
      } catch (wrapErr) {
        addLog(`stmux failed: ${wrapErr.message}`);
        console.error(chalk.yellow("stmux failed, falling back to plain ssh"));
      }
    }
    if (!ran) {
      if (wrapMode === "tmux")
        addLog("tmux not found on host. Install tmux or use --sd-wrap=none");
      await launchCodex({
        user: DEFAULT_USER,
        sshPort,
        keyPath: keyInfo.privateKey,
        codexArgs,
      });
    }
    setStep("codex", "ok");
    await handleExit();
    return;
  } catch (err) {
    setStep("codex", "fail", err.message);
    stopRenderLoop();
    console.error(chalk.red(err.message));
    await handleExit();
    process.exitCode = 1;
    return;
  }

  if (!opts.keep) {
    await stopContainer(containerName);
  } else {
    console.log(
      chalk.yellow(
        `Container left running: ${containerName} (ssh on ${sshPort})`,
      ),
    );
  }
  if (logTail) logTail.kill("SIGTERM");
  cleanups.forEach((fn) => fn && fn());
}

main().catch((err) => {
  stopRenderLoop();
  console.error(chalk.red(err.message || err));
  process.exit(1);
});
