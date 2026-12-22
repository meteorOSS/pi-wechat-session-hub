# Pi 微信会话枢纽实现方案

- 状态: 后台 daemon、Pi 原生 session 接入、微信 route runtime 选择、稳定会话索引和可选 Windows 登录自动启动已实现并通过本轮自动化验证.
- 目标: 用户通过微信管理 Hub 注册的 Pi sessions; 本机 Pi TUI 可自由切换、分支和恢复 session, Hub 不拦截 Pi 原生行为.
- 持久事实源: Pi session JSONL. Hub registry 保存 session 索引元数据、可接入的 Pi runtime 实例、微信 route 和运行状态; 一个 route 指向一个 session 和一个具体 runtime.

## 1. 目标行为

1. 插件安装后, 用户在任意 Pi TUI 执行 `/wx start`; 授权根为空时, Hub 使用当前 session cwd 初始化授权根并建立默认项目. Gateway 随后由独立 daemon 持有, 不绑定当前 Pi 进程或 session.
2. 所有 Pi TUI 退出后, Hub daemon 和后台 RPC workers 继续提供微信收发.
3. 任意 Pi TUI 中 `/wx status|stop|restart` 控制同一后台服务. `/wx stop` 必须由可见 UI 二次确认.
4. Windows 用户登录自动启动是可选项, 配置默认关闭. 开启后使用之前的 Hub 微信授权, 不在登录任务中打开 QR UI.
5. session mode 表示当前微信 route 的首选 runtime, 不是 Pi 的 writer 限制:
   - 有可见 Pi TUI 接入时, 微信 route 可指向该 TUI; assistant 最终回复同时回到微信.
   - TUI 退出时, route 优先交给同 session 的其他已接入 runtime; 没有其他 runtime 时再交给后台 Pi RPC worker.
   - 本机 Pi 原生 `/resume`、`/tree`、`/fork`、`/clone` 始终允许. `/tree` 不改变 session ID, route 保持不变; `/fork` 和 `/clone` 创建新 session, 当前 route 随其所连接的 TUI 移到新 session.
   - 多个 Pi runtime 可以打开同一 session; Hub 只选择一个 runtime 接收微信消息, 不广播, 也不替 Pi 处理 session 分支.
   - 未登记 session 可由 Pi 原生 `/resume` 恢复; 仅当 cwd 位于授权根内时才自动接入 Hub.
6. `allowedProjectRoots` 是授权边界, 根内 TUI session 自动登记, 项目展示名使用当前 cwd 文件夹名称. 微信端 `/sessions` 列出 Hub 管理的活跃 sessions.

## 2. 总体架构

```text
任意 Pi TUI
  /wx start|status|stop|restart|autostart
          │ 本机 Gateway control IPC
          ▼
┌────────────────────────────────────────────────────────┐
│ 独立 Hub daemon (detached Node process)                 │
│ Gateway lease / control server / iLink poller / router │
│ durable queue / route registry / stable session index  │
│                                                        │
│ 多个 Pi runtime 可打开同一 session; Pi 管理分支        │
│ 微信 route 只指向一个选定的 runtime                    │
└─────────────────────────┬──────────────────────────────┘
                          │
                          ▼
               Pi 原生 session JSONL 树
```

Hub daemon 本身是独立后台 Node 进程, 负责 Gateway、poller 和微信 route 调度. 处理每个对话的后台会话由 Pi `--mode rpc` worker 执行. daemon 和 worker 都不需要 TUI 窗口.

## 3. 后台 daemon 生命周期

### 3.1 启动

`GatewayServiceController.start()` 先尝试通过 manager 目录对应的本机控制 endpoint 读取状态. 服务离线时, 使用不经 shell 的 `spawn()` 启动 detached daemon, 隐藏窗口、忽略标准输入输出, 并通过一次性 Node IPC 启动握手等待控制 endpoint ready.

Daemon 在 Gateway runtime 初始化时取得 `GatewayLease`, 启动 UI owner IPC server 后开放 control IPC, 然后恢复 route 和启动 iLink poller. `/wx start` 不等待所有模型 turn; daemon ready 后返回启动状态. 重复 `start` 幂等, 不会建立第二个 poller.

首次在 Pi TUI 执行 `/wx start` 时, 若 `allowedProjectRoots` 为空, Hub 将当前 session cwd 设为初始授权根并按文件夹名称建立默认项目. 若路径为磁盘根或用户主目录等过宽范围, 会在本机要求确认. 后续可通过 `/wx roots add-current` 或 `/wx roots add <绝对路径>` 增加授权根; 微信端不开放这些配置操作.

### 3.2 状态与控制

control endpoint 为 Windows named pipe 或 POSIX Unix socket. 客户端使用 `manager.lock` 中的 lease token 完成 HMAC challenge-response. 只接受 `status`、`stop`、`restart` 固定动作; `restart` 可携带经过 UUID 校验并由附加 HMAC 保护的操作 ID, 不接受路径、命令或任意数据.

`status` 通过活跃 IPC 和 Gateway runtime 快照读取在线状态、PID、前台/后台 owner 数和 route 数. 仅有 `gateway.json` 的旧状态不视为在线.

`stop` 收到确认后显示“正在停止”, 并等待 daemon 停止新 poll、收尾当前已入队工作、关闭 background workers、断开 UI IPC 并释放 lease 后返回 `offline` 终态. 队列仍是 durable; Gateway 停止期间不会接收新消息. 若 worker 无法安全停止, lease 保留, 状态保持可诊断, 避免启动第二个 owner.

`restart` 会先通过 control IPC 确认生命周期操作并返回操作 ID; 当前 daemon 安全停止 Gateway runtime, 释放 lease 并关闭旧 control endpoint, 再 detached 启动新 daemon. 新 daemon 就绪后写入操作结果, Pi TUI 通过本地文件系统事件等待最终状态, 不循环轮询网络或服务状态. 服务已经离线时, `restart` 等同于 `start`.

## 4. 前台/后台 owner 交接

- 每个可见 Pi TUI 在 `session_start` 后尝试连接 Gateway UI IPC. `allowedProjectRoots` 负责安全授权; cwd 位于授权根时, extension 按 cwd 文件夹名自动建立或复用项目记录, 不要求预先逐个添加 alias. cwd 超出授权范围时, session 仍可本机使用, TUI 会提示 `/wx roots add-current` 等本机授权入口. UI worker 连接成功后, Pi footer 扩展状态行显示 `🟢 微信: 已接入`; 连接重建期间显示 `🟡 微信: 连接中`.

```text
本机 Pi TUI -- /resume /tree /fork /clone --> Pi 原生 session 生命周期
                                                │
                                                ▼
                          多个 runtime 可连接同一 session JSONL 树
                                                │
微信 <-- iLink <-- Hub route(sessionId, instanceId) --> 一个选定 runtime
```

- UI 接入时, IPC server 验证 Pi session file、授权根范围和 lease; 多个 UI/background runtime 可以登记同一 Pi session. 新接入的当前 TUI 可成为相关微信 route 的接收 runtime, 不停止原 Pi runtime.
- UI runtime 收到微信消息时, extension 用 Pi 原生 `sendUserMessage()` 注入消息. `agent_settled` 后将完整最终 assistant 文本交给 Gateway, 再由 iLink 发回微信. route 只向选中的一个 runtime 投递, 不广播.
- TUI 正常关闭时, route 优先切到同 session 的其他可用 runtime; 如果没有, 再交给后台 RPC worker. route 与 sessionId 保持绑定, 除非当前 route 所连接的 TUI 切换到另一个 session.
- `/wx stop` 会断开 Gateway IPC, 但仍运行的 TUI 保持本地会话. 下次 `start` 时, UI extension 会重连并恢复实例登记.
- Hub 启动时, route 指向的 runtime 未能接入时, 优先复用该 session 的其他可用 runtime; 没有可用 runtime 时按 session mode 恢复 background/UI worker.
- Pi 原生 `/resume` 不由 Hub 的 `session_before_switch` 钩子取消. `session_start` 后, cwd 在授权根内的 session 自动登记; 根外 session 仍可由 Pi 本机使用, 不接入 Hub.
- `/tree` 在同一 session 文件内改变当前分支, route 继续指向当前 Pi runtime. `/fork` 与 `/clone` 切换到新 session ID 时, 仅当前 route 绑定到该 runtime 的微信 route 跟随至新 session; 原 session 及其他 runtime 保持不变.
- Gateway 重启时, stale UI instance 仍等待原 TUI 重连; 活跃 runtime 和 route 状态按实例 ID 恢复, 不会因同 session 存在其他 Pi runtime 而取消 Pi 本机操作.

## 5. 微信端会话和索引

```text
/new [--mode background|ui] [--project <alias>] [--name <名称>]
/sessions [--project <alias>] [--state active|saved|pending|all]
/watch [--all]
/resume <会话索引|名称>
/stop [会话索引|名称]
/retry <message-id> --confirm
```

`/new` 默认在后台创建 session, 不接受任意工作目录或 shell 参数; 用户可显式指定 `--mode ui` 请求在新 Windows Terminal tab 中打开可见 session. 如果 Pi TUI 后续原生 `/resume` 到受管 session, Hub 登记该 runtime 并按 route 规则选择微信接收端. 微信端 `/resume` 仍只切换对应 route, 不改变 Pi 的本机 session 语义.

`/sessions` 默认状态为 `active`, active 集合由当前 UI 和 background owner 共同构成. 需要查看已保存/待启动 session 时可使用 `--state all` 或相应过滤项. 一次回复列出全部匹配会话, 每个会话展示稳定索引、标题、项目、模式和状态; 当前微信 route 在会话项和列表摘要中标记. 标题优先使用 session name, 未命名时读取 Pi `/resume` 同样采用的首条 user 文本, 并在 32 个 Unicode 字符后以 `...` 省略. 微信命令帮助按会话、项目和 Hub 状态分组; `/status` 使用中文状态和会话摘要, 不显示 PID. 空闲会话的 `/resume` 回复附带最近 assistant 文本预览, 最多 800 个 Unicode 字符, 超长时明确提示剩余内容仍保留在 transcript.

`/watch` 默认只显示「打开着」的会话(registry 中仍有 worker 实例)以及错误、断连的会话; `--all` 展开全部历史会话. 表格列包含索引、最后提问、项目、状态与相对活动时间, 「最后提问」取 transcript 中最后一条 user 消息. 健康状态读取 worker registry, 错误分类读取每个 Pi transcript 最后一条 assistant message 的 `stopReason` 和 `errorMessage`, 不调用模型也不更改 session. 当前 worker 心跳不是定时刷新, 因此不据此推断 turn 卡住.

失败只在“确实需要用户处理”时算异常: 用户主动中断(`aborted`)归为「已中断」并从默认视图收起; 失败时间取自 transcript 条目的 `timestamp`, 超过 24 小时视为历史记录, 不再报异常. 缺少可信时间戳时按未过期处理, 避免漏报真实故障. `/last` 遇到最近一轮 assistant 错误时显示错误摘要 (例如额度耗尽及上游提供的重置时间), 不再显示“尚未产生回复”。

`SessionIndexRecord.publicIndex` 在首次写入时分配, 旧 registry 首次读取时按最近活动时间排序迁移. 索引持久保存, 不随列表排序变化; app 不主动删除旧 session 索引, 新会话递增分配. `session-index.json` 的 UUID 仍仅供内部关联使用.

## 6. Pi 本机控制命令

- Pi 扩展只注册 `/wx` 和兼容别名 `/wechat-manager`; 不占用 Pi 全局 `/help`、`/projects` 或 `/status` 命令.
- `/wx` 回车打开 `ctx.ui.select()` 操作菜单; `/wx help` 展示本机 Hub 帮助.
- `/wx projects` 管理项目别名; 新打开的授权范围内 session 会自动创建以 cwd 文件夹名为 displayName 的项目记录.
- `/wx roots` 查看授权根; `/wx roots add-current` 或 `/wx roots add <绝对路径>` 仅可在本机可见 TUI 修改授权根.
- `/wx ` 使用 Pi `getArgumentCompletions` 提供本机子命令补全.
- `stop` 在可见 UI 中调用 `ctx.ui.confirm()`. 无 UI 的调用 fail-closed, 不停止服务.
- `/wx status` 读取共享 daemon 状态及配置项目计数, 不查看本 Pi extension 实例里的局部内存字段.

## 7. Windows 用户登录自动启动

配置项 `autoStartOnWindowsLogon` 默认 `false`. `/wx autostart on` 在当前用户 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 写入启动项, 指向 manager 私有目录中的隐藏 PowerShell launcher; launcher 再用当前 Pi Node 与固定 daemon 参数启动 Gateway. 该方式不受 `schtasks /TR` 261 字符限制, 且不需要管理员权限. `/wx autostart off` 删除当前用户启动项和 launcher, 然后更新配置; 若配置更新失败会尽量回滚.

任务使用已保存的 `credentials.json` 启动 daemon. QR login 必须先由用户在 TUI 完成. 若凭证失效, daemon 不弹出交互窗口; 用户可从任意 Pi TUI 查看状态并重新授权.

此方案在 Windows 用户登录后启动, 不在 Windows 登录界面前运行. 用户注销/系统关机后, 用户级进程终止, 下次登录时 Run 启动项重新启动 daemon.

## 8. 路由、队列与 iLink

- 唯一 Gateway owner 持有 iLink `getupdates` 长轮询, 个人微信 sender allowlist 在持久化 queue 前检查.
- 每个微信 route 使用 durable FIFO queue 和 `messageId` 去重。队列持久化 `context_token` 和有界的媒体引用，但不写附件字节；完成后压缩移除，仍可读取旧版图片引用。
- 入队不等待下载。消费时仅向允许的微信 CDN 发请求，不转发 Bot 凭证，不跟随重定向。语音转写和私有临时文件引用交给 Pi；图片走 RPC `images` 或前台 IPC 的短 ID。文件不落在项目目录，本轮结束后清理，异常退出遗留文件由下次独占启动清理。
- Queue processing 使用 iLink `getconfig` / `sendtyping` best-effort 显示“正在输入”; typing 失败不影响 Pi turn.
- Pi turn settled 后发送一条完整最终回复. Hub 不提供 token 级微信流式回传.
- Gateway stop 先停止 poller, 再等待活动 route drain. 如果进程非正常退出, 遗留 `processing` 项会在下次处理时被标为 `skipped` 并自动放行后续消息, 同时向微信发一条包含 messageId 的跳过提示; 需要重新执行时用 `/retry ... --confirm`.

## 9. 安全与数据约束

- `allowedProjectRoots` 是本机 Hub 的会话接入边界. 根内打开的 Pi session 会按需登记; 根外 session 仍可在 Pi 本机恢复和使用, 但不能进入 Hub registry 或微信管理.
- 微信不可传任意 shell 命令、Pi 内置 slash command、项目路径或 transcript 文件路径. 本机 `/wx roots` 命令不暴露给微信端.
- 项目 alias 和真实路径每次启动/恢复时重新校验; 项目移出授权根后拒绝路由.
- IPC challenge 使用 Gateway lease token HMAC; 普通 Pi TUI attach 使用 manager 目录 ACL 保护的稳定随机 `ui-attachment.key`. manager 目录及凭证使用当前用户专属 ACL/mode.
- iLink QR 登录只写 Hub 自己的凭证, create-only; 不读取、复制、覆盖或删除其他客户端凭证.
- 审计日志不含 prompt、模型输出、消息正文或 credential.
- Gateway registry 不修改 Pi transcript; transcript 的树与分支由 Pi `SessionManager` 管理. Hub route 只指定微信消息的一个 runtime 接收目标, 不对 Pi 原生会话切换施加 writer 限制.

## 10. 验证

自动化命令:

```bash
npm run typecheck
npm test
npm run test:pi-runtime
```

测试覆盖: config 默认关闭和非法值拒绝, IPC HMAC、detached daemon ready/failure, Windows 当前用户 Run 自动启动命令与 launcher 生成、route/session index 迁移, background/UI handoff, saved UI route 不再开 tab, durable queue、fake iLink、typing indicator、凭证 create-only 和 Pi RPC command smoke. `npm test` 不启动真实 Windows Terminal、不访问真实微信或模型.

Pi 版本兼容矩阵通过 typecheck、完整测试和 RPC smoke. Windows 当前用户登录启动项、真实微信 QR 和真实模型仍需在用户设备上验收; 自动启动项通过 HKCU Run 写入, 不要求系统级 Windows service 或管理员权限.

## 11. 通知入口 (ADR 0002)

其他 Pi 会话与外部程序通过本机 named pipe / unix socket 入口推送微信通知, 不经过 durable queue、Pi worker 与模型, 零副作用:

- `ContextTokenStore` 在入站消息授权通过后捕获最新 `context_token` 到 `ilink-context-token.json` (ACL 保护, 0600, 原子写); durable queue 完成后删除 token 的行为不变, 此处仅保留一条活跃记录.
- `NotificationService` 复用 `IlinkApiClient.sendText` 直发; 发送前按 20 小时新鲜度预检 (24 小时硬过期留 4 小时余量); 正文末尾固定附加"请勿直接回复"提示.
- 过期策略 `notification.overflowPolicy`: `queue` (默认) 积压待续命后补发, 内存上限 100 条; `drop` 直接拒绝. 补发单轮最多 10 条, 超过 10 条合并摘要.
- 微信端 `/renew` 在入站路径直接拦截: 续命 (由入站 token 捕获自动完成) + 补发积压 + 确认回复, 不进队列不触发 Pi turn.
- 距过期不足 4 小时时由 Gateway 心跳触发续命提醒, 每个过期周期最多一次, 文案引导回复 `/renew`.
- 通知入口 `NotificationIngressServer`: endpoint 由 manager 目录哈希推导 (与 control IPC 同模式), `notify-shared.key` HMAC proof 鉴权 (绑定 requestId + 时间戳 + payload, ±5 分钟防重放), 默认限流 10 条/分钟、60 条/小时. 不监听 TCP.
- `scripts/wx-notify.mjs` 零依赖 CLI: `node wx-notify.mjs "标题" "正文" [--source 标识]`, 退出码 0 表示送达或已积压, 非 0 返回明确失败原因.

测试覆盖: token 存储与损坏拒绝、策略分支、续命补发与摘要、提醒窗口、HMAC 篡改与时间戳拒绝、限流器、端到端 pipe 通信与 `/renew` 解析.
