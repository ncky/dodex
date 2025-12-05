#!/usr/bin/env bash
set -euo pipefail

USER_NAME="${CONTAINER_USER:-coder}"
USER_PASSWORD="${CONTAINER_PASSWORD:-safetydex}"
HOST_UID="${HOST_UID:-1000}"
HOST_GID="${HOST_GID:-1000}"
WORKDIR="${WORKDIR:-/workspace}"

umask 0002
mkdir -p /var/run/sshd
ssh-keygen -A >/dev/null 2>&1

# Create group/user matching host ids for friendlier workspace permissions.
if ! getent group "${HOST_GID}" >/dev/null; then
  groupadd -g "${HOST_GID}" "${USER_NAME}" || groupadd -g "${HOST_GID}" safetydexgroup || true
fi

if ! id -u "${USER_NAME}" >/dev/null 2>&1; then
  useradd -m -u "${HOST_UID}" -g "${HOST_GID}" -s /bin/bash "${USER_NAME}"
fi

echo "${USER_NAME}:${USER_PASSWORD}" | chpasswd

if command -v sudo >/dev/null 2>&1; then
  echo "${USER_NAME} ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-safetydex
  chmod 440 /etc/sudoers.d/90-safetydex
fi

# SSHD config tweaks
sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication yes/' /etc/ssh/sshd_config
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

# Ensure notify script exists inside workspace (host-mounted)
SAFETYDEX_DIR="/workspace/.safetydex"
NOTIFY_LOG="${SAFETYDEX_DIR}/notify.log"
NOTIFY_SCRIPT="${SAFETYDEX_DIR}/notify.sh"
mkdir -p "${SAFETYDEX_DIR}"
if [ ! -f "${NOTIFY_SCRIPT}" ]; then
cat <<'EOF' > "${NOTIFY_SCRIPT}"
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$1" >> /workspace/.safetydex/notify.log
EOF
  chmod +x "${NOTIFY_SCRIPT}"
fi
touch "${NOTIFY_LOG}"
chown -R "${USER_NAME}:${HOST_GID}" "${SAFETYDEX_DIR}"

export HOME="/home/${USER_NAME}"
cd "${WORKDIR}"

exec /usr/sbin/sshd -D -e
