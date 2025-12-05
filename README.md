# dodex (docker codex)

Run codex inside a disposable Docker container with a tmux wrapper and automatic guard checkpoints.

## Install
```
npm install
npm link        # or: npm install -g .
```

## Quick use
```
dodex               # run codex --yolo --search in the sandbox
dodex --sd-dry-run                   # show plan only
dodex --sd-image mytag -- --help     # custom image, pass flags through
```
All non `--sd-*` flags are forwarded to codex.

## CLI flags
- `--sd-image <name>`        Docker image (default `dodex:latest`)
- `--sd-name <name>`         Container name (default random `dodex-<xxxxxx>`)
- `--sd-port <port>`         Host SSH port (default 4022 or next free)
- `--sd-rebuild`             Force rebuild image
- `--sd-no-build`            Skip build even if missing
- `--sd-edit`                Open Dockerfile in $EDITOR then exit
- `--sd-keep`                Leave container running after exit
- `--sd-dry-run`             Print plan, do nothing
- `--sd-no-guard`            Disable checkpoints
- `--sd-reset-guard`         Wipe guard history (re-init) before starting
- `--sd-clean`               Remove .dodex and .workspace-guard on exit
- `--sd-wrap tmux|none`      (default tmux)
- `--sd-help`, `-h`          Show wrapper help

Env overrides: `DODEX_IMAGE`, `DODEX_CONTAINER`, `DODEX_USER`, `DODEX_PASSWORD`, `DODEX_PORT`, `DODEX_WRAP`
Defaults: if no name is given, each run uses a fresh random container name to allow multiple concurrent dodex instances.

## Features
- Container sandbox: Ubuntu 22.04, Node 20, SSH; mounts cwd to `/workspace`, mounts `~/.codex`, matches host UID/GID.
- tmux wrapper (default):
  - Hotkeys: Ctrl-g guard, Ctrl-p ports, Ctrl-l logs, Ctrl-s shell, Ctrl-h help, Ctrl-a AFK toggle, Ctrl-q close/quit, Esc close popup.
  - Status bar: grey normal, yellow when AFK; right side shows `AFK <hh:mm:ss/off> sent:<n>`.
- AFK mode: stored in `@dodex_afk`; while on, each turn sends a random nudge from a preset list and increments `sent`.
- Guard checkpoints: `.workspace-guard` snapshots on each codex turn (view via Ctrl-g). Masked inside container.
  - Skip commits when only `.dodex/` files change; `--sd-reset-guard` wipes prior history.
- Ports/logs helpers: Ctrl-p lists ports and opens SSH tunnels; Ctrl-l tails Docker logs.
- Notify hook: sets `/workspace/.dodex/notify.sh` to capture agent turn events.
- Wrap modes: tmux popups if tmux≥3.2; --sd-wrap=none` falls back to plain ssh.
- Lifecycle: injects SSH key, runs codex, stops container on exit unless `--sd-keep`; `--sd-dry-run` shows what would happen.

## Requirements
- Node.js 18+, Docker 24+ running, tmux.
- lazygit optional for guard view.
