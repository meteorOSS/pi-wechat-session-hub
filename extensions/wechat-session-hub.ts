import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { parse as parsePath, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  ConfigurationBusyError,
  createDefaultConfigurationStore,
  type ConfigurationStore,
} from "../src/config/store.ts";
import { ConfigurationValidationError } from "../src/config/validation.ts";
import { IlinkQrLoginComponent } from "../src/commands/ilink-qr-login-component.ts";
import {
  getWechatManagerCommandCompletions,
  parseWechatManagerCommand,
  WechatManagerCommandParseError,
} from "../src/commands/wechat-manager-command-parser.ts";
import { getManagerDataDirectory } from "../src/config/paths.ts";
import { GatewayControlError } from "../src/gateway/gateway-control-ipc.ts";
import { probeWindowsTerminalCapability } from "../src/gateway/windows-terminal-launcher.ts";
import { GatewayServiceController, type GatewayDaemonLaunchSpec, type GatewayServiceStatus } from "../src/runtime/gateway-service-controller.ts";
import { WindowsLogonAutoStartManager, WindowsLogonAutoStartError } from "../src/runtime/windows-logon-autostart-manager.ts";
import { registerUiWorkerBridgeHooks, attachCurrentUiWorkerSession, getCurrentUiWorkerBridgeDiagnostics } from "../src/gateway/ui-worker-extension-bridge.ts";
import { UiWorkerIpcError } from "../src/gateway/ui-worker-ipc.ts";
import { IlinkApiError } from "../src/gateway/wechat-ilink/api-client.ts";
import { IlinkCredentialStoreError } from "../src/gateway/credential-store.ts";
import { IlinkQrLoginError, IlinkQrLoginService } from "../src/gateway/wechat-ilink/qr-login.ts";
import { BackgroundWorkerManagerError } from "../src/runtime/background-worker-manager.ts";
import { UiWorkerManagerError } from "../src/runtime/ui-worker-manager.ts";
import { PiCliUnavailableError, resolveCurrentPiCli } from "../src/runtime/pi-cli.ts";
import { ProjectService, ProjectServiceError } from "../src/projects/project-service.ts";
import { registerWechatNotifyTool } from "../src/commands/wechat-notify-tool.ts";

const HELP_TEXT = [
  "Pi 微信会话枢纽命令:",
  "/wx [login|start|stop|restart|status|projects|roots|autostart on|autostart off|help] - 管理 Hub",
  "/wx projects [add <alias> --name <名称> --path <绝对路径>|remove <alias>|default <alias>] - 管理项目",
  "/wx roots [list|add-current|add <绝对路径>] - 管理本机授权根目录",
  "  login - 使用独立二维码授权 Pi Hub",
  "  start - 启动后台连接; 首次启动时授权当前 session 目录",
  "  status - 查看连接、项目和授权根目录状态",
  "  roots add-current - 授权当前目录及其子目录并接入当前会话",
  "  help - 查看命令说明",
  "  可见 UI 模式需要 Windows Terminal; 当前系统不支持或找不到 wt.exe 时会阻塞并在提示中说明原因.",
  "/wechat-manager - /wx 的兼容别名",
].join("\n");

/**
 * 创建本机后台 Gateway 控制器及其固定 launch 参数。
 *
 * @returns 可启动、查询和控制 Hub daemon 的实例。
 */
function createGatewayServiceController(): GatewayServiceController {
  const launchSpec = createGatewayServiceControllerSpec();
  return new GatewayServiceController(launchSpec.managerDirectory, launchSpec);
}

/**
 * 创建当前用户的 daemon launch spec。
 *
 * @returns 通过 Pi 当前 Node 与当前安装扩展启动的固定参数。
 */
function createGatewayServiceControllerSpec(): GatewayDaemonLaunchSpec {
  const managerDirectory = getManagerDataDirectory();
  return {
    managerDirectory,
    extensionPath: fileURLToPath(import.meta.url),
    daemonEntry: fileURLToPath(new URL("./daemon-entry.mjs", import.meta.url)),
    piInvocation: resolveCurrentPiCli(),
  };
}

/**
 * 在开启 Windows 登录自动启动时, 静默校准本地自启引导脚本与启动器。
 *
 * 全程吞掉非致命异常, 确保不阻塞 Pi TUI 启动及 `/wx start`、`/wx restart` 命令流程。
 *
 * @param store Hub 全局配置存储。
 * @returns 校准检查完成后正常结束。
 */
async function syncWindowsLogonAutoStartIfEnabled(store: ConfigurationStore): Promise<void> {
  if (process.platform !== "win32") {
    return;
  }
  try {
    const snapshot = await store.load();
    if (!snapshot.exists || !snapshot.config.autoStartOnWindowsLogon) {
      return;
    }
    const autoStartManager = new WindowsLogonAutoStartManager(createGatewayServiceControllerSpec());
    await autoStartManager.syncLauncherIfEnabled();
  } catch {
  }
}

/**
 * 更新 Windows 用户登录自动启动项与 Hub 配置, 失败时尽量回滚外部启动项。
 *
 * @param store Hub 全局配置存储。
 * @param launchSpec 独立 daemon 启动参数。
 * @param enabled 是否在当前 Windows 用户登录后自动连接。
 * @returns 配置和当前用户 Run 项状态一致时正常结束。
 */
async function updateWindowsLogonAutoStart(
  store: ConfigurationStore,
  launchSpec: GatewayDaemonLaunchSpec,
  enabled: boolean,
): Promise<void> {
  const current = (await store.load()).config.autoStartOnWindowsLogon;
  const autoStartManager = new WindowsLogonAutoStartManager(launchSpec);
  try {
    if (enabled) {
      await autoStartManager.enable();
    } else {
      await autoStartManager.disable();
    }
    await store.update((config) => ({ ...config, autoStartOnWindowsLogon: enabled }));
  } catch (error) {
    try {
      if (current) {
        await autoStartManager.enable();
      } else {
        await autoStartManager.disable();
      }
    } catch {
      throw new WindowsLogonAutoStartError(
        "自动启动配置更新失败, 且无法恢复之前的 Windows 登录自动启动项状态。",
      );
    }
    throw error;
  }
}

/**
 * 格式化可在任何 Pi 会话查看的共享 Gateway 状态。
 *
 * @param status 后台 Hub 返回的状态快照。
 * @param autoStart Windows 登录自动启动配置。
 * @returns 面向用户的状态文本。
 */
function formatGatewayServiceStatus(
  status: GatewayServiceStatus,
  autoStart: boolean,
  uiModeText: string,
): string {
  const stateText: Record<GatewayServiceStatus["state"], string> = {
    offline: "已停止",
    starting: "启动中",
    online: "已连接",
    auth_required: "需要重新授权",
    stopping: "停止中",
  };
  return [
    `微信连接: ${stateText[status.state]}`,
    `后台进程 PID: ${status.pid ?? "无"}`,
    `前台会话: ${status.foregroundSessionCount ?? 0}`,
    `后台会话: ${status.backgroundSessionCount ?? 0}`,
    `微信 route: ${status.routeCount ?? 0}`,
    `Windows 登录自动启动: ${autoStart ? "开启" : "关闭"}`,
    `可见 UI 模式: ${uiModeText}`,
    ...(status.error ? [`状态说明: ${status.error}`] : []),
  ].join("\n");
}

/**
 * 描述当前环境能否创建或恢复可见 UI 会话.
 *
 * @returns 面向用户的中文能力说明.
 */
async function describeUiModeCapability(): Promise<string> {
  const capability = await probeWindowsTerminalCapability();
  return capability.supported ? "可用" : `不可用 (${capability.reason})`;
}

/**
 * 格式化当前 Pi TUI 自身的 Hub bridge 连接状态.
 *
 * Gateway 进程在线不代表当前 TUI 已接入; 该行用于区分全局服务状态与本终端连接状态.
 *
 * @returns 面向用户的中文状态说明.
 */
function formatCurrentTuiBridgeStatus(): string {
  const diagnostics = getCurrentUiWorkerBridgeDiagnostics();
  if (!diagnostics) {
    return "当前终端接入: 未建立 (本会话未接入 Hub)";
  }
  const stateText: Record<typeof diagnostics.state, string> = {
    connected: "🟢 已接入",
    connecting: "🟡 连接中",
    disconnected: "⚪ 未接入",
  };
  const lines = [
    `当前终端接入: ${stateText[diagnostics.state]}`,
    `终端实例: ${diagnostics.instanceId.slice(0, 8)}`,
  ];
  if (diagnostics.lastConnectedAt) {
    lines.push(`上次接入: ${formatLocalMinute(diagnostics.lastConnectedAt)}`);
  }
  if (diagnostics.reconnectAttempts > 0) {
    lines.push(`重连失败次数: ${diagnostics.reconnectAttempts}`);
  }
  if (diagnostics.state !== "connected" && diagnostics.lastDisconnectReason) {
    lines.push(`断开原因: ${diagnostics.lastDisconnectReason}`);
  }
  return lines.join("\n");
}

/**
 * 将 ISO 时间转换为本地时区的分钟精度文本.
 *
 * @param isoTimestamp ISO 时间字符串.
 * @returns 本地时间文本, 无法解析时返回原始文本.
 */
function formatLocalMinute(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    return isoTimestamp;
  }
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

/**
 * 格式化 start、stop、restart 完成后的最终提示.
 *
 * @param action 当前 Gateway 生命周期操作.
 * @param status 后台 Gateway 返回的最终状态.
 * @returns 用户可直接理解的提示文字和通知级别.
 */
function formatGatewayLifecycleResult(
  action: "start" | "stop" | "restart",
  status: GatewayServiceStatus,
): { message: string; level: "info" | "warning" | "error" } {
  if (status.state === "online") {
    if (action === "stop") {
      return { message: "后台微信连接仍在线, 未确认停止。", level: "warning" };
    }
    const message = action === "restart"
      ? "后台微信连接已恢复并就绪。"
      : "后台微信连接已启动并就绪。";
    return { message, level: "info" };
  }
  if (status.state === "auth_required") {
    return {
      message: "后台服务已启动, 但微信授权需要重新登录; 请执行 /wx login。",
      level: "warning",
    };
  }
  if (status.state === "offline") {
    return action === "stop"
      ? { message: "后台微信连接已停止。", level: "info" }
      : { message: "后台微信连接未启动; 请执行 /wx status 检查状态。", level: "error" };
  }
  const stateText = status.state === "starting" ? "仍在启动" : "仍在停止";
  return {
    message: `后台微信连接${stateText}; 请执行 /wx status 查看当前状态。`,
    level: "warning",
  };
}

/**
 * 比较路径, 在 Windows 上忽略大小写.
 *
 * @param left 左侧路径.
 * @param right 右侧路径.
 * @returns 两条路径相同时返回 true.
 */
function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

/**
 * 判断授权目录是否为盘符根目录或当前用户主目录.
 *
 * @param directory 待授权目录.
 * @returns 目录范围过宽时返回 true.
 */
function isBroadAuthorizationRoot(directory: string): boolean {
  const normalized = resolve(directory);
  return samePath(normalized, parsePath(normalized).root) || samePath(normalized, homedir());
}

/**
 * 注册 Pi 微信会话枢纽的本地管理命令。
 *
 * @param pi Pi 扩展 API。
 * @returns 无返回值。
 */
export default function registerWechatSessionHub(pi: ExtensionAPI): void {
  const store = createDefaultConfigurationStore();
  const projectService = new ProjectService(store);
  let autoStartSynced = false;
  registerUiWorkerBridgeHooks(pi, projectService, getManagerDataDirectory());
  pi.on("session_start", (_event, sessionContext) => {
    if (sessionContext.mode !== "tui" || autoStartSynced) {
      return;
    }
    autoStartSynced = true;
    void syncWindowsLogonAutoStartIfEnabled(store);
  });
  // 随包注册 wx_notify 工具: 任何安装本包的 Pi 会话都能直接发微信通知。
  registerWechatNotifyTool(pi);
  const handleWechatManagerCommand = async (
    args: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> => {
    try {
      let commandArguments = args;
      if (!commandArguments.trim()) {
        if (!ctx.hasUI) {
          ctx.ui.notify(HELP_TEXT, "info");
          return;
        }
        const selected = await ctx.ui.select("Pi 微信会话枢纽", [
          "login | 微信扫码授权",
          "start | 启动后台连接",
          "status | 查看连接状态",
          "projects | 查看已识别项目",
          "roots | 查看授权根目录",
          "stop | 确认后停止连接",
          "restart | 重启后台连接",
          "autostart on | 登录 Windows 后自动连接",
          "autostart off | 关闭登录后自动连接",
          "help | 查看命令说明",
        ]);
        if (!selected) {
          return;
        }
        commandArguments = selected.split(" | ", 1)[0];
      }

      const command = parseWechatManagerCommand(commandArguments);
      if (command.action === "help") {
        ctx.ui.notify(HELP_TEXT, "info");
        return;
      }
      if (command.action === "projects") {
        const projectCommand = command.command;
        if (projectCommand.action === "list") {
          const { config, projects } = await projectService.list();
          const lines = projects.length === 0
            ? ["当前暂无项目记录. 在授权目录中打开 Pi session 后会自动识别项目."]
            : [
                "已识别项目:",
                ...projects.map(([alias, project]) => {
                  const defaultMark = config.defaultProject === alias ? " (默认)" : "";
                  return `${alias}${defaultMark}: ${project.displayName} - ${project.path}`;
                }),
              ];
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }
        if (projectCommand.action === "add") {
          const project = await projectService.add(
            projectCommand.alias,
            projectCommand.displayName,
            projectCommand.path,
          );
          ctx.ui.notify(`项目已登记: ${projectCommand.alias} - ${project.displayName}`, "info");
          return;
        }
        if (projectCommand.action === "remove") {
          await projectService.remove(projectCommand.alias);
          ctx.ui.notify(`已移除项目登记: ${projectCommand.alias}; 项目目录未删除.`, "info");
          return;
        }
        await projectService.setDefault(projectCommand.alias);
        ctx.ui.notify(`默认项目已设置为: ${projectCommand.alias}`, "info");
        return;
      }
      if (command.action === "roots") {
        if (ctx.mode !== "tui") {
          ctx.ui.notify("授权根目录只能在本机 Pi TUI 中管理.", "error");
          return;
        }
        if (command.operation === "list") {
          const { config } = await projectService.list();
          ctx.ui.notify(
            config.allowedProjectRoots.length === 0
              ? "尚未设置授权根目录. 首次执行 /wx start 会授权当前目录."
              : ["Hub 授权根目录:", ...config.allowedProjectRoots].join("\n"),
            "info",
          );
          return;
        }
        const currentCwd = ctx.sessionManager.getCwd();
        const requestedRoot = command.operation === "add-current" ? currentCwd : command.path!;
        if (isBroadAuthorizationRoot(requestedRoot)) {
          const confirmed = await ctx.ui.confirm(
            "确认较宽的 Hub 授权范围",
            `授权根目录 ${requestedRoot} 会允许其下所有 Pi session 接入 Hub. 是否继续?`,
          );
          if (!confirmed) {
            ctx.ui.notify("已取消授权根目录添加.", "info");
            return;
          }
        }
        const canonicalRoot = await projectService.addAllowedRoot(requestedRoot);
        let currentSessionAttached = false;
        try {
          await projectService.ensureProjectForCwd(currentCwd);
          await attachCurrentUiWorkerSession(pi, ctx);
          currentSessionAttached = true;
        } catch (error) {
          if (!(error instanceof ProjectServiceError && error.code === "project_path_denied")) {
            throw error;
          }
        }
        ctx.ui.notify(
          currentSessionAttached
            ? `授权根已添加: ${canonicalRoot}\n当前 Pi session 已接入 Hub.`
            : `授权根已添加: ${canonicalRoot}\n当前 session 不在该授权范围内; 它会在授权范围内启动后自动接入.`,
          "info",
        );
        return;
      }
      if (command.action === "login") {
        if (ctx.mode !== "tui") {
          ctx.ui.notify("iLink QR 登录需要可见 Pi TUI; 请在本地交互终端执行 /wx login。", "error");
          return;
        }
        const proceed = await ctx.ui.confirm(
          "授权 Pi Hub 使用微信",
          "请确认该微信/iLink 账号没有被其他客户端同时轮询. 继续后 Pi Hub 会申请独立授权, 只写入自己的 credentials.json, 不读取或修改其他客户端数据.",
        );
        if (!proceed) {
          ctx.ui.notify("未发起微信授权。", "info");
          return;
        }
        const abortController = new AbortController();
        const loginService = new IlinkQrLoginService({
          managerDirectory: getManagerDataDirectory(),
          configStore: store,
        });
        const result = await ctx.ui.custom<
          { type: "success"; authorizedUserId: string } | { type: "error"; message: string }
        >((tui, _theme, _keybindings, done) => {
          const component = new IlinkQrLoginComponent(() => abortController.abort());
          void loginService.login({
            signal: abortController.signal,
            onQrCode: (_content, terminalQr) => {
              component.setQr(terminalQr);
              tui.requestRender();
            },
            onStatus: (status) => {
              component.setStatus(status);
              tui.requestRender();
            },
            requestVerificationCode: async () =>
              ctx.ui.input("微信配对码", "输入微信页面显示的数字"),
          }).then((login) => {
            done({ type: "success", authorizedUserId: login.authorizedUserId });
          }).catch((error: unknown) => {
            done({ type: "error", message: toUserMessage(error) });
          });
          return {
            render: (width) => component.render(width),
            handleInput: (data) => component.handleInput(data),
            invalidate: () => component.invalidate(),
          };
        });
        if (result?.type === "success") {
          ctx.ui.notify(
            "微信授权已写入 Pi Hub 专属凭证. 请执行 /wx start 启动后台连接。",
            "info",
          );
        } else {
          ctx.ui.notify(result?.message ?? "扫码授权已取消, 未启动微信轮询。", "warning");
        }
        return;
      }

      const serviceController = createGatewayServiceController();
      if (command.action === "status") {
        const snapshot = await store.load();
        const status = await serviceController.status();
        const uiModeText = await describeUiModeCapability();
        ctx.ui.notify(
          [
            formatGatewayServiceStatus(status, snapshot.config.autoStartOnWindowsLogon, uiModeText),
            formatCurrentTuiBridgeStatus(),
            `配置: ${snapshot.exists ? "已加载" : "尚未创建"}`,
            `授权根目录: ${snapshot.config.allowedProjectRoots.length}`,
            `项目: ${Object.keys(snapshot.config.projects).length}`,
            `默认项目: ${snapshot.config.defaultProject ?? "未设置"}`,
          ].join("\n"),
          "info",
        );
        return;
      }
      if (command.action === "start") {
        let initializedProject: { rootAdded: boolean; alias: string; project: { displayName: string; path: string } } | undefined;
        let initializationNotice: string | undefined;
        if (ctx.mode === "tui") {
          const currentCwd = ctx.sessionManager.getCwd();
          const { config } = await store.load();
          if (config.allowedProjectRoots.length === 0 && isBroadAuthorizationRoot(currentCwd)) {
            const confirmed = await ctx.ui.confirm(
              "确认 Hub 首次授权范围",
              `首次启动将授权当前目录 ${currentCwd} 及其所有子目录. 是否继续?`,
            );
            if (!confirmed) {
              initializationNotice = "未授权当前目录; 后台连接仍可启动, 但当前 session 不会接入 Hub.";
            }
          }
          if (!initializationNotice) {
            if (config.allowedProjectRoots.length === 0) {
              initializedProject = await projectService.initializeFromCurrentCwd(currentCwd);
            } else {
              try {
                initializedProject = {
                  rootAdded: false,
                  ...await projectService.ensureProjectForCwd(currentCwd),
                };
              } catch (error) {
                if (!(error instanceof ProjectServiceError && error.code === "project_path_denied")) {
                  throw error;
                }
                initializationNotice = "当前目录不在 Hub 授权根内; 后台连接仍可启动, 可执行 /wx roots add-current 授权当前目录.";
              }
            }
          }
        }
        ctx.ui.notify("正在启动后台微信连接, 请稍候...", "info");
        await syncWindowsLogonAutoStartIfEnabled(store);
        const status = await serviceController.start();
        if (initializedProject && ctx.mode === "tui") {
          try {
            await attachCurrentUiWorkerSession(pi, ctx);
          } catch (error) {
            initializationNotice = `后台连接已启动, 但当前 session 尚未接入 Hub: ${toUserMessage(error)}`;
          }
        }
        const lifecycleNotice = formatGatewayLifecycleResult("start", status);
        const notices = [
          lifecycleNotice.message,
          ...(initializedProject?.rootAdded
            ? [`首次启动已授权当前目录及其子目录: ${initializedProject.project.path}`]
            : initializedProject
              ? [`当前项目已接入 Hub: ${initializedProject.project.displayName}`]
              : []),
          ...(initializationNotice ? [initializationNotice] : []),
        ];
        ctx.ui.notify(notices.join("\n"), lifecycleNotice.level);
        return;
      }
      if (command.action === "stop") {
        const current = await serviceController.status();
        if (current.state === "offline") {
          ctx.ui.notify("后台微信连接当前已停止。", "info");
          return;
        }
        if (ctx.mode !== "tui") {
          ctx.ui.notify("停止后台连接需要可见 Pi TUI 确认; 已保持服务运行。", "error");
          return;
        }
        const confirmed = await ctx.ui.confirm(
          "停止 Pi 微信会话枢纽?",
          "确认后会停止接收新微信消息, 并等待已入队任务和正在处理的 Pi turn 收尾后关闭.",
        );
        if (!confirmed) {
          ctx.ui.notify("已取消停止, 后台微信连接保持运行。", "info");
          return;
        }
        ctx.ui.notify("正在停止后台微信连接, 等待当前任务收尾...", "info");
        const status = await serviceController.stop();
        const lifecycleNotice = formatGatewayLifecycleResult("stop", status);
        ctx.ui.notify(lifecycleNotice.message, lifecycleNotice.level);
        return;
      }
      if (command.action === "restart") {
        ctx.ui.notify("正在重启后台微信连接, 等待新服务就绪...", "info");
        await syncWindowsLogonAutoStartIfEnabled(store);
        const status = await serviceController.restart();
        const lifecycleNotice = formatGatewayLifecycleResult("restart", status);
        ctx.ui.notify(lifecycleNotice.message, lifecycleNotice.level);
        return;
      }
      if (command.action === "autostart") {
        await updateWindowsLogonAutoStart(store, createGatewayServiceControllerSpec(), command.enabled);
        ctx.ui.notify(`Windows 用户登录自动启动已${command.enabled ? "开启" : "关闭"}.`, "info");
      }
    } catch (error) {
      ctx.ui.notify(toUserMessage(error), "error");
    }
  };

  const commandOptions = {
    description: "管理独立后台微信连接和 Pi 会话",
    getArgumentCompletions: getWechatManagerCommandCompletions,
    handler: handleWechatManagerCommand,
  };
  pi.registerCommand("wx", commandOptions);
  pi.registerCommand("wechat-manager", {
    ...commandOptions,
    description: "兼容别名: 请优先使用 /wx",
  });
}

function toUserMessage(error: unknown): string {
  if (error instanceof GatewayControlError && error.code === "timeout") {
    return "后台操作尚未确认完成; 请执行 /wx status 查看当前状态。";
  }
  if (
    error instanceof ProjectServiceError ||
    error instanceof ConfigurationBusyError ||
    error instanceof ConfigurationValidationError ||
    error instanceof WechatManagerCommandParseError ||
    error instanceof GatewayControlError ||
    error instanceof WindowsLogonAutoStartError ||
    error instanceof IlinkApiError ||
    error instanceof IlinkCredentialStoreError ||
    error instanceof IlinkQrLoginError ||
    error instanceof BackgroundWorkerManagerError ||
    error instanceof UiWorkerManagerError ||
    error instanceof UiWorkerIpcError ||
    error instanceof PiCliUnavailableError
  ) {
    return error.message;
  }
  return "操作失败, 请检查项目配置和本地目录权限。详细信息不会记录到普通日志。";
}
