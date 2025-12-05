import fs from "fs";
import chalk from "chalk";
import logUpdate from "log-update";
import {
  BLINK_MS,
  LOG_FILE,
  MAX_LOG_LINES,
  REFRESH_MS,
} from "./constants.js";

function codexDotSpinner(startTimeMs) {
  const elapsedMs = Date.now() - startTimeMs;
  const blinkOn = Math.floor(elapsedMs / BLINK_MS) % 2 === 0;
  return blinkOn ? chalk.cyan("•") : chalk.dim("◦");
}

function formatStep(step, startTime) {
  const spinner = codexDotSpinner(startTime);
  if (step.status === "pending") return `${chalk.gray("○")} ${step.label}`;
  if (step.status === "running")
    return `${spinner} ${step.label}${step.detail ? chalk.gray(` — ${step.detail}`) : ""}`;
  if (step.status === "ok")
    return `${chalk.green("✔")} ${step.label}${step.detail ? chalk.gray(` — ${step.detail}`) : ""}`;
  if (step.status === "fail")
    return `${chalk.red("✖")} ${step.label}${step.detail ? chalk.red(` — ${step.detail}`) : ""}`;
  return `${step.label}`;
}

export function createUi({ logFileEnabled = false } = {}) {
  const state = {
    steps: [
      { key: "docker", label: "Check Docker", status: "pending", detail: "" },
      { key: "image", label: "Ensure image", status: "pending", detail: "" },
      { key: "container", label: "Start container", status: "pending", detail: "" },
      { key: "keys", label: "Authorize SSH key", status: "pending", detail: "" },
      { key: "ssh", label: "Wait for SSH", status: "pending", detail: "" },
      { key: "codex", label: "Launch codex", status: "pending", detail: "" },
    ],
    logs: [],
    timer: null,
    startTime: Date.now(),
  };

  let logFile = logFileEnabled;

  const setLogFileEnabled = (enabled) => {
    logFile = enabled;
  };

  const setStep = (key, status, detail = "") => {
    const step = state.steps.find((s) => s.key === key);
    if (step) {
      step.status = status;
      step.detail = detail;
    }
  };

  const addLog = (line) => {
    if (!line) return;
    const lines = line.toString().split(/\r?\n/).filter(Boolean);
    for (const l of lines) {
      state.logs.push(l);
      if (logFile) {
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
  };

  const render = () => {
    const stepText = state.steps.map((step) => formatStep(step, state.startTime)).join("\n");
    const logs = state.logs.slice(-MAX_LOG_LINES);
    const logText = logs.join("\n");

    const header =
      chalk.bold.cyan("Dodex") + chalk.gray(" · containerized codex launcher");
    const divider = chalk.gray("─".repeat(80));
    const body = `${header}\n${chalk.bold("Logs (tail)")}\n${logText || chalk.gray("…waiting for output…")}\n${divider}\n${chalk.bold("Checklist")}\n${stepText}`;
    logUpdate(body);
  };

  const startRenderLoop = () => {
    state.timer = setInterval(() => {
      render();
    }, REFRESH_MS);
  };

  const stopRenderLoop = () => {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    logUpdate.clear();
    logUpdate.done();
  };

  return {
    state,
    setStep,
    addLog,
    render,
    startRenderLoop,
    stopRenderLoop,
    setLogFileEnabled,
  };
}
