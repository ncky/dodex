#!/usr/bin/env bash
set -euo pipefail

USER_NAME="${CONTAINER_USER:-coder}"
USER_PASSWORD="${CONTAINER_PASSWORD:-dodex}"
HOST_UID="${HOST_UID:-1000}"
HOST_GID="${HOST_GID:-1000}"
WORKDIR="${WORKDIR:-/workspace}"

umask 0002
mkdir -p /var/run/sshd
ssh-keygen -A >/dev/null 2>&1

# Create group/user matching host ids for friendlier workspace permissions.
if ! getent group "${HOST_GID}" >/dev/null; then
  groupadd -g "${HOST_GID}" "${USER_NAME}" || groupadd -g "${HOST_GID}" dodexgroup || true
fi

if ! id -u "${USER_NAME}" >/dev/null 2>&1; then
  useradd -m -u "${HOST_UID}" -g "${HOST_GID}" -s /bin/bash "${USER_NAME}"
fi

# The image can create /home/coder during build (e.g. Rust toolchain), leaving it root-owned.
# Ensure the runtime user owns their home dir so tools can write caches (e.g. uv -> ~/.cache/uv).
HOME_DIR="$(getent passwd "${USER_NAME}" | cut -d: -f6 || true)"
HOME_DIR="${HOME_DIR:-/home/${USER_NAME}}"
mkdir -p "${HOME_DIR}/.cache"
chown "${USER_NAME}:${HOST_GID}" "${HOME_DIR}"
chown "${USER_NAME}:${HOST_GID}" "${HOME_DIR}/.cache"

echo "${USER_NAME}:${USER_PASSWORD}" | chpasswd

if command -v sudo >/dev/null 2>&1; then
  echo "${USER_NAME} ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-dodex
  chmod 440 /etc/sudoers.d/90-dodex
fi

# Configure git identity for the container user (avoids "Author identity unknown").
GIT_NAME="${DODEX_GIT_NAME:-${SAFETYDEX_GIT_NAME:-Dodex}}"
GIT_EMAIL="${DODEX_GIT_EMAIL:-${SAFETYDEX_GIT_EMAIL:-dodex@local}}"
if command -v git >/dev/null 2>&1; then
  if command -v sudo >/dev/null 2>&1; then
    sudo -u "${USER_NAME}" -H git config --global user.name "${GIT_NAME}" || true
    sudo -u "${USER_NAME}" -H git config --global user.email "${GIT_EMAIL}" || true
  else
    HOME="/home/${USER_NAME}" git config --global user.name "${GIT_NAME}" || true
    HOME="/home/${USER_NAME}" git config --global user.email "${GIT_EMAIL}" || true
    chown "${USER_NAME}:${HOST_GID}" "/home/${USER_NAME}/.gitconfig" 2>/dev/null || true
  fi
fi

# SSHD config tweaks
sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' /etc/ssh/sshd_config
sed -i 's/^#\?PermitRootLogin .*/PermitRootLogin no/' /etc/ssh/sshd_config
sed -i 's/^#\?PubkeyAuthentication .*/PubkeyAuthentication yes/' /etc/ssh/sshd_config
grep -q '^ClientAliveInterval' /etc/ssh/sshd_config || echo 'ClientAliveInterval 60' >> /etc/ssh/sshd_config
grep -q '^ClientAliveCountMax' /etc/ssh/sshd_config || echo 'ClientAliveCountMax 5' >> /etc/ssh/sshd_config
grep -q '^AllowUsers' /etc/ssh/sshd_config || echo "AllowUsers ${USER_NAME}" >> /etc/ssh/sshd_config
grep -q '^LogLevel' /etc/ssh/sshd_config || echo 'LogLevel VERBOSE' >> /etc/ssh/sshd_config

mkdir -p "${WORKDIR}"
chown -R "${USER_NAME}:${HOST_GID}" "${WORKDIR}"

if [ -d "/home/${USER_NAME}/.codex" ]; then
  chown -R "${USER_NAME}:${HOST_GID}" "/home/${USER_NAME}/.codex"
fi

# Ensure config.toml exists and contains trusted project settings for /workspace.
CONFIG_DIR="/home/${USER_NAME}/.codex"
CONFIG_FILE="${CONFIG_DIR}/config.toml"
mkdir -p "${CONFIG_DIR}"
touch "${CONFIG_FILE}"
if ! grep -q 'projects.\"/workspace\"' "${CONFIG_FILE}"; then
  cat <<'EOF' >> "${CONFIG_FILE}"
[projects."/workspace"]
trust_level = "trusted"
approval_policy = "never"
sandbox_mode = "danger-full-access"
EOF
fi
chown -R "${USER_NAME}:${HOST_GID}" "${CONFIG_DIR}"

# Ensure notify artifacts exist inside workspace (host-mounted), matching dodex.js
DODEX_DIR="/workspace/.dodex"
NOTIFY_LOG="${DODEX_DIR}/notify.log"
NOTIFY_SCRIPT="${DODEX_DIR}/turn_end.py"
mkdir -p "${DODEX_DIR}"
cat <<'EOF' > "${NOTIFY_SCRIPT}"
#!/usr/bin/env python3
import json, sys, pathlib

LOG_PATH = pathlib.Path("/workspace/.dodex/notify.log")

def parse_payload():
    raw = sys.argv[-1] if len(sys.argv) >= 2 else sys.stdin.read()
    raw = (raw or "").strip()

    if raw.startswith("+"):
        raw = raw[1:].lstrip()

    return json.loads(raw)

def main():
    try:
        payload = parse_payload()
    except Exception:
        return

    event_type = payload.get("type") or "agent-turn-complete"
    if event_type != "agent-turn-complete":
        return

    msg = (
        payload.get("last-assistant-message")
        or payload.get("last_assistant_message")
        or payload.get("last")
        or payload.get("summary")
        or ""
    )

    out = {"type": "agent-turn-complete", "last-assistant-message": msg}
    line = json.dumps(out, ensure_ascii=False)

    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(line + "\n")

if __name__ == "__main__":
    main()
EOF
chmod +x "${NOTIFY_SCRIPT}"
touch "${NOTIFY_LOG}"
chown -R "${USER_NAME}:${HOST_GID}" "${DODEX_DIR}"

export HOME="/home/${USER_NAME}"
cd "${WORKDIR}"

exec /usr/sbin/sshd -D -e
