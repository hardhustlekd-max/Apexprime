FROM node:22-bookworm-slim AS builder

WORKDIR /app

ENV NODE_ENV=development
ENV npm_config_engine_strict=false

# Native build toolchain for better-sqlite3 fallback compilation
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund || npm install --include=dev --no-audit --no-fund

# Ensure architecture-matched native binaries exist even when package-lock.json was generated on linux-x64
# and Railway builds on linux-arm64 (or vice versa), and verify better-sqlite3 native binding compiles cleanly.
RUN node -e '\
  const fs = require("fs"); \
  const path = require("path"); \
  const { execSync } = require("child_process"); \
  const readVer = (pkg) => { \
    const pkgJson = path.join("node_modules", pkg, "package.json"); \
    return fs.existsSync(pkgJson) ? JSON.parse(fs.readFileSync(pkgJson, "utf8")).version : null; \
  }; \
  const ensurePkg = (pkg, ver) => { \
    if (!ver) return; \
    const target = path.join("node_modules", ...pkg.split("/")); \
    if (!fs.existsSync(target)) { \
      console.log("[Docker] Installing platform native binary:", pkg + "@" + ver); \
      execSync("npm install --no-save --no-audit --no-fund --ignore-scripts " + pkg + "@" + ver, { stdio: "inherit" }); \
    } \
  }; \
  if (process.platform === "linux" && process.arch === "arm64") { \
    ensurePkg("@esbuild/linux-arm64", readVer("esbuild")); \
    ensurePkg("@rollup/rollup-linux-arm64-gnu", readVer("rollup")); \
    ensurePkg("@tailwindcss/oxide-linux-arm64-gnu", readVer("@tailwindcss/oxide")); \
    ensurePkg("lightningcss-linux-arm64-gnu", readVer("lightningcss")); \
  } else if (process.platform === "linux" && process.arch === "x64") { \
    ensurePkg("@esbuild/linux-x64", readVer("esbuild")); \
    ensurePkg("@rollup/rollup-linux-x64-gnu", readVer("rollup")); \
    ensurePkg("@tailwindcss/oxide-linux-x64-gnu", readVer("@tailwindcss/oxide")); \
    ensurePkg("lightningcss-linux-x64-gnu", readVer("lightningcss")); \
  } \
  try { \
    const Database = require("better-sqlite3"); \
    const db = new Database(":memory:"); \
    db.close(); \
  } catch (err) { \
    console.log("[Docker] Rebuilding better-sqlite3 native binding for", process.arch); \
    execSync("npm rebuild better-sqlite3 --no-audit --no-fund", { stdio: "inherit" }); \
  }'

COPY . .
RUN mkdir -p data \
  && NODE_OPTIONS="--max-old-space-size=1024" npm run build \
  && rm -rf dist/server.cjs.map dist/assets/aistudio \
  && npm prune --omit=dev --no-audit --no-fund \
  && rm -rf node_modules/lucide-react node_modules/react-dom node_modules/scheduler node_modules/framer-motion node_modules/motion node_modules/motion-dom node_modules/motion-utils node_modules/tslib node_modules/html-to-image \
  && rm -rf node_modules/better-sqlite3/deps node_modules/better-sqlite3/src node_modules/better-sqlite3/build/Release/obj.target \
  && rm -rf /root/.npm /tmp/*

FROM node:22-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
# perf/free-tier: single heap-limit source of truth. HEAP_LIMIT_MB is read by
# both `npm start` (package.json) and the CMD below; the old 192 MB npm flag
# and 320 MB NODE_OPTIONS disagreed and the Dockerfile bypassed npm start, so
# the 192 MB value was dead. Default 320 MB: Railway Free is a 512 MB
# container, so the heap must stay well under the container cap. The 1024 MB
# NODE_OPTIONS in the builder stage is build-time only and untouched.
ENV HEAP_LIMIT_MB=320
ENV LOW_MEMORY_MODE=1

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
# NOTE: data/ is intentionally NOT copied into the runner image, and there
# is intentionally NO /app/data directory in the runner image at all. The
# SQLite databases live ONLY on the Railway volume mounted at /data (see
# src/core/dataDir.ts): the app refuses to start on Railway unless the
# volume is mounted at exactly /data, and no bundled database is seeded
# from the image (.dockerignore excludes data/*.db). Do NOT re-add a
# mkdir -p /app/data here — a plain /app/data directory is ephemeral
# container storage, and the app must never be able to mistake it for a
# volume.
RUN test -f /app/dist/index.html \
  && test -f /app/dist/server.cjs \
  && node -e "for (const m of ['express', 'compression', 'better-auth', 'react']) require(m); const Database = require('better-sqlite3'); const db = new Database(':memory:'); db.close(); console.log('[Docker] Production runner verified on', process.platform, process.arch);"

EXPOSE 3000

CMD ["sh", "-c", "exec node --max-old-space-size=${HEAP_LIMIT_MB:-320} --expose-gc dist/server.cjs"]
