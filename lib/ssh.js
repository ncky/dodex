import fs from "fs";
import os from "os";
import net from "net";
import path from "path";
import { randomBytes } from "crypto";
import { setTimeout as delay } from "timers/promises";
import { execa } from "execa";
import {
  DEFAULT_PORT,
  SSH_CONNECT_TIMEOUT,
  DODEX_DIRNAME,
  NOTIFY_SCRIPT,
} from "./constants.js";
import { shellQuote } from "./utils.js";
import { commandExists } from "./system.js";

export async function findOpenPort(preferred = DEFAULT_PORT, maxAttempts = 20) {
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

export function sshCommonArgs(sshPort, keyPath) {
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

export function buildRemoteCodexCommand(codexArgs) {
  const defaultFlags = [
    "--ask-for-approval",
    "never",
    "--sandbox",
    "danger-full-access",
    "--search",
    "-c",
    `notify=["python3","/workspace/${DODEX_DIRNAME}/${NOTIFY_SCRIPT}"]`,
  ];
  const mergedArgs = [...defaultFlags, ...codexArgs];
  const codexCmd = mergedArgs.length
    ? `codex ${mergedArgs.map(shellQuote).join(" ")}`
    : "codex";
  return `cd /workspace && ${codexCmd}`;
}

export async function waitForSshPort(port, timeoutMs = 20000) {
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

export async function verifySsh({ user, sshPort, keyPath }, addLog) {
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
    lastErr = res.stderr || res.stdout || `ssh auth failed (attempt ${attempt})`;
    addLog?.(lastErr);
    await delay(350);
  }
  throw new Error(`SSH authentication failed after retries. Last error: ${lastErr}`);
}

export async function ensureCodexBinary(containerName) {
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

export async function launchCodex({ user, sshPort, keyPath, codexArgs }) {
  const remote = buildRemoteCodexCommand(codexArgs);
  const args = [
    ...sshCommonArgs(sshPort, keyPath),
    "-tt",
    `${user}@127.0.0.1`,
    remote,
  ];
  await execa("ssh", args, { stdio: "inherit" });
}

export async function pickHostKey() {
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
      /* ignore */
    }
  };
  return { privateKey: keyPath, publicKey, generated: true, cleanup };
}

export async function injectAuthorizedKey(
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
