# Safetydex

Run `codex` inside an isolated Ubuntu container with one command. `safetydex` builds/starts a default sandbox, streams the Docker logs in a small TUI (matching the Codex dot spinner vibe) while it boots, injects your SSH key, then opens an SSH session that immediately runs `codex` with your flags. When you exit, the container stops and the workspace mount is cleaned up.

## Why
- Avoid running risky Codex flags (e.g. `--yolo --search`) directly on the host.
- Keep the UX the same as `codex` while ensuring everything happens in a disposable box.
- Reuse your host `~/.codex` config inside the container.

## Prerequisites
- Node.js 18+ on the host.
- Docker 24+ with the Compose plugin (daemon running).
- SSH client + `ssh-keygen` (for automatic key auth).

## Install
```bash
npm install
npm link       # exposes the `safetydex` binary locally
# or: npm install -g .
```

## Usage
```bash
# Forward everything to codex inside the sandbox
safetydex --yolo --search

# Show planned actions only
safetydex --sd-dry-run

# Custom image / container name / port
safetydex --sd-image mytag:latest --sd-name safetydex-dev --sd-port 4222 -- --help
```

All flags *not* starting with `--sd-` are forwarded to `codex`.

## What it does
1. Ensures the `safetydex:latest` image exists (builds from the local `Dockerfile` if missing).
2. Runs a container (default `safetydex-default`) with:
   - Ubuntu 22.04, Node 20, Python 3, git, curl, sudo.
   - SSH server on container port 22, host-mapped to an available port (default 4022).
   - Host cwd mounted to `/workspace`.
   - Host `~/.codex` mounted to `/home/coder/.codex`.
   - Workspace chowned to host UID/GID for friendly file perms.
3. Streams Docker logs in a TUI until SSH is ready, injects your SSH public key, then opens an SSH session and runs `codex` inside `/workspace`.
4. On exit, stops the container (unless `--sd-keep`).

## CLI flags (wrapper)
- `--sd-image <name>`: Docker image to use (default `safetydex:latest`).
- `--sd-name <name>`: Container name (default `safetydex-default`).
- `--sd-port <port>`: Host port for SSH (default 4022 or next free).
- `--sd-rebuild`: Force a Docker build before running (rebuilds even if the image exists).
- `--sd-edit`: Open the Dockerfile in your `$EDITOR` and exit.
- `--sd-keep`: Leave the container running after exiting SSH.
- `--sd-no-build`: Do not build the image if it is missing.
- `--sd-dry-run`: Print the planned config without starting anything.
- `--sd-no-guard`: Disable auto workspace checkpoints on Codex turn complete.
- `--sd-wrap <mode>`: Wrap the session with `tmux|stmux|none|auto` (default `tmux`). In tmux mode: Codex runs full-screen; hotkeys `Ctrl-g` (lazygit guard popup), `Ctrl-p` (ports/tunnels popup), `Ctrl-l` (container logs), `Ctrl-h` (help), `Ctrl-q` (quit). Uses tmux `display-popup` if available (tmux ≥3.2), otherwise falls back to split panes. Requires `tmux` on the host; lazygit optional but recommended.
- `--sd-help` / `-h`: Show help.

Environment overrides: `SAFETYDEX_IMAGE`, `SAFETYDEX_CONTAINER`, `SAFETYDEX_USER`, `SAFETYDEX_PASSWORD`, `SAFETYDEX_PORT`.

## Container image
`Dockerfile` builds a minimal Ubuntu sandbox with:
- Node 20 (NodeSource) + global `@openai/codex`, Python 3 + pip/pipx, git, curl, sudo, build-essential.
- OpenSSH server with a non-root user (`coder`, password `safetydex` by default).
- Simple entrypoint (`entrypoint.sh`) that aligns UID/GID to the host and tightens SSH config.
- Autogenerates `/workspace/.safetydex/notify.sh` + `notify.log` to capture Codex notify events.

## Workspace guard (auto checkpoints)
- A lightweight guard repo lives at `./.workspace-guard` in your workspace (host side). It is masked inside the container so the agent cannot tamper with it.
- When enabled (default), safetydex sets Codex `notify` to `/workspace/.safetydex/notify.sh`.
- On every Codex `agent-turn-complete`, safetydex snapshots the workspace into the guard repo.
- You can disable this with `--sd-no-guard`.

## Host tools
- Install tmux/lazygit on Debian/Ubuntu: `scripts/install-host-tools.sh` (uses sudo + apt-get).
- On macOS: `brew install tmux lazygit`.
- On Arch: `pacman -S tmux lazygit`.
## Notes
- If you have no SSH key, `safetydex` generates a temporary one (cleaned up after).
- Hit `Ctrl+C` to abort; the container will be stopped automatically.
- To keep the container for debugging, add `--sd-keep` and reconnect with `ssh -p <port> coder@127.0.0.1`.
