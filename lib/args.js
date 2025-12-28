import {
  DEFAULT_IMAGE,
  DEFAULT_PORT,
  makeDefaultName,
} from "./constants.js";

export function parseArgs(argv) {
  const opts = {
    image: DEFAULT_IMAGE,
    name: makeDefaultName(),
    port: null,
    keep: false,
    dryRun: false,
    skipBuild: false,
    forceRebuild: false,
    resetGuard: false,
    editDockerfile: false,
    guard: true,
    logFile: false,
    wrap: process.env.DODEX_WRAP || process.env.SAFETYDEX_WRAP || "tmux",
    afkModel: null,
    clean: false,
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
    if (arg === "--sd-reset-guard") {
      opts.resetGuard = true;
      continue;
    }
    if (arg === "--sd-no-guard") {
      opts.guard = false;
      continue;
    }
    if (arg === "--sd-clean") {
      opts.clean = true;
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
    if (arg === "--sd-afk-model" && argv[i + 1]) {
      opts.afkModel = argv[++i];
      continue;
    }
    if (arg.startsWith("--sd-afk-model=")) {
      opts.afkModel = arg.split("=")[1];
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

export function buildHelpText() {
  return `
Usage: dodex [codex args...]

Runs codex inside an isolated Ubuntu container. All non --sd-* flags are forwarded to codex.

Options:
  --sd-image <name>   Docker image to use (default: ${DEFAULT_IMAGE})
  --sd-name <name>    Container name (default: random dodex-XXXXXX)
  --sd-port <port>    Host SSH port to bind (default: ${DEFAULT_PORT})
  --sd-rebuild        Force docker build for the image before run
  --sd-edit           Open the Dockerfile in your $EDITOR and exit
  --sd-no-guard       Disable workspace guard auto-checkpoints
  --sd-reset-guard    Wipe guard history (re-init repo) before starting
  --sd-clean          Remove .dodex and .workspace-guard on exit
  --sd-log            Enable writing session logs to dodex.log (default: off)
  --sd-wrap <mode>    Wrap session with tmux|stmux|none|auto (default: tmux)
  --sd-afk-model <m>  Model used for AFK responder (default: gpt-5.2 xhigh)
  --sd-keep           Leave container running after exit
  --sd-dry-run        Show planned actions without starting anything
  --sd-no-build       Skip image build even if missing
  --sd-help, -h       Show this help

Examples:
  dodex --yolo --search
  dodex --sd-image my/custom:tag -- --help   (pass --help through)
`;
}
