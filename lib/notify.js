import fs from "fs";
import os from "os";
import path from "path";
import { guardPaths } from "./guard.js";
import { ensureDodexConfig } from "./dodexConfig.js";
import { createCodexAfkResponder } from "./afkResponder.js";
import {
  DODEX_DIRNAME,
  NOTIFY_LOG,
  NOTIFY_SCRIPT,
} from "./constants.js";
import { splitMessage } from "./utils.js";

export async function ensureNotifyArtifacts(workspace) {
  const { notifyDir, notifyLog, notifyScript } = guardPaths(workspace);
  await fs.promises.mkdir(notifyDir, { recursive: true });
  await ensureDodexConfig(workspace);
  const script = `#!/usr/bin/env python3
import json, sys, pathlib

LOG_PATH = pathlib.Path("/workspace/${DODEX_DIRNAME}/${NOTIFY_LOG}")

def parse_payload():
    raw = sys.argv[-1] if len(sys.argv) >= 2 else sys.stdin.read()
    raw = (raw or "").strip()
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
  await fs.promises.writeFile(notifyLog, "", { flag: "a" });
  return { notifyLog, notifyScript };
}

export async function prepareCodexConfig({ workspace }) {
  const hostCodex = path.join(os.homedir(), ".codex");
  const tmpCodex = fs.mkdtempSync(path.join(os.tmpdir(), "dodex-codex-"));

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
  const trustedBlock = `[projects."/workspace"]\ntrust_level = "trusted"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n`;
  const tuiBlock = `[tui]\nnotifications = true\n`;

  const filtered = current
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      return (
        !t.includes("# dodex auto-notify") &&
        !t.includes("/workspace/.dodex/notify.sh") &&
        !t.includes("/workspace/.dodex/turn_end.py")
      );
    })
    .join("\n")
    .trimEnd();

  const parts = [filtered];
  if (!filtered.includes('[projects."/workspace"]')) {
    parts.push("", trustedBlock.trim());
  }
  if (!/^\[tui\]/m.test(filtered) || !/^\s*notifications\s*=\s*true/m.test(filtered)) {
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

export async function startNotifyWatcher({
  workspace,
  containerName,
  user,
  afkResponderModel,
  afkResponderReasoningEffort,
  afkResponderTimeoutMs,
  onTurnComplete,
  addLog,
  readAfkFlagOnce,
  setAfkThinking,
  tmuxSendMessage,
  pickAfkMessage,
  incrementAfkSendCount,
  updateAfkStatusLine,
}) {
  const { notifyLog } = guardPaths(workspace);
  let offset = 0;
  const afkQueue = [];
  let afkWorkerRunning = false;
  const afkResponder =
    containerName && user
      ? createCodexAfkResponder({
          containerName,
          user,
          workspace: "/workspace",
          model: afkResponderModel,
          reasoningEffort: afkResponderReasoningEffort,
          timeoutMs: afkResponderTimeoutMs ?? undefined,
          addLog,
        })
      : null;

  addLog?.(`notify watcher started for ${notifyLog}`);

  await fs.promises.mkdir(path.dirname(notifyLog), { recursive: true });
  if (!fs.existsSync(notifyLog)) {
    await fs.promises.writeFile(notifyLog, "", "utf8");
  }

  async function processAfkQueue() {
    if (afkWorkerRunning) return;
    afkWorkerRunning = true;
    try {
      while (afkQueue.length) {
        const last = afkQueue.shift();
        let flag = false;
        try {
          flag = (await readAfkFlagOnce?.()) || false;
        } catch {
          flag = false;
        }
        if (!flag) continue;

        let message = "";
        if (afkResponder) {
          try {
            setAfkThinking?.(true);
            updateAfkStatusLine?.();
            message = await afkResponder(last);
          } catch (err) {
            addLog?.(`afk responder failed: ${err.message}`);
            message = "";
          } finally {
            setAfkThinking?.(false);
            updateAfkStatusLine?.();
          }
        }
        if (!message) {
          message = afkResponder
            ? "Continue with the next planned step. If there's no clear plan, inspect the repo and make+execute a short plan."
            : pickAfkMessage?.() || "continue";
        }

        // Re-check AFK after thinking; user may have toggled it off mid-response.
        try {
          flag = (await readAfkFlagOnce?.()) || false;
        } catch {
          flag = false;
        }
        if (!flag) continue;

        try {
          await tmuxSendMessage?.(message);
          incrementAfkSendCount?.();
          updateAfkStatusLine?.();
        } catch {
          /* ignore */
        }
      }
    } finally {
      afkWorkerRunning = false;
    }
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
          addLog?.(`notify (${reason}): ${title}`);
          onTurnComplete?.(title, body);
          afkQueue.push(last);
          processAfkQueue().catch((err) =>
            addLog?.(`afk worker error: ${err.message}`),
          );
        }
      } catch (err) {
        addLog?.(`notify parse error: ${err.message}`);
      }
    }
  }

  let tail = Promise.resolve();
  const scheduleRead = (reason) => {
    tail = tail
      .then(() => readNew(reason))
      .catch((err) => addLog?.(`notify read error: ${err.message}`));
  };

  const watcher = fs.watch(notifyLog, () => scheduleRead("watch"));

  const interval = setInterval(() => {
    scheduleRead("poll");
  }, 1000);

  return () => {
    watcher.close();
    clearInterval(interval);
  };
}
