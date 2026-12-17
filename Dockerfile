# AI RPG Engine — CLI image.
# Self-contained: builds the monorepo from source and exposes the `ai-rpg-engine`
# CLI as the entrypoint. `docker run ghcr.io/mcp-tool-shop-org/ai-rpg-engine --help`.

# Pinned to node:24: ci.yml's test matrix covers Node 22 (gate runner) and 24
# (current LTS). This image tracks the production LTS the matrix actually
# exercises — do not bump ahead of ci.yml.
#
# Digest last verified 2026-10-15 against Docker Hub tag 24-bookworm-slim
# (Node 24.22.0, index sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5,
# linux/amd64 + linux/arm64). Tracked via .github/dependabot.yml (open-pull-requests-limit: 0) —
# re-verify this digest when bumping Node 24.

# --- build stage: compile the whole workspace ---
FROM node:24-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY packages ./packages
COPY templates ./templates
RUN npm ci
RUN npm run build

# --- runtime stage: prod deps + built dist only ---
FROM node:24-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS runtime
WORKDIR /app
# GIT_SHA is the CI build-arg (github.sha). VCS_REF is the OCI alias; created
# is SOURCE_DATE_EPOCH (ISO-8601 from the workflow when set).
ARG GIT_SHA=unknown
ARG VCS_REF
ARG SOURCE_DATE_EPOCH
LABEL org.opencontainers.image.source="https://github.com/mcp-tool-shop-org/ai-rpg-engine"
LABEL org.opencontainers.image.revision="${GIT_SHA}"
LABEL org.opencontainers.image.created="${SOURCE_DATE_EPOCH}"
ENV NODE_ENV=production
# Bring the built workspace (each package's dist/) + manifests, then install only
# production deps (this re-creates the @ai-rpg-engine/* workspace symlinks the CLI
# resolves at runtime). No dev tooling (typescript/vitest) ships in the image.
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/packages ./packages
COPY --from=build /app/templates ./templates
RUN npm ci --omit=dev --ignore-scripts

# The 2026-08-30 node:24-bookworm-slim digest shipped libpcre2 10.42-1;
# 10.42-1+deb12u1 closes CVE-2026-86145 / 89157 / 89161 (Trivy HIGH, fixed).
# The 2026-10-15 digest still ships perl-base 5.36.0-7+deb12u3; deb12u4 closes
# CVE-2026-13221 / 8376 / 42496 / 42497 / 48962 / 57432 / 57433 (Trivy HIGH and
# CRITICAL, fixed; 42496 / 42497 are perl's Archive::Tar). docker-smoke fails the
# job on fixable HIGH/CRITICAL OS packages. apt / libapt-pkg6.0 2.6.1 (CVE-2026-109518,
# HIGH, remote code execution via hard link reuse; fixed in 2.6.2) ship in the same
# digest. The same digest also ships libpam-modules / libpam-modules-bin /
# libpam-runtime / libpam0g 1.5.2-6+deb12u2 (CVE-2025-6020, HIGH, PAM path
# traversal; fixed in 1.5.2-6+deb12u3), libzstd1 1.5.4+dfsg2-5 (CVE-2026-124851,
# HIGH; fixed in 1.5.4+dfsg2-5+deb12u1), and zlib1g 1:1.2.13.dfsg-1
# (CVE-2026-85091, HIGH; fixed in 1:1.2.13.dfsg-1+deb12u1), util-linux /
# util-linux-extra / bsdutils / mount / libblkid1 / libmount1 / libsmartcols1 /
# libuuid1 2.38.1-5+deb12u3 (CVE-2026-53613, HIGH; fixed in 2.38.1-5+deb12u4),
# libc6 / libc-bin 2.36-9+deb12u14 (CVE-2026-136270, HIGH; fixed in
# 2.36-9+deb12u15), and login / passwd 1:4.13+dfsg1-1+deb12u2
# (CVE-2026-150246, HIGH; fixed in 1:4.13.1+dfsg1-0+deb12u1). Drop a package from the list below once the base digest
# carries its fix.
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends --only-upgrade \
      libpcre2-8-0 perl-base apt libapt-pkg6.0 \
      libpam-modules libpam-modules-bin libpam-runtime libpam0g \
      libzstd1 zlib1g \
      bsdutils libblkid1 libmount1 libsmartcols1 libuuid1 mount util-linux util-linux-extra \
      libc-bin libc6 \
      login passwd \
 && rm -rf /var/lib/apt/lists/*
USER node
ENTRYPOINT ["node", "/app/packages/cli/dist/bin.js"]
CMD ["--help"]
