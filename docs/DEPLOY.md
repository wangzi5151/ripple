# 部署指南

三种部署方式，从简单到正式。Ripple 服务端只有一个进程、零 npm 依赖（WebSocket 是自带的 RFC 6455 实现），部署面很小。

## 1. 纯静态 / 单机（不需要服务器）

```sh
npm run dev
```

浏览器打开 `http://localhost:8787`。数据在浏览器里（IndexedDB/localStorage），完全离线可用；想换设备同步才需要下面的服务器。

## 2. 局域网（手机 + 电脑互相同步）

```sh
npm start
```

手机浏览器打开 `http://<电脑IP>:8787`。注意：**手机上安装 PWA 需要 HTTPS**，局域网 HTTP 只能当网页用（`localhost` 是唯一允许 HTTP 装 service worker 的例外）。

服务端本身不做 TLS —— 想要 HTTPS 就在前面放一个反代（下面第 3 节的 Caddy 配置把域名换成局域网 IP + 自签证书也能用），或者局域网内先接受"只能当网页用"。

## 3. 正式部署（公网 HTTPS + PWA 完整体验）

推荐 Caddy（自动 HTTPS）反代到 Ripple：

```caddyfile
ripple.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

或 nginx：

```nginx
server {
    listen 443 ssl;
    server_name ripple.example.com;
    ssl_certificate     /etc/letsencrypt/live/ripple.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/ripple.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;   # WebSocket 必须
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 300s;
    }
}
```

systemd 单元（`/etc/systemd/system/ripple.service`）：

```ini
[Unit]
Description=Ripple collaborative board
After=network.target

[Service]
WorkingDirectory=/opt/ripple
ExecStart=/usr/bin/node server/index.js --data /var/lib/ripple --host 127.0.0.1
Restart=always

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl enable --now ripple
```

## 数据与备份

- op 日志在 `--data` 目录（默认 `.data/`）下，每个房间一份 JSONL
- 房间是零知识的：服务端看不懂内容（E2E 房间连明文都没有），备份直接 `tar` 整个数据目录
- **密钥丢了就真没了。** E2E 房间的密钥只在 URL `#` 片段里（`#room=…&k=…`），服务端不存、也无法恢复。让用户把分享链接存进密码管理器

## 运维注意

- 每房间默认上限：20,000 条 op、32 个并发 peer、单条消息 512KiB、快照 8MiB（`server/hub.js` 的 `DEFAULT_LIMITS` 可调）
- 快照到位后服务器才会剪历史；客户端每攒 200 条 op 自动上传一份快照（含 E2E 加密），长期运行的房间会自动保持紧凑
- 只读 API（`/api/rooms/<id>`）不含 op 内容，可以放心挂监控
