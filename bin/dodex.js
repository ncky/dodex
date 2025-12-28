#!/usr/bin/env node

import fs from "fs";
import os from "os";
import path from "path";
import chalk from "chalk";

import { createUi } from "../lib/ui.js";
import { parseArgs, buildHelpText } from "../lib/args.js";
import { ensureGuardRepo, createCheckpoint } from "../lib/guard.js";
import { loadDodexConfig, saveDodexConfig } from "../lib/dodexConfig.js";
import {
  ensureNotifyArtifacts,
  prepareCodexConfig,
  startNotifyWatcher,
} from "../lib/notify.js";
import {
  ensureDocker,
  ensureImage,
  startContainer,
  stopContainer,
  tailLogs,
} from "../lib/docker.js";
import {
  pickHostKey,
  injectAuthorizedKey,
  waitForSshPort,
  verifySsh,
  ensureCodexBinary,
  launchCodex,
  findOpenPort,
} from "../lib/ssh.js";
import { createSessionManager } from "../lib/sessions.js";
import { commandExists, hasLocalStmux } from "../lib/system.js";
import { openDockerfileInEditor } from "../lib/editor.js";
import {
  DEFAULT_IMAGE,
  DEFAULT_PASSWORD,
  DEFAULT_USER,
  GUARD_DIRNAME,
  repoRoot,
} from "../lib/constants.js";

function extractModelFromCodexArgs(codexArgs) {
  for (let i = 0; i < codexArgs.length; i += 1) {
    const arg = codexArgs[i];
    if (arg === "--") break;
    if ((arg === "-m" || arg === "--model") && codexArgs[i + 1]) {
      return codexArgs[i + 1];
    }
    if (arg.startsWith("--model=")) return arg.split("=")[1] || null;
    if (arg.startsWith("-m=")) return arg.split("=")[1] || null;
  }
  return null;
}

function parsePositiveInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

async function main() {
  const { opts, codexArgs } = parseArgs(process.argv.slice(2));
  const ui = createUi({ logFileEnabled: opts.logFile });
  const { addLog, setStep, startRenderLoop, stopRenderLoop } = ui;

  if (opts.help) {
    process.stdout.write(buildHelpText());
    return;
  }

  if (opts.editDockerfile) {
    await openDockerfileInEditor();
    return;
  }

  const workspace = path.resolve(process.cwd());
  const hostUid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const hostGid = typeof process.getgid === "function" ? process.getgid() : 1000;
  const sshPort = opts.port || (await findOpenPort());
  const containerName = opts.name;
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
  let codexConfigCleanup = null;
  const maskDir = fs.mkdtempSync(path.join(os.tmpdir(), "dodex-mask-"));
  cleanups.push(() => {
    try {
      fs.rmSync(maskDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  let containerStarted = false;
  const handleExit = async (signal) => {
    stopRenderLoop();
    if (logTail) logTail.kill("SIGTERM");
    if (stopNotify) stopNotify();
    if (!opts.keep || signal) {
      await stopContainer(containerName);
    } else {
      console.log(
        chalk.yellow(
          `Container left running: ${containerName} (ssh on ${sshPort})`,
        ),
      );
    }
    cleanups.forEach((fn) => fn && fn());
    if (opts.clean) {
      try {
        fs.rmSync(path.join(workspace, ".workspace-guard"), { recursive: true, force: true });
        fs.rmSync(path.join(workspace, ".dodex"), { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    if (signal) process.exit(1);
  };

  process.on("SIGINT", () => handleExit("SIGINT"));
  process.on("SIGTERM", () => handleExit("SIGTERM"));

  startRenderLoop();

  try {
    await ensureDocker(setStep);
    await ensureImage(
      image,
      {
        skipBuild: opts.skipBuild,
        forceRebuild: opts.forceRebuild,
      },
      setStep,
      addLog,
    );

    const codexPrepared = await prepareCodexConfig({ workspace });
    codexConfigCleanup = codexPrepared.cleanup;
    if (codexConfigCleanup) cleanups.push(codexConfigCleanup);

    let dodexConfig = null;
    if (opts.guard) {
      dodexConfig = await loadDodexConfig(workspace, addLog);
      if (opts.afkModel) {
        dodexConfig.afk.responder.model = opts.afkModel;
        await saveDodexConfig(workspace, dodexConfig);
      }
    }
    const envAfkModel =
      process.env.DODEX_AFK_MODEL || process.env.SAFETYDEX_AFK_MODEL || "";
    const configAfkModel = dodexConfig?.afk?.responder?.model || "";
    const envAfkReasoningEffort =
      process.env.DODEX_AFK_REASONING_EFFORT ||
      process.env.SAFETYDEX_AFK_REASONING_EFFORT ||
      "";
    const configAfkReasoningEffort =
      dodexConfig?.afk?.responder?.reasoning_effort || "";
    const envAfkResponderTimeoutMs = parsePositiveInt(
      process.env.DODEX_AFK_RESPONDER_TIMEOUT_MS ||
        process.env.SAFETYDEX_AFK_RESPONDER_TIMEOUT_MS ||
        "",
    );
    const configAfkResponderTimeoutMs = parsePositiveInt(
      dodexConfig?.afk?.responder?.timeout_ms,
    );
    const fallbackModel = extractModelFromCodexArgs(codexArgs) || "";
    const afkResponderModel =
      opts.afkModel || envAfkModel || configAfkModel || fallbackModel || null;
    const afkResponderReasoningEffort =
      envAfkReasoningEffort || configAfkReasoningEffort || null;
    const afkResponderTimeoutMs =
      envAfkResponderTimeoutMs || configAfkResponderTimeoutMs || null;

    if (opts.guard) {
      await ensureGuardRepo(workspace, addLog, { reset: opts.resetGuard });
      await ensureNotifyArtifacts(workspace);
      await createCheckpoint(workspace, "dodex start", "", addLog, {
        resetGuard: opts.resetGuard,
      });
    }

    await startContainer(
      {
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
      },
      setStep,
      addLog,
    );
    containerStarted = true;

    logTail = tailLogs(containerName, addLog);

    const sessionManager = createSessionManager({ addLog });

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
    }, addLog);
    setStep("ssh", "ok");

    if (opts.guard) {
      stopNotify = await startNotifyWatcher({
        workspace,
        containerName,
        user: DEFAULT_USER,
        afkResponderModel,
        afkResponderReasoningEffort,
        afkResponderTimeoutMs,
        onTurnComplete: async (title, body = "") => {
          await createCheckpoint(
            workspace,
            title || "codex turn complete",
            body,
            addLog,
          );
        },
        addLog,
        readAfkFlagOnce: sessionManager.readAfkFlagOnce,
        setAfkThinking: sessionManager.setAfkThinking,
        tmuxSendMessage: sessionManager.tmuxSendMessage,
        pickAfkMessage: sessionManager.pickAfkMessage,
        incrementAfkSendCount: sessionManager.incrementAfkSendCount,
        updateAfkStatusLine: sessionManager.updateAfkStatusLine,
      });
    }

    setStep("codex", "running", codexArgs.join(" ") || "codex");
    try {
      await ensureCodexBinary(containerName);
    } catch (checkErr) {
      setStep("codex", "fail", "missing binary");
      stopRenderLoop();
      console.error(chalk.red(checkErr.message));
      console.error(chalk.yellow("Next steps:"));
      console.error(`  docker exec -it ${containerName} bash`);
      console.error("  # install codex inside the container, then re-run dodex");
      console.error(
        chalk.gray(
          `Container left running: ${containerName} (ssh -p ${sshPort} ${DEFAULT_USER}@127.0.0.1)`,
        ),
      );
      return;
    }
    stopRenderLoop();

    const wrapMode = (opts.wrap || "tmux").toLowerCase();
    const stmuxAvail = hasLocalStmux(repoRoot) || (await commandExists("stmux"));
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
        await sessionManager.runWithTmux({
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
        await sessionManager.runWithStmux({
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
    if (containerStarted) await handleExit();
    else cleanups.forEach((fn) => fn && fn());
    process.exitCode = 1;
    return;
  }
}

main().catch((err) => {
  console.error(chalk.red(err.message || err));
  process.exit(1);
});
