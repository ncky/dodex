#!/usr/bin/env bash
set -euo pipefail

if ! command -v sudo >/dev/null 2>&1; then
  echo "sudo is required to install host tools" >&2
  exit 1
fi

if command -v apt-get >/dev/null 2>&1; then
  echo "Installing tmux and lazygit via apt-get..."
  sudo apt-get update
  sudo apt-get install -y tmux lazygit
else
  echo "Please install tmux and lazygit with your package manager (apt/brew/pacman)." >&2
  exit 1
fi

echo "Done."
