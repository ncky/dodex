#!/usr/bin/env node

import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import { setTimeout as delay } from 'timers/promises';
import { randomBytes } from 'crypto';
import logUpdate from 'log-update';
import chalk from 'chalk';
import { execa } from 'execa';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const DEFAULT_IMAGE = process.env.SAFETYDEX_IMAGE || 'safetydex:latest';
const DEFAULT_NAME = process.env.SAFETYDEX_CONTAINER || 'safetydex-default';
const DEFAULT_USER = process.env.SAFETYDEX_USER || 'coder';
const DEFAULT_PASSWORD = process.env.SAFETYDEX_PASSWORD || 'safetydex';
const DEFAULT_PORT = process.env.SAFETYDEX_PORT ? Number(process.env.SAFETYDEX_PORT) : 4022;
const MAX_LOG_LINES = 120;
const REFRESH_MS = 90;
const BLINK_MS = 600;
const SSH_CONNECT_TIMEOUT = 20_000;

const state = {
  steps: [
    { key: 'docker', label: 'Check Docker', status: 'pending', detail: '' },
    { key: 'image', label: 'Ensure image', status: 'pending', detail: '' },
    { key: 'container', label: 'Start container', status: 'pending', detail: '' },
    { key: 'keys', label: 'Authorize SSH key', status: 'pending', detail: '' },
    { key: 'ssh', label: 'Wait for SSH', status: 'pending', detail: '' },
    { key: 'codex', label: 'Launch codex', status: 'pending', detail: '' }
  ],
  logs: [],
  timer: null,
  startTime: Date.now()
};

function setStep(key, status, detail = '') {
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
    if (state.logs.length > MAX_LOG_LINES) {
      state.logs.splice(0, state.logs.length - MAX_LOG_LINES);
    }
  }
}

function codexDotSpinner(startTimeMs) {
  // Based on the Codex TUI blink-dot spinner: toggles a filled/dim dot every ~600ms.
  const elapsedMs = Date.now() - startTimeMs;
  const blinkOn = Math.floor(elapsedMs / BLINK_MS) % 2 === 0;
  return blinkOn ? chalk.cyan('•') : chalk.dim('◦');
}

function formatStep(step) {
  const spinner = codexDotSpinner(state.startTime);
  if (step.status === 'pending') return `${chalk.gray('○')} ${step.label}`;
  if (step.status === 'running') return `${spinner} ${step.label}${step.detail ? chalk.gray(` — ${step.detail}`) : ''}`;
  if (step.status === 'ok') return `${chalk.green('✔')} ${step.label}${step.detail ? chalk.gray(` — ${step.detail}`) : ''}`;
  if (step.status === 'fail') return `${chalk.red('✖')} ${step.label}${step.detail ? chalk.red(` — ${step.detail}`) : ''}`;
  return `${step.label}`;
}

function render() {
  const stepText = state.steps.map(formatStep).join('\n');
  const logs = state.logs.slice(-MAX_LOG_LINES);
  const logText = logs.join('\n');

  const header = chalk.bold.cyan('Safetydex') + chalk.gray(' · containerized codex launcher');
  const divider = chalk.gray('─'.repeat(80));
  const body = `${header}\n${chalk.bold('Logs (tail)')}\n${logText || chalk.gray('…waiting for output…')}\n${divider}\n${chalk.bold('Checklist')}\n${stepText}`;
  logUpdate(body);
}

function startRenderLoop() {
  state.timer = setInterval(() => {
    render();
  }, REFRESH_MS);
}

function stopRenderLoop() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  logUpdate.clear();
  logUpdate.done();
}

function shellQuote(arg) {
  if (arg === undefined || arg === null) return '';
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
    help: false
  };
  const codexArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sd-image' && argv[i + 1]) {
      opts.image = argv[++i];
      continue;
    }
    if (arg.startsWith('--sd-image=')) {
      opts.image = arg.split('=')[1];
      continue;
    }
    if (arg === '--sd-name' && argv[i + 1]) {
      opts.name = argv[++i];
      continue;
    }
    if (arg.startsWith('--sd-name=')) {
      opts.name = arg.split('=')[1];
      continue;
    }
    if (arg === '--sd-port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
      continue;
    }
    if (arg.startsWith('--sd-port=')) {
      opts.port = Number(arg.split('=')[1]);
      continue;
    }
    if (arg === '--sd-keep') {
      opts.keep = true;
      continue;
    }
    if (arg === '--sd-dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (arg === '--sd-no-build') {
      opts.skipBuild = true;
      continue;
    }
    if (arg === '--sd-rebuild') {
      opts.forceRebuild = true;
      continue;
    }
    if (arg === '--sd-edit') {
      opts.editDockerfile = true;
      continue;
    }
    if (arg === '-h' || arg === '--help' || arg === '--sd-help') {
      opts.help = true;
      continue;
    }
    codexArgs.push(arg);
  }

  return { opts, codexArgs };
}

function printHelp() {
  const help = `
Usage: safetydex [codex args...]

Runs codex inside an isolated Ubuntu container. All non --sd-* flags are forwarded to codex.

Options:
  --sd-image <name>   Docker image to use (default: ${DEFAULT_IMAGE})
  --sd-name <name>    Container name (default: ${DEFAULT_NAME})
  --sd-port <port>    Host SSH port to bind (default: ${DEFAULT_PORT})
  --sd-rebuild        Force docker build for the image before run
  --sd-edit           Open the Dockerfile in your \$EDITOR and exit
  --sd-keep           Leave container running after exit
  --sd-dry-run        Show planned actions without starting anything
  --sd-no-build       Skip image build even if missing
  --sd-help, -h       Show this help

Examples:
  safetydex --yolo --search
  safetydex --sd-image my/custom:tag -- --help   (pass --help through)
`;
  process.stdout.write(help);
}

async function commandExists(cmd) {
  try {
    await execa('bash', ['-lc', `command -v ${cmd}`]);
    return true;
  } catch {
    return false;
  }
}

async function ensureDocker() {
  setStep('docker', 'running', 'pinging daemon');
  try {
    await execa('docker', ['version'], { stdio: 'pipe' });
    setStep('docker', 'ok');
  } catch (err) {
    setStep('docker', 'fail', 'docker unavailable');
    throw new Error('Docker is not available. Please install/enable Docker first.');
  }
}

async function openDockerfileInEditor() {
  const editor = process.env.EDITOR || process.env.VISUAL || 'nano';
  const filePath = path.join(repoRoot, 'Dockerfile');
  const proc = execa(editor, [filePath], { stdio: 'inherit' });
  await proc;
}

async function ensureImage(imageName, { skipBuild, forceRebuild }) {
  setStep('image', 'running', imageName);
  const inspect = await execa('bash', ['-lc', `docker image inspect ${shellQuote(imageName)} >/dev/null 2>&1`], { reject: false });
  if (inspect.exitCode === 0 && !forceRebuild) {
    setStep('image', 'ok', 'found locally');
    return;
  }
  if (skipBuild) {
    setStep('image', 'fail', 'missing');
    throw new Error(`Image ${imageName} not found and --sd-no-build set.`);
  }
  addLog(`${forceRebuild ? 'Rebuilding' : 'Building'} image ${imageName} ...`);
  const build = execa('docker', ['build', '-t', imageName, '.'], { cwd: repoRoot });
  build.stdout?.on('data', addLog);
  build.stderr?.on('data', addLog);
  await build;
  setStep('image', 'ok', forceRebuild ? 'rebuilt' : 'built');
}

async function waitForContainer(name, timeoutMs = 20000) {
  const start = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const res = await execa('bash', ['-lc', `docker inspect -f '{{.State.Running}}' ${shellQuote(name)} 2>/dev/null`], { reject: false });
    if (res.exitCode === 0 && res.stdout.trim() === 'true') return;
    if (Date.now() - start > timeoutMs) throw new Error('Container did not reach running state');
    await delay(300);
  }
}

async function findOpenPort(preferred = DEFAULT_PORT, maxAttempts = 20) {
  for (let offset = 0; offset < maxAttempts; offset += 1) {
    const candidate = preferred + offset;
    const available = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', () => resolve(false));
      srv.listen(candidate, '127.0.0.1', () => {
        srv.close(() => resolve(true));
      });
    });
    if (available) return candidate;
  }
  throw new Error('Unable to find an open port for SSH');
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
    hostGid
  } = opts;

  setStep('container', 'running', `${name} @ ${sshPort}`);

  // Remove any stale container with the same name.
  await execa('bash', ['-lc', `docker rm -f ${shellQuote(name)} >/dev/null 2>&1 || true`]);

  const args = [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '--hostname',
    'safetydex',
    '--init',
    '-p',
    `${sshPort}:22`,
    '-v',
    `${workspace}:/workspace`,
    '-v',
    `${codexDir}:/home/${user}/.codex`,
    '-e',
    `HOST_UID=${hostUid}`,
    '-e',
    `HOST_GID=${hostGid}`,
    '-e',
    `CONTAINER_USER=${user}`,
    '-e',
    `CONTAINER_PASSWORD=${password}`,
    '-e',
    'WORKDIR=/workspace',
    image
  ];

  const run = execa('docker', args);
  run.stdout?.on('data', addLog);
  run.stderr?.on('data', addLog);
  const { stdout } = await run;
  const containerId = stdout.trim();

  await waitForContainer(name);
  setStep('container', 'ok', containerId.slice(0, 12));
  return containerId;
}

async function pickHostKey() {
  const candidates = [
    path.join(os.homedir(), '.ssh', 'id_ed25519'),
    path.join(os.homedir(), '.ssh', 'id_rsa')
  ];

  for (const key of candidates) {
    if (fs.existsSync(key) && fs.existsSync(`${key}.pub`)) {
      const publicKey = fs.readFileSync(`${key}.pub`, 'utf8').trim();
      return { privateKey: key, publicKey, generated: false, cleanup: null };
    }
  }

  if (!(await commandExists('ssh-keygen'))) {
    throw new Error('No SSH key found and ssh-keygen is not available to create one.');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safetydex-key-'));
  const keyPath = path.join(tmpDir, 'id_ed25519');
  const comment = `safetydex-${randomBytes(4).toString('hex')}`;
  await execa('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', comment, '-f', keyPath], { stdio: 'ignore' });
  const publicKey = fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
  const cleanup = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (err) {
      addLog(`warn: failed to remove temp key ${tmpDir}: ${err.message}`);
    }
  };
  return { privateKey: keyPath, publicKey, generated: true, cleanup };
}

async function injectAuthorizedKey(containerName, user, publicKey, hostUid, hostGid) {
  const authTemp = path.join(os.tmpdir(), `safetydex-auth-${Date.now()}.txt`);
  fs.writeFileSync(authTemp, `${publicKey}\n`, 'utf8');

  await execa('docker', ['exec', containerName, 'bash', '-lc', `mkdir -p /home/${shellQuote(user)}/.ssh`]);
  await execa('docker', ['cp', authTemp, `${containerName}:/home/${user}/.ssh/authorized_keys`]);
  await execa('docker', ['exec', containerName, 'bash', '-lc', `chown -R ${hostUid}:${hostGid} /home/${shellQuote(user)}/.ssh && chmod 700 /home/${shellQuote(user)}/.ssh && chmod 600 /home/${shellQuote(user)}/.ssh/authorized_keys`]);
  fs.rmSync(authTemp, { force: true });
}

async function waitForSshPort(port, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('connect', () => {
        socket.end();
        resolve(true);
      });
      socket.on('error', () => resolve(false));
    });
    if (ok) return;
    await delay(300);
  }
  throw new Error('Timed out waiting for SSH to become ready');
}

function sshCommonArgs(sshPort, keyPath) {
  return [
    '-p',
    String(sshPort),
    '-i',
    keyPath,
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'UserKnownHostsFile=/dev/null',
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'LogLevel=ERROR',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    `ConnectTimeout=${Math.ceil(SSH_CONNECT_TIMEOUT / 1000)}`
  ];
}

function tailLogs(containerName) {
  const proc = execa('docker', ['logs', '-f', '--tail', '50', containerName]);
  proc.stdout?.on('data', addLog);
  proc.stderr?.on('data', addLog);
  return proc;
}

async function verifySsh({ user, sshPort, keyPath }) {
  const baseArgs = [
    ...sshCommonArgs(sshPort, keyPath),
    '-o',
    'BatchMode=yes',
    `${user}@127.0.0.1`,
    'true'
  ];

  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const res = await execa('ssh', baseArgs, { stdio: 'pipe', reject: false });
    if (res.exitCode === 0) return;
    lastErr = res.stderr || res.stdout || `ssh auth failed (attempt ${attempt})`;
    addLog(lastErr);
    await delay(350);
  }
  throw new Error(`SSH authentication failed after retries. Last error: ${lastErr}`);
}

async function ensureCodexBinary(containerName) {
  const res = await execa('docker', ['exec', containerName, 'bash', '-lc', 'command -v codex >/dev/null 2>&1'], { reject: false });
  if (res.exitCode !== 0) {
    throw new Error('codex binary not found inside container. Install codex in the sandbox first.');
  }
}

async function launchCodex({ user, sshPort, keyPath, codexArgs }) {
  const defaultFlags = ['--yolo', '--search'];
  const mergedArgs = [...defaultFlags, ...codexArgs];
  const codexCmd = mergedArgs.length ? `codex ${mergedArgs.map(shellQuote).join(' ')}` : 'codex';
  const remote = `cd /workspace && ${codexCmd}`;
  const args = [...sshCommonArgs(sshPort, keyPath), '-tt', `${user}@127.0.0.1`, remote];
  await execa('ssh', args, { stdio: 'inherit' });
}

async function stopContainer(name) {
  await execa('bash', ['-lc', `docker stop ${shellQuote(name)} >/dev/null 2>&1 || true`], { reject: false });
}

async function main() {
  const { opts, codexArgs } = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const workspace = path.resolve(process.cwd());
  const codexDir = path.join(os.homedir(), '.codex');
  fs.mkdirSync(codexDir, { recursive: true });

  if (opts.editDockerfile) {
    await openDockerfileInEditor();
    return;
  }

  const hostUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const hostGid = typeof process.getgid === 'function' ? process.getgid() : 1000;
  const sshPort = opts.port || (await findOpenPort(DEFAULT_PORT));
  const containerName = opts.name || DEFAULT_NAME;
  const image = opts.image || DEFAULT_IMAGE;

  if (opts.dryRun) {
    console.log('Dry run — nothing started.');
    console.log(`Image: ${image}`);
    console.log(`Container: ${containerName}`);
    console.log(`Workspace: ${workspace}`);
    console.log(`SSH port: ${sshPort}`);
    console.log(`Codex args: ${codexArgs.join(' ') || '(none)'}`);
    return;
  }

  const cleanups = [];
  let logTail;

  const handleExit = async (signal) => {
    stopRenderLoop();
    if (logTail) logTail.kill('SIGTERM');
    await stopContainer(containerName);
    cleanups.forEach((fn) => fn && fn());
    if (signal) process.exit(1);
  };

  process.on('SIGINT', () => handleExit('SIGINT'));
  process.on('SIGTERM', () => handleExit('SIGTERM'));

  startRenderLoop();

  try {
    await ensureDocker();
    await ensureImage(image, { skipBuild: opts.skipBuild, forceRebuild: opts.forceRebuild });

    await startContainer({
      name: containerName,
      image,
      sshPort,
      workspace,
      codexDir,
      user: DEFAULT_USER,
      password: DEFAULT_PASSWORD,
      hostUid,
      hostGid
    });

    logTail = tailLogs(containerName);

    setStep('keys', 'running', 'copying');
    const keyInfo = await pickHostKey();
    if (keyInfo.cleanup) cleanups.push(keyInfo.cleanup);
    await injectAuthorizedKey(containerName, DEFAULT_USER, keyInfo.publicKey, hostUid, hostGid);
    setStep('keys', 'ok', keyInfo.generated ? 'temp key' : 'host key');

    setStep('ssh', 'running', `127.0.0.1:${sshPort}`);
    await waitForSshPort(sshPort);
    await verifySsh({ user: DEFAULT_USER, sshPort, keyPath: keyInfo.privateKey });
    setStep('ssh', 'ok');

    setStep('codex', 'running', codexArgs.join(' ') || 'codex');
    try {
      await ensureCodexBinary(containerName);
    } catch (checkErr) {
      setStep('codex', 'fail', 'missing binary');
      stopRenderLoop();
      console.error(chalk.red(checkErr.message));
      console.error(chalk.yellow('Next steps:'));
      console.error(`  docker exec -it ${containerName} bash`);
      console.error('  # install codex inside the container, then re-run safetydex');
      console.error(chalk.gray(`Container left running: ${containerName} (ssh -p ${sshPort} ${DEFAULT_USER}@127.0.0.1)`));
      // Leave container up for manual install; do not stop here.
      return;
    }
    render();
    stopRenderLoop();
    console.log(chalk.cyan(`Connecting to ${DEFAULT_USER}@127.0.0.1:${sshPort} ...`));
    await launchCodex({ user: DEFAULT_USER, sshPort, keyPath: keyInfo.privateKey, codexArgs });
    setStep('codex', 'ok');
  } catch (err) {
    setStep('codex', 'fail', err.message);
    stopRenderLoop();
    console.error(chalk.red(err.message));
    await handleExit();
    process.exitCode = 1;
    return;
  }

  if (!opts.keep) {
    await stopContainer(containerName);
  } else {
    console.log(chalk.yellow(`Container left running: ${containerName} (ssh on ${sshPort})`));
  }
  if (logTail) logTail.kill('SIGTERM');
  cleanups.forEach((fn) => fn && fn());
}

main().catch((err) => {
  stopRenderLoop();
  console.error(chalk.red(err.message || err));
  process.exit(1);
});
