## 变更

- 长任务提醒时间调整为 1 小时.
- UI 和后台 Pi worker 不再在 15 分钟时放弃等待最终结果.
- 长任务超过 1 小时后, 微信收到一次仍在处理提示.
- Pi 完成后, 微信继续收到最终结果, 原 queue 项在最终回复成功后完成.
- 增加不等待真实 1 小时的长任务回归测试.

## 升级

升级后请重启 Pi TUI 并执行 `/wx restart`, 让 daemon 使用新版本.

安装 npm 版本:

```bash
pi install npm:pi-wechat-session-hub@0.1.6
```
