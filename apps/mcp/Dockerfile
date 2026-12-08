FROM node:20-alpine

WORKDIR /app

RUN corepack enable

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY apps/mcp/package.json ./apps/mcp/
COPY packages/shared/package.json ./packages/shared/
COPY packages/markdown-wasm/pkg/package.json ./packages/markdown-wasm/pkg/

RUN pnpm install --frozen-lockfile

COPY packages/shared ./packages/shared
COPY packages/markdown-wasm ./packages/markdown-wasm
COPY apps/mcp ./apps/mcp

RUN cd packages/shared && pnpm run build
RUN pnpm --filter @insync/mcp build

WORKDIR /app/apps/mcp
EXPOSE 4002

CMD ["pnpm", "run", "start"]
