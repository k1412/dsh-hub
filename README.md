# DSH Hub（超薄 Tailscale 网关版）

中文 | [English](README.en.md)

[![License](https://img.shields.io/github/license/k1412/dsh-hub)](LICENSE)

**极简、零数据库、零节点插件的 Tailscale DSH 公网入口。**

`dsh-hub` 作为单包 Node.js 服务运行在可访问 Tailnet 的主机（例如 NAS 或网关主机）上，只做三件事：

1. **外围认证**：先校验源站防护 Secret（默认 `x-dsh-origin-secret`），再校验 Cloudflare Access JWT（`Cf-Access-Jwt-Assertion` + 操作者邮箱白名单）。
2. **根域名导航门户（`https://hub.example.com`）**：并发探测静态配置的 Tailscale 节点在线状态、HTTP 状态码与 RTT 延迟，提供响应式门户跳转至各节点独立子域名；节点离线时返回清晰友好的自包含离线提示页（`503`），不泄露上游内网 IP 与端口。
3. **每节点子域名反向代理（`https://<node>.hub.example.com`）**：无缓冲流式 HTTP 请求／响应（含 SSE 与 `100-continue`）以及原生 WebSocket 升级（`/api/remote.mux` 等），保留真实 `Host` 与 `Origin`，直接对接原生 `dsh 0.3.0-rc.4` 的 `--trusted-host` 安全边界。

> 适用于个人或单一可信操作者。各节点只运行官方原生 `dsh web`，无需安装任何第三方 Cordis 网关插件、自建隧道或 SQLite 配对数据库。

## 架构概览

| 组件 | 职责 | 边界 |
| --- | --- | --- |
| 外围代理 / Cloudflare Tunnel | 终止 TLS、执行 Access 登录并注入源站 Secret 请求头 | 仅通过 `DSH_HUB_ORIGIN_SECRET` 与 Hub 通信，防止绕过直打源站端口 |
| `dsh-hub`（单包） | Origin Secret + CF Access 校验、节点并发探测、门户与 HTTP/WS 透传 | 静态 `nodes.yaml`（支持 `mtime+size` 热重载），零数据库、零凭据存储 |
| 节点端（`dsh 0.3.0-rc.4`） | 运行官方 `dsh web`，管理会话、模型、配对审批与设备签名 Cookie | 绑定 Tailscale IP，通过 `--trusted-host` 原生放行对应子域名 |

## 快速开始

### 1. 配置节点端（原生 `dsh 0.3.0-rc.4`）

每个节点无需任何网关插件，直接以原生参数绑定本机 Tailscale IP 并声明可信代理域名：

```sh
dsh web --no-open \
  --host 100.64.0.10 \
  --port 3081 \
  --public-url https://home.hub.example.com/ \
  --trusted-host home.hub.example.com
```

在 systemd 用户服务中建议配置 `After=network-online.target` 与 `Restart=on-failure`，确保 Tailscale 地址就绪后自动拉起。

### 2. 准备节点清单与环境变量

复制模板文件并按实际环境修改：

```sh
cp deploy/nodes.example.yaml deploy/nodes.yaml
cp deploy/.env.example deploy/.env
chmod 600 deploy/.env
```

编辑 `deploy/nodes.yaml`（支持热重载，修改后自动刷新路由并使探测缓存失效）：

```yaml
nodes:
  - id: home
    name: Home Workstation
    description: Desktop DSH node over Tailscale
    upstream: http://100.64.0.10:3081
    probePath: /
```

编辑 `deploy/.env`：

- `DSH_HUB_PUBLIC_URL`：门户根域名（例如 `https://hub.example.com`）。
- `DSH_HUB_CF_TEAM_DOMAIN`、`DSH_HUB_CF_AUDIENCE`、`DSH_HUB_OPERATOR_EMAILS`：Cloudflare Access 应用配置与允许访问的操作者邮箱（默认 fail-closed，缺项将拒绝启动）。
- `DSH_HUB_ORIGIN_SECRET`：不少于 32 个非空白字符的随机密钥，由前置反向代理或 Cloudflare Tunnel 注入到 `DSH_HUB_ORIGIN_SECRET_HEADER`（默认 `x-dsh-origin-secret`）。也可以使用 `DSH_HUB_AUTH_FILE` 提供上述认证 JSON 字段。

### 3. Docker Compose 部署（默认端口 `12019`）

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build
```

默认配置说明：

- `network_mode: host`：容器直接复用宿主机 Tailscale 网络直连 `100.64.x.y` 节点。
- 默认监听 `127.0.0.1:12019`（可通过 `DSH_HUB_HOST` / `DSH_HUB_PORT` 调整）。
- 以非 root 用户 `10001:10001`、只读根文件系统（`read_only: true`）、丢弃全部 Capabilities（`cap_drop: [ALL]`）运行，`nodes.yaml` 以只读挂载。
- 内置 `HEALTHCHECK` 会自动读取 `DSH_HUB_ORIGIN_SECRET`（或 `DSH_HUB_AUTH_FILE`）与 `DSH_HUB_ORIGIN_SECRET_HEADER` 请求 `/healthz`；当 `DSH_HUB_HOST` 为通配或未设置时探测 `127.0.0.1`。

### 4. 本地开发与验证

需使用 Node.js 22.19+ 或 24+ 与 `pnpm`：

```sh
pnpm install --frozen-lockfile
pnpm run check
```

`pnpm run check` 会依次执行 `typecheck`、`lint`、`test`、`build`、`docs:check` 与 `repo:check`。

如需针对本机或 Tailnet 上运行的真实 `dsh 0.3.0-rc.4` 节点运行端到端验证：

```sh
DSH_REAL_NODE_URL=http://100.64.0.10:3081 DSH_REAL_NODE_ID=home \
  pnpm exec vitest run tests/real-dsh.spec.ts
```

验证容器镜像构建与 `/healthz`：

```sh
docker build -f deploy/Dockerfile -t dsh-hub-thin:local .
```

## 相关文件与文档

- [部署编排](deploy/compose.yaml) · [镜像定义](deploy/Dockerfile) · [环境变量模板](deploy/.env.example) · [节点配置模板](deploy/nodes.example.yaml)
- [安全说明](SECURITY.md) · [贡献指南](CONTRIBUTING.md)
- **历史 v1/v2 文档归档：** [旧版文档索引](docs/hub/index.zh.md)（对应早期的多包控制面与插件式 Gateway 方案，已在本分支退役）。
