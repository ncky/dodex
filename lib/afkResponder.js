import { execa } from "execa";
import { shellQuote } from "./utils.js";

const MAX_CONTEXT_CHARS = 12000;

function buildPrompt(lastAssistantMessage) {
  const raw = String(lastAssistantMessage || "");
  const clipped =
    raw.length > MAX_CONTEXT_CHARS
      ? `${raw.slice(0, MAX_CONTEXT_CHARS)}\n…`
      : raw;

  return [
    'You are "Dodex AFK Responder", a supervising agent.',
    "",
    "Context: The main Codex agent is running separately and just finished a turn. Your output will be sent as the *next user message* to that main agent. The main agent has full permissions and is root within a sandbox.",
    "",
    "Your job:",
    "- Decide the next concrete steps to implement right now (you are in charge).",
    "- If work seems incomplete, risky, or messy, direct the main agent to verify, refactor, add tests, or unblock itself.",
    "- If the last message is ambiguous, instruct the main agent to inspect the repo and make+execute a short plan.",
    "- You may propose new features or refactors if they materially improve repo workability or the product.",
    "- If it is clear that the main Codex agent already has a plan you can simply instruct it to proceed.",
    "",
    "Constraints:",
    "- Output ONLY the message to send to the main agent (no preamble, no quotes, no markdown code fences).",
    "- Plain text only (no markdown code fences). Newlines are allowed.",
    "- Be specific and actionable; include file/symbol names or commands to run if appropriate.",
    "- Do not ask me questions; tell the main agent what to do next.",
    "",
    "Last message from the main agent:",
    "<<<",
    clipped,
    ">>>",
    "",
  ].join("\n");
}

function sanitizeResponderOutput(text) {
  const raw = String(text || "");
  const normalizedNewlines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const noLeadingBlankLines = normalizedNewlines.replace(/^\n+/, "");
  const noTrailingWhitespace = noLeadingBlankLines.replace(/[ \t\n]+$/g, "");
  if (!noTrailingWhitespace.trim()) return "";
  return noTrailingWhitespace;
}

export function createCodexAfkResponder({
  containerName,
  user,
  workspace = "/workspace",
  model,
  reasoningEffort,
  addLog,
  timeoutMs = 300_000,
}) {
  if (!containerName)
    throw new Error("createCodexAfkResponder: missing containerName");
  if (!user) throw new Error("createCodexAfkResponder: missing user");

  return async function codexAfkRespond(lastAssistantMessage) {
    const prompt = buildPrompt(lastAssistantMessage);
    const quotedModel = model ? shellQuote(model) : "";
    const modelClause = model ? `-m ${quotedModel}` : "";
    const effortClause = reasoningEffort
      ? `-c ${shellQuote(`model_reasoning_effort=${JSON.stringify(reasoningEffort)}`)}`
      : "";

    const script = [
      "set -euo pipefail",
      `export HOME=${shellQuote(`/home/${user}`)}`,
      `cd ${shellQuote(workspace)}`,
      'OUT="$(mktemp)"',
      'cleanup() { rm -f "$OUT"; }',
      "trap cleanup EXIT",
      // Disable notify hooks to avoid recursive AFK triggers.
      `codex --search exec --color=never -s read-only -C ${shellQuote(workspace)} -c 'notify=[]' ${effortClause} ${modelClause} --output-last-message \"$OUT\" - >/dev/null`,
      'cat "$OUT"',
    ].join("\n");

    const res = await execa(
      "docker",
      ["exec", "-i", "-u", user, containerName, "bash", "-lc", script],
      {
        input: prompt,
        stdio: "pipe",
        reject: false,
        timeout: timeoutMs,
      },
    );

    if (res.exitCode !== 0) {
      const errText = (res.stderr || res.stdout || "").trim();
      addLog?.(
        `afk responder codex exec failed (exit ${res.exitCode}): ${errText || "(no output)"}`,
      );
      throw new Error(`afk responder codex exec failed (exit ${res.exitCode})`);
    }

    const message = sanitizeResponderOutput(res.stdout || "");
    if (!message) throw new Error("afk responder produced empty message");
    return message;
  };
}
