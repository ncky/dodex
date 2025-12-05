export function shellQuote(arg) {
  if (arg === undefined || arg === null) return "";
  if (/^[A-Za-z0-9._-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function singleQuote(str) {
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

export function quoteForStmux(cmd) {
  return `"${cmd.replace(/(["\\])/g, "\\$1")}"`;
}

export function summarizeMessage(msg) {
  if (!msg) return "codex turn complete";
  const clean = msg.replace(/\s+/g, " ").trim();
  if (!clean) return "codex turn complete";
  return clean.length > 72 ? `${clean.slice(0, 69)}…` : clean;
}

export function splitMessage(msg) {
  if (!msg) return { title: "codex turn complete", body: "" };
  const lines = msg.split(/\r?\n/);
  const title = (lines[0] || "").trim() || "codex turn complete";
  const body = lines.slice(1).join("\n").trim();
  return { title, body };
}

export function formatDuration(ms) {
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
