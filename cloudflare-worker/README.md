# Cloudflare Workers 部署方案

与现有 VPS Nginx 方案**完全兼容**相同的访问格式：

```text
https://<你的域名>/<AUTH_TOKEN>/?url=https://cdn-msp3.jmcomic1.me/media/albums/1424530_3x4.jpg
```

## 特性（已修复原 Nginx 配置中的常见问题）

- **Token 走 Secret 管理**：通过 `AUTH_TOKEN` 环境变量注入，不写进仓库。
- **边缘缓存 + 防污染**：仅缓存 `HTTP 200` 且 `Content-Type: image/*` 的有效图片；上游遇到 CF 盾（403/503）或 HTML 页面时返回 `Cache-Control: no-store`，绝不缓存错误页。
- **纯净回源请求头**：不透传客户端 `Cookie`、`CF-*`、`CDN-Loop`，移除畸形 `Origin`，同时覆盖 `jmcomic` 与 `18comic` 的 `Referer` 规则。
- **更严密的 SSRF 防护**：支持 `ALLOWED_HOSTS` 域名白名单、阻止内网/云元数据 IP、限制协议与端口、仅校验路径图片后缀、安全处理重定向（最多 3 跳且逐跳复检）。
- **零依赖**：单个文件 `src/index.js`，既可用 Wrangler 部署，也可直接在 Cloudflare 控制台粘贴。

---

## 部署方式一：Wrangler CLI（推荐）

```bash
cd cloudflare-worker

# 1. 登录 Cloudflare
npx wrangler login

# 2. 生成并设置鉴权 Token（可用 `cat /proc/sys/kernel/random/uuid`、`uuidgen` 或 `openssl rand -hex 16` 生成）
npx wrangler secret put AUTH_TOKEN

# 3. （可选）编辑 wrangler.toml 取消 routes 注释绑定自定义域名，并按需填写 ALLOWED_HOSTS

# 4. 部署
npx wrangler deploy
```

## 部署方式二：Cloudflare Dashboard 直接粘贴

1. 进入 Cloudflare Dashboard → **Workers & Pages** → **Create Worker**。
2. 将 `src/index.js` 内容完整粘贴并部署。
3. 进入 Worker 的 **Settings → Variables and Secrets**：
   - 添加 Secret：`AUTH_TOKEN` = 你的 UUID
   - （可选）添加变量：`ALLOWED_HOSTS` = `jmcomic1.me,18comic.vip`
4. 在 **Settings → Domains & Routes** 绑定一个自定义域名（强烈建议，否则 `caches.default` 边缘缓存不会生效）。

---

## 关于「绕过 CF 盾」的注意事项

- 如果 VPS 是因为**机房 IP 信誉差、Nginx 透传了 `CDN-Loop`/`CF-*` 头或请求头异常**触发 CF 盾，切到 Workers（配合自定义域名边缘缓存减少回源次数）通常能明显改善。
- 如果目标图床本身也在 Cloudflare 后且开启了严格的 **Bot Fight Mode / Managed Challenge / 拦截 `AS13335` 或 `cf-worker` 请求头**，Workers 依然可能拿到上游 `403`（响应头会有 `X-Upstream-Status: 403` 方便排查），此时单靠 Workers 无法执行 JS 挑战，需改用干净出口（如住宅/ISP 代理、VPS 挂载 WARP 出口，或更换图床节点）。
