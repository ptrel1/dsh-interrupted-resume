# dsh-interrupted-resume

> DSH 0.3.0 官方「会话续跑」的**只读统计 / 巡检 Companion**。
> ⚠️ v0.3.0 起**不再自动续跑、不再注入任何继续消息**（由官方 `@deepseek-ai/dsh-session-auto-resume` 负责）。

## 定位（20261217 起）

DSH 0.3.0 已内置实验性插件「会话续跑」(`@deepseek-ai/dsh-session-auto-resume`)：
Host 侧打标记、重启后恢复被中断会话、失败时弹恢复卡片。**真正的续跑请用它**。
本插件不再做续跑（避免两边同时注入导致重复续跑），只做官方不做的两件事：

1. **长期统计**：消费官方 Host 服务 `sessionAutoResume.watch()` 流，把每次重启的续跑项
   （`awaiting-decision / queued / resuming / resumed / failed`）与终态累计持久化到自己的 ledger
   （官方报告会随用户关闭恢复卡片而删除，这里留存历史）。
2. **只读巡检**：扫描最近窗口内的会话日志，识别官方续跑消息并计数
   （`user/message` 事件 `data.source.kind === 'session-auto-resume'`），
   并列出最后 turn 仍为 `interrupted` / `aborted + disposed` 的「待处理/漏续」会话（只读提示，不发送任何消息）。

另外保留 20261024 加入的**不兼容会话（启动失败判据）列表 + 手动归档** API。

## 与官方同时使用

- 官方插件默认关闭：到「插件 → 更多 → 实验性插件」打开「会话续跑」。
- 两个插件可以**同时启用**：官方负责续跑，本插件只读观察官方 `sessionAutoResume` 服务。
  本插件不会注册同名服务/存储域，也不会调用 `decide()` / `prompt()` / `followup()`。
- 若未检测到官方服务（旧版 DSH 或未启用），本插件仍能显示日志侧统计与待处理中断列表。

## 安装

```sh
dsh plugin --profile web add github:ptrel1/dsh-interrupted-resume
```

装完重启 DSH。

## 配置（DEFAULTS，代码内）

```js
{
  promptWindowMs: 12 * 60 * 60 * 1000, // 扫描窗口（沿用旧名，兼容已有配置）
  startupDelayMs: 3 * 1000,            // 启动后延迟首轮只读扫描
  scanIntervalMs: 60 * 1000,           // 巡检间隔
  maxCandidates: 20,                   // 每轮最多分析的候选会话数（按日志 mtime 倒序）
  maxSessionBytes: 5 * 1024 * 1024,    // 压缩后超过此大小跳过分析（zstd 需整文件解压）
  enabled: true,
}
```

## 界面

- 设置页独立 section **「续跑统计」**：官方连接状态、累计续跑成功/失败、历史运行报告、
  最近终态记录、待处理中断会话列表、最近日志。
- 右侧栏 tab **「续跑统计」**（右侧栏「开始」页也有 guide 入口）：紧凑版。
- 纯只读：没有任何写配置/触发续跑的按钮。

## 只读 API（host 半注册）

| 路径 | 方法 | 说明 |
|---|---|---|
| `/api/interrupted-resume/status` | GET | 汇总状态：官方 watch 快照 + 持久化累计 + 日志统计 + 待处理列表 + 最近日志 |
| `/api/interrupted-resume/risky` | GET | 列出「会导致启动失败」判据命中的不兼容会话（v3 归档日志特征） |
| `/api/interrupted-resume/archive` | POST | 手动归档指定（或全部）不兼容会话，只归档不删除 |

## 数据文件

`$DSH_HOME/interrupted-resume/`

- `ledger.json`：`stats.official`（累计统计/最近终态/历史运行/去重键）、`stats.logStats`（会话日志识别计数）、`stats.lastScan`（巡检结果/待处理列表）、`stats.current`（本次启动状态）
  （旧版 `sessions`/`stats.latencies` 字段保留不删，不再使用）
- `resume.log`：最近日志（状态接口显示最近 20 行）
- `archived-sessions/`：手动归档的不兼容会话

## 变更

- **v0.3.0**：定位改为官方续跑只读统计/巡检 —— 移除自动 `prompt` 注入、requestId 幂等、静置期/配额、子代理唤醒等续跑逻辑与旧统计 UI；
  接入官方 `sessionAutoResume.watch()` 与日志 `session-auto-resume` 识别；新增待处理中断会话巡检；UI 改名「续跑统计」。
- v0.2.x：自动续跑（已被官方功能覆盖，见上）。

## 卸载

```sh
dsh plugin --profile web remove dsh-interrupted-resume
```

然后重启 `dsh web`。纯只读插件，可直接移除，不影响官方续跑。

## License

MIT
