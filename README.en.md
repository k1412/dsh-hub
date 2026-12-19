# DSH Hub (Ultra-Thin Tailscale Edition)

English | [中文](README.md)

[![License](https://img.shields.io/github/license/k1412/dsh-hub)](LICENSE)

**A minimal, zero-database, zero-node-plugin public Tailscale gateway for DeepSeek Harness.**

`dsh-hub` runs as a single-package Node.js service on a host inside your Tailnet and performs exactly three jobs:

1. **Perimeter Authentication**: Enforces the origin protection secret (default `x-dsh-origin-secret`) first on every HTTP and WebSocket request (including `/healthz`), followed by Cloudflare Access JWT verification (`Cf-Access-Jwt-Assertion` + operator email allowlist).
2. **Root Navigation Portal (`https://hub.example.com`)**: Concurrently probes statically configured Tailscale node addresses for reachability, HTTP status, and RTT latency, linking each node to its own origin (`https://<node>.hub.example.com`). Unreachable nodes return a self-contained offline HTML page (`503`) without leaking upstream Tailscale IPs or ports.
3. **Subdomain Reverse Proxy (`https://<node>.hub.example.com`)**: Streams HTTP requests and responses (including SSE and `100-continue`) plus raw WebSocket upgrades (`/api/remote.mux`, etc.) while preserving external `Host` and `Origin` so upstream `dsh 0.3.0-rc.4 --trusted-host` validation passes natively.

> Built for an individual or single trusted operator. Each node runs unmodified official `dsh web` with zero Cordis gateway plugins, custom outbound tunnels, or SQLite pairing databases.

## Architecture

| Layer | Responsibility | Boundary |
| --- | --- | --- |
| Edge Proxy / Cloudflare Tunnel | Terminates TLS, enforces Access login, injects origin secret header | Communicates with Hub using `DSH_HUB_ORIGIN_SECRET` to prevent direct origin bypass |
| `dsh-hub` (Single Package) | Origin secret + CF Access verification, bounded node probing, portal & HTTP/WS proxy | Static `nodes.yaml` with throttled `mtime+size` hot-reload; zero database or credential storage |
| Node (`dsh 0.3.0-rc.4`) | Official `dsh web` owning sessions, models, pairing approval, and signed auth cookies | Binds directly to its Tailscale IP and trusts its subdomain via `--trusted-host` |

## Quick Start

### 1. Configure Each Node (Native `dsh 0.3.0-rc.4`)

With zero gateway plugins installed, bind `dsh web` directly to the node's Tailscale IP and allow its public subdomain:

```sh
dsh web --no-open \
  --host 100.64.0.10 \
  --port 3081 \
  --public-url https://home.hub.example.com/ \
  --trusted-host home.hub.example.com
```

In a systemd user unit, configure `After=network-online.target` and `Restart=on-failure` so `dsh web` starts reliably once Tailscale is up.

### 2. Prepare Node Inventory and Environment

Copy the public templates and edit them for your Tailnet:

```sh
cp deploy/nodes.example.yaml deploy/nodes.yaml
cp deploy/.env.example deploy/.env
chmod 600 deploy/.env
```

Edit `deploy/nodes.yaml` (hot-reloaded automatically on `mtime` / `size` changes, invalidating the probe cache):

```yaml
nodes:
  - id: home
    name: Home Workstation
    description: Desktop DSH node over Tailscale
    upstream: http://100.64.0.10:3081
    probePath: /
```

Edit `deploy/.env`:

- `DSH_HUB_PUBLIC_URL`: Root portal origin (for example `https://hub.example.com`).
- `DSH_HUB_CF_TEAM_DOMAIN`, `DSH_HUB_CF_AUDIENCE`, `DSH_HUB_OPERATOR_EMAILS`: Cloudflare Access application settings and email allowlist (fail-closed at startup if incomplete or missing).
- `DSH_HUB_ORIGIN_SECRET`: Random secret (>= 32 non-whitespace characters) injected by your edge proxy / Cloudflare Tunnel into `DSH_HUB_ORIGIN_SECRET_HEADER` (default `x-dsh-origin-secret`). Alternatively, provide these fields via a JSON file at `DSH_HUB_AUTH_FILE`.

### 3. Deploy with Docker Compose (Default Port `12019`)

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build
```

Key defaults in `deploy/compose.yaml`:

- `network_mode: host`: Lets the container reach Tailscale node IPs directly over the host Tailnet.
- Listens on `127.0.0.1:12019` by default (override with `DSH_HUB_HOST` / `DSH_HUB_PORT`).
- Runs as non-root `10001:10001` with `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, `tmpfs: /tmp`, and `./nodes.yaml:/app/nodes.yaml:ro`.
- Built-in `HEALTHCHECK` reads `DSH_HUB_ORIGIN_SECRET` (or `DSH_HUB_AUTH_FILE`), respects `DSH_HUB_ORIGIN_SECRET_HEADER`, and probes `127.0.0.1` when `DSH_HUB_HOST` is wildcard/unset.

### 4. Local Development and Verification

Requires Node.js 22.19+ or 24+ and `pnpm`:

```sh
pnpm install --frozen-lockfile
pnpm run check
```

`pnpm run check` sequentially runs `typecheck`, `lint`, `test`, `build`, `docs:check`, and `repo:check`.

To run the real `dsh 0.3.0-rc.4` end-to-end test suite against a live node:

```sh
DSH_REAL_NODE_URL=http://100.64.0.10:3081 DSH_REAL_NODE_ID=home \
  pnpm exec vitest run tests/real-dsh.spec.ts
```

Build the container image locally:

```sh
docker build -f deploy/Dockerfile -t dsh-hub-thin:local .
```

## Files and Documentation

- [Compose file](deploy/compose.yaml) · [Dockerfile](deploy/Dockerfile) · [Env template](deploy/.env.example) · [Nodes template](deploy/nodes.example.yaml)
- [Security policy](SECURITY.en.md) · [Contributing](CONTRIBUTING.en.md)
- **Archived v1/v2 documentation:** [Legacy docs index](docs/hub/index.md) (covers the retired multi-package control plane and plugin-based Gateway).
