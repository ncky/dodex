import fs from "fs";
import os from "os";
import path from "path";
import { execa } from "execa";
import { setTimeout as delay } from "timers/promises";
import {
  AFK_MESSAGES,
  repoRoot,
} from "./constants.js";
import { guardPaths } from "./guard.js";
import { commandExists } from "./system.js";
import {
  buildRemoteCodexCommand,
  sshCommonArgs,
} from "./ssh.js";
import {
  formatDuration,
  quoteForStmux,
  singleQuote,
} from "./utils.js";

export function createSessionManager({ addLog }) {
  let tmuxSocketPath = null;
  let codexPaneTarget = null;
  let afkMode = false;
  let afkStart = null;
  let afkSendCount = 0;
  let afkThinking = false;
  let afkPollInterval = null;
  let afkUiInterval = null;
  const afkSubmitDelayMs = Number(process.env.DODEX_AFK_SUBMIT_DELAY_MS || 140);

  const pickAfkMessage = () => {
    if (!AFK_MESSAGES.length) return "continue";
    const idx = Math.floor(Math.random() * AFK_MESSAGES.length);
    return AFK_MESSAGES[idx];
  };

  const startAfkUiLoop = () => {
    if (afkUiInterval) return;
    afkUiInterval = setInterval(() => {
      if (afkMode) updateAfkStatusLine();
    }, 1000);
  };

  const stopAfkUiLoop = () => {
    if (afkUiInterval) clearInterval(afkUiInterval);
    afkUiInterval = null;
  };

  const tmuxSendMessage = async (message) => {
    if (!tmuxSocketPath || !codexPaneTarget) {
      addLog?.("afk send skipped: no tmux target");
      return;
    }
    try {
      const text = String(message || "")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
        .replace(/[ \t\n]+$/g, "");
      const tmpFile = path.join(
        os.tmpdir(),
        `dodex-afk-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
      );
      try {
        fs.writeFileSync(tmpFile, text, "utf8");
        await execa("tmux", [
          "-S",
          tmuxSocketPath,
          "load-buffer",
          "-b",
          "dodex_afk",
          tmpFile,
        ]);
      } finally {
        try {
          fs.rmSync(tmpFile, { force: true });
        } catch {
          /* ignore */
        }
      }
      await execa("tmux", [
        "-S",
        tmuxSocketPath,
        "paste-buffer",
        "-p",
        "-d",
        "-t",
        codexPaneTarget,
        "-b",
        "dodex_afk",
      ]);
      // Give the Codex TUI a moment to render the pasted text into the input box
      // before sending the submit key.
      await delay(afkSubmitDelayMs);
      // Try multiple "submit" variants to handle different terminal/protocol
      // encodings and occasional UI timing quirks.
      await execa("tmux", [
        "-S",
        tmuxSocketPath,
        "send-keys",
        "-t",
        codexPaneTarget,
        "Enter",
        "C-m",
        "Enter",
        "C-m",
      ]);
      // CSI-u (kitty keyboard protocol) Enter variants.
      await execa("tmux", [
        "-S",
        tmuxSocketPath,
        "send-keys",
        "-t",
        codexPaneTarget,
        "-l",
        "\u001b[13u",
      ]);
      await execa("tmux", [
        "-S",
        tmuxSocketPath,
        "send-keys",
        "-t",
        codexPaneTarget,
        "-l",
        "\u001b[13;1u",
      ]);
      addLog?.(`afk send -> ${message}`);
    } catch (err) {
      addLog?.(`afk send failed: ${err.message}`);
    }
  };

  const captureCodexPaneTarget = async (socketPath, sessionName) => {
    try {
      const out = await execa("tmux", [
        "-S",
        socketPath,
        "display-message",
        "-p",
        "#{session_name}:#{window_index}.#{pane_index}",
      ]);
      codexPaneTarget = out.stdout.trim();
      addLog?.(`codex pane: ${codexPaneTarget}`);
    } catch (err) {
      addLog?.(`codex pane capture failed: ${err.message}`);
    }
  };

  const updateAfkStatusLine = async () => {
    if (!tmuxSocketPath) return;
    const elapsed = afkStart ? formatDuration(Date.now() - afkStart) : "00:00:00";
    const thinking = afkMode && afkThinking ? " thinking" : "";
    const right = ` AFK ${afkMode ? elapsed : "OFF"} sent:${afkSendCount}${thinking} `;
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
  };

  const setStatusColor = async (on) => {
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
  };

  const setAfk = (on) => {
    afkMode = on;
    if (on) {
      afkStart = Date.now();
      afkSendCount = 0;
      startAfkUiLoop();
    } else {
      afkStart = null;
      afkSendCount = 0;
      afkThinking = false;
      stopAfkUiLoop();
    }
    updateAfkStatusLine();
    setStatusColor(on);
    addLog?.(`afk ${on ? "ON" : "OFF"}`);
  };

  const setAfkThinkingState = (on) => {
    const next = Boolean(on);
    if (afkThinking === next) return;
    afkThinking = next;
    updateAfkStatusLine();
  };

  const readAfkFlagOnce = async () => {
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
  };

  const startAfkPoller = () => {
    if (afkPollInterval) return;
    afkPollInterval = setInterval(() => {
      readAfkFlagOnce().catch(() => {});
    }, 1000);
  };

  const stopAfkPoller = () => {
    if (afkPollInterval) clearInterval(afkPollInterval);
    afkPollInterval = null;
  };

  const runWithTmux = async ({
    sshPort,
    keyPath,
    user,
    codexArgs,
    containerName,
    workspace,
  }) => {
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
      `#!/usr/bin/env bash\ncat <<'EOF'\ndodex tmux controls:\n  Ctrl-g: workspace guard to avoid ever losing data, automatically checkpoints every agent turn\n  Ctrl-p: ports tunneling helper\n  Ctrl-l: container logs\n  Ctrl-s: ssh into dev container (session: dodex) type 'exit' to close\n  Ctrl-h: this help\n  Ctrl-a: toggle AFK (status bar shows timer & sent count)\n  Ctrl-q: quit session\n\nStatus bar:\n  Grey = normal, Yellow = AFK on\n  Right side shows: AFK <hh:mm:ss/off> sent:<count>\n\nAFK mode:\n  - Host tmux user option @dodex_afk tracks AFK state\n  - When AFK is ON, each Codex turn auto-sends a next-step prompt (via a responder Codex; fallback to a random nudge)\n  - Configure responder via --sd-afk-model or ./.dodex/config.json (afk.responder.model / reasoning_effort / timeout_ms)\n  - Toggle via Ctrl-a or by setting @dodex_afk\n\nGuard checkpoints (default on):\n  - On each Codex turn complete, workspace snapshot saved to ./.workspace-guard\n  - See changes via Ctrl-g (lazygit)\n\nPorts helper:\n  - Ctrl-p lists container ports and opens SSH tunnels\n\nLogs:\n  - Ctrl-l tails docker logs for the running container\n\nPress enter to close\nEOF\nread\n`,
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
      const m = verOut.stdout.match(/tmux\s+(\d+)\.(\d+)/);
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
      // After tmux boots, refresh status line/colors once it can accept options.
      setTimeout(() => {
        updateAfkStatusLine();
        setStatusColor(false);
      }, 400);
      tmuxProc.on("exit", () => {
        stopAfkPoller();
        stopAfkUiLoop();
        tmuxSocketPath = null;
        codexPaneTarget = null;
        afkMode = false;
      });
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
  };

  const runWithStmux = async ({
    sshPort,
    keyPath,
    user,
    codexArgs,
    containerName,
    workspace,
  }) => {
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

    const portsCmd = `bash -lc 'while true; do clear; date; echo \"\"; echo "Ports for ${containerName}"; docker port ${containerName} || true; echo \"\"; echo "Containers:"; docker ps --filter name=${containerName}; echo \"\"; echo "Ctrl+C to close pane"; sleep 3; done'`;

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
  };

  return {
    runWithTmux,
    runWithStmux,
    readAfkFlagOnce,
    tmuxSendMessage,
    pickAfkMessage,
    setAfkThinking: setAfkThinkingState,
    updateAfkStatusLine,
    incrementAfkSendCount: () => {
      afkSendCount += 1;
    },
  };
}
