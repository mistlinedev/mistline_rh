# Veilstop agent image for the Phala Cloud TEE (Intel TDX through dstack).
# Build from the repository root: docker build -f agent/Dockerfile -t veilstop-agent .
# The image digest goes into agent/docker-compose.tee.yaml, whose hash the agent contract approves.
FROM node:22.22.0-slim@sha256:dd9d21971ec4395903fa6143c2b9267d048ae01ca6d3ea96f16cb30df6187d94
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY agent/package.json agent/
COPY ops/package.json ops/
RUN npm ci --omit=dev --workspace @veilstop/agent --ignore-scripts && npm cache clean --force

COPY packages/shared/src packages/shared/src
COPY agent/src agent/src
COPY deployments deployments

WORKDIR /app/agent
EXPOSE 3140
# Runs as root so the agent can reach /var/run/dstack.sock, as in the Shade Agent template.
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/index.ts"]
