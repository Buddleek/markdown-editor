# tests/e2e — Playwright 冒烟测试

覆盖 Web MVP 最短链路（计划书附录 B 门槛的 Web 部分）：

```
输入一段中文 → 保存 → 关闭 → 重开 → 内容仍在
```

## 运行

```bash
pnpm exec playwright install chromium   # 首次
pnpm e2e                                # 根目录；自动拉起 Vite dev server
```

## 边界

- Web 测试**不能替代**原生实机验收：权限拒绝、输入法组合输入、软键盘遮挡、
  升级迁移等按平台分别执行（计划书 3.1 / MOBILE-01～04 / QA-02）。
- 存储故障与同步场景分别在 `tests/storage-faults/` 与 `tests/sync-scenarios/`。
