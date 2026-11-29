# Changelog

## 0.2.0

### Added

- **自动快照。** 客户端每攒 200 条 op 自动上传完整快照（`snapshotEveryOps` / `snapshotMinIntervalMs` 可调，`engine.uploadSnapshot({ force: true })` 手动触发），服务器凭快照剪掉被覆盖的历史 —— 长期运行的房间自动保持紧凑。
- **E2E 加密快照。** 加密房间的快照整体 AES-GCM 加密，只留 `v`/`version` 明文给中继推地平线（`encryptSnapshot` / `decryptSnapshot`）。
- 引擎处理服务器主动推的快照（`history_pruned`）：合并并广播 `snapshot` 事件。
- 新增 `docs/DEPLOY.md`（静态 / 局域网 / 公网 HTTPS + systemd + 备份与运维注意）。
- GitHub Actions CI：Node 18/20/22 矩阵运行 `npm run check`。
- 集成测试：UTF-8 字节限额、`room.bytes`、真实 WebSocket 超限拒绝、快照与持久化恢复。

### Fixed

- `mergeSnapshot` 保真度：`aliveStamp` 为 null 的实体不再被合并方补上时间戳，等价状态的 `stateHash` 现在一致。
- `npm test` 改为 `node --test tests/*.test.mjs`，兼容 Node 18/20/22/26（旧的 `tests/` 目录写法在 Node 26 会失败）。
- 删除不存在的 `tools/bench.mjs` 脚本与 README 中的 `npm run bench` 说明。
- op / 快照限额改用 `Buffer.byteLength(JSON.stringify(...))` 计算 UTF-8 字节，避免多字节字符被低估。
- `room.bytes` 现在同时统计 op 与快照，并在裁剪、快照替换和持久化恢复时保持一致。
- 单人房间的 op 也会通过 `onOpsAccepted` 回调落盘，不再依赖广播触发持久化。
- 持久化恢复时按快照地平线裁剪已覆盖的 op；关闭服务器时清理心跳并彻底释放连接。
- `flushAll()` 等待进行中的落盘任务，避免关闭时忙等。
