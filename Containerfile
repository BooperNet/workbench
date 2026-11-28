FROM docker.io/library/node:26-trixie-slim

# Tools the agent needs for ordinary repo work. gh comes from GitHub's apt repo.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git gnupg less openssh-client procps ripgrep tmux \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# Claude Code lives in the image (root-owned). Update by rebuilding, not in place:
# the root filesystem is read-only at runtime.
ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && npm cache clean --force

RUN useradd --create-home --uid 10001 --shell /bin/bash agent \
 && mkdir -p /workspace \
 && chown agent:agent /workspace

COPY --chmod=0755 scripts/entrypoint.sh scripts/rc-loop.sh /usr/local/bin/

ENV DISABLE_AUTOUPDATER=1 \
    WORKBENCH_DIR=/workspace/trial \
    WORKBENCH_NAME=workbench

USER 10001:10001
WORKDIR /workspace

CMD ["/usr/local/bin/entrypoint.sh"]
