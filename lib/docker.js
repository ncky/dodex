import { setTimeout as delay } from "timers/promises";
import { execa } from "execa";
import { repoRoot } from "./constants.js";
import { shellQuote } from "./utils.js";

export async function ensureDocker(setStep) {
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

export async function ensureImage(imageName, { skipBuild, forceRebuild }, setStep, addLog) {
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
  addLog?.(`${forceRebuild ? "Rebuilding" : "Building"} image ${imageName} ...`);
  const build = execa("docker", ["build", "-t", imageName, "."], {
    cwd: repoRoot,
  });
  build.stdout?.on("data", addLog);
  build.stderr?.on("data", addLog);
  await build;
  setStep("image", "ok", forceRebuild ? "rebuilt" : "built");
}

export async function waitForContainer(name, timeoutMs = 20000) {
  const start = Date.now();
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

export async function startContainer(opts, setStep, addLog) {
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
    `127.0.0.1:${sshPort}:22`,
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

export async function stopContainer(name) {
  await execa(
    "bash",
    ["-lc", `docker stop ${shellQuote(name)} >/dev/null 2>&1 || true`],
    { reject: false },
  );
}

export function tailLogs(containerName, addLog) {
  const proc = execa("docker", ["logs", "-f", "--tail", "50", containerName]);
  proc.stdout?.on("data", addLog);
  proc.stderr?.on("data", addLog);
  return proc;
}
