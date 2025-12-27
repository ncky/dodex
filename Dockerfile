FROM ubuntu:22.04

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    gnupg \
    openssh-server \
    sudo \
    python3 \
    python3-venv \
    python3-pip \
    pipx \
    bash \
    tmux \
    build-essential && \
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && \
    apt-get install -y --no-install-recommends nodejs && \
    npm install -g @openai/codex && \
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /var/run/sshd /opt/dodex

# Rust toolchain (minimal profile) for the user
ENV CARGO_HOME=/home/coder/.cargo
ENV RUSTUP_HOME=/home/coder/.rustup
RUN mkdir -p "$CARGO_HOME" "$RUSTUP_HOME"

RUN curl https://sh.rustup.rs -sSf | sh -s -- -y --profile minimal && \
    echo 'source "$HOME/.cargo/env"' >> /home/coder/.bashrc
ENV PATH="/home/coder/.cargo/bin:${PATH}"

RUN npm cache clean --force \
    && npm install -g @openai/codex@latest \
    && npm cache clean --force

RUN python3 -m pip install --no-cache-dir --upgrade pip && \
    python3 -m pip install --no-cache-dir uv pipx

COPY entrypoint.sh /opt/dodex/entrypoint.sh
RUN chmod +x /opt/dodex/entrypoint.sh

ENV LANG=C.UTF-8
ENV NODE_NO_WARNINGS=1
ENV PATH="/root/.local/bin:${PATH}"

EXPOSE 22
WORKDIR /workspace

CMD ["/opt/dodex/entrypoint.sh"]
