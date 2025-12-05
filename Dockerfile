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

COPY entrypoint.sh /opt/dodex/entrypoint.sh
RUN chmod +x /opt/dodex/entrypoint.sh

ENV LANG=C.UTF-8
ENV NODE_NO_WARNINGS=1
ENV PATH="/root/.local/bin:${PATH}"

EXPOSE 22
WORKDIR /workspace

CMD ["/opt/dodex/entrypoint.sh"]
