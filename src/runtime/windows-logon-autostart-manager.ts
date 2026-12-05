import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import type { GatewayDaemonLaunchSpec } from "./gateway-service-controller.ts";

export interface RegistryCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RegistryCommandExecutor = (
  executable: string,
  args: string[],
) => Promise<RegistryCommandResult>;

/**
 * 动态解析后的自启动 daemon 参数及其命中来源。
 */
export interface ResolvedAutostartLaunchSpec {
  spec: GatewayDaemonLaunchSpec;
  source: "settings" | "fallback" | "default_npm";
  packageRoot?: string;
}

/**
 * 表示 Windows 用户登录自动启动配置失败。
 */
export class WindowsLogonAutoStartError extends Error {
  /**
   * 创建 Windows 登录自动启动错误。
   *
   * @param message 可安全显示的中文说明。
   */
  constructor(message: string) {
    super(message);
    this.name = "WindowsLogonAutoStartError";
  }
}

const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
const RUN_VALUE_NAME = "PiWeChatSessionHub";
const LAUNCHER_FILE_NAME = "gateway-autostart-launcher.ps1";
const BOOTSTRAP_FILE_NAME = "gateway-autostart-bootstrap.mjs";
const LEGACY_LAUNCHER_FILE_NAME = "gateway-autostart-launcher.mjs";
const AUTOSTART_LOG_FILE_NAME = "gateway-autostart.log";
const PACKAGE_NAME = "pi-wechat-session-hub";
const EXTENSION_RELATIVE_PATH = "extensions/wechat-session-hub.ts";

/**
 * 管理当前 Windows 用户登录后启动 Hub daemon 的 Run 项。
 *
 * 使用 HKCU Run 而非 Task Scheduler: Task Scheduler 的 `/TR` 有 261 字符限制,
 * 且当前用户的 schtasks 创建权限可能被系统 ACL 拒绝. HKCU Run 是用户级配置,
 * 不需要管理员权限, 启动命令也只需指向本地短 PowerShell launcher。
 */
export class WindowsLogonAutoStartManager {
  private readonly platform: NodeJS.Platform;
  private readonly execute: RegistryCommandExecutor;

  /**
   * 创建 Windows 登录自动启动管理器。
   *
   * @param launchSpec Gateway daemon 的固定启动参数。
   * @param options 平台和注册表命令边界注入。
   */
  constructor(
    private readonly launchSpec: GatewayDaemonLaunchSpec,
    options: { platform?: NodeJS.Platform; execute?: RegistryCommandExecutor } = {},
  ) {
    this.platform = options.platform ?? process.platform;
    this.execute = options.execute ?? executeRegistryCommand;
  }

  /**
   * 创建或更新当前用户登录后运行的 Hub daemon Run 项。
   *
   * @returns 注册表写入成功后正常结束。
   * @throws {WindowsLogonAutoStartError} 当前平台不受支持或 Run 项创建失败时抛出。
   */
  async enable(): Promise<void> {
    this.assertWindows();
    await writeAutostartFiles(this.launchSpec.managerDirectory, this.launchSpec);
    const runCommand = buildWindowsLogonRunCommand(this.launchSpec);
    const result = await this.execute(getRegistryExecutable(), [
      "ADD",
      RUN_KEY,
      "/V",
      RUN_VALUE_NAME,
      "/T",
      "REG_SZ",
      "/D",
      runCommand,
      "/F",
    ]);
    if (result.code !== 0) {
      const details = normalizeCommandError(result.stderr || result.stdout);
      throw new WindowsLogonAutoStartError(
        details
          ? `无法设置 Windows 登录自动启动 (reg ${result.code}): ${details}`
          : `无法设置 Windows 登录自动启动 (reg ${result.code})。`,
      );
    }
  }

  /**
   * 删除当前用户的自动启动 Run 项及私有启动器。
   *
   * @returns Run 项删除或确认不存在后正常结束。
   * @throws {WindowsLogonAutoStartError} Run 项仍存在或无法安全清理启动器时抛出。
   */
  async disable(): Promise<void> {
    this.assertWindows();
    const deletion = await this.execute(getRegistryExecutable(), [
      "DELETE",
      RUN_KEY,
      "/V",
      RUN_VALUE_NAME,
      "/F",
    ]);
    if (deletion.code !== 0) {
      const query = await this.execute(getRegistryExecutable(), ["QUERY", RUN_KEY, "/V", RUN_VALUE_NAME]);
      if (query.code === 0) {
        const details = normalizeCommandError(deletion.stderr || deletion.stdout);
        throw new WindowsLogonAutoStartError(
          details
            ? `Windows 登录自动启动项仍存在: ${details}`
            : "Windows 登录自动启动项仍存在, 未能安全关闭。",
        );
      }
    }
    await removeAutostartFiles(this.launchSpec.managerDirectory);
  }

  /**
   * 查询当前用户的自动启动 Run 项是否存在。
   *
   * @returns Run 项存在时返回 true。
   * @throws {WindowsLogonAutoStartError} 当前平台不受支持时抛出。
   */
  async isEnabled(): Promise<boolean> {
    this.assertWindows();
    const result = await this.execute(getRegistryExecutable(), ["QUERY", RUN_KEY, "/V", RUN_VALUE_NAME]);
    return result.code === 0;
  }

  /**
   * 在已开启 Windows 登录自启时, 幂等校准引导脚本与 PowerShell 启动器。
   *
   * 当注册表自启项不存在或非 Windows 平台时直接返回 false, 不会擅自写入注册表。
   * 若磁盘脚本已是最新且无遗留旧版启动器, 返回 false 以避免无意义的磁盘写入。
   *
   * @returns 实际更新了引导脚本或清理了遗留启动器时返回 true。
   * @throws {WindowsLogonAutoStartError} manager 目录不安全或脚本写入失败时抛出。
   */
  async syncLauncherIfEnabled(): Promise<boolean> {
    if (this.platform !== "win32") {
      return false;
    }
    if (!(await this.isEnabled())) {
      return false;
    }
    const resolved = resolveAutostartLaunchSpecFromSettings(this.launchSpec);
    const effectiveFallbackSpec: GatewayDaemonLaunchSpec = resolved.source === "settings"
      ? {
          ...this.launchSpec,
          extensionPath: resolved.spec.extensionPath,
          daemonEntry: resolved.spec.daemonEntry,
        }
      : this.launchSpec;

    const nextBootstrapSource = buildAutostartBootstrapSource(effectiveFallbackSpec);
    const nextLauncherSource = buildAutostartLauncherSource(effectiveFallbackSpec);
    const bootstrapPath = getBootstrapFilePath(this.launchSpec.managerDirectory);
    const launcherPath = getLauncherFilePath(this.launchSpec.managerDirectory);
    const legacyPath = getLegacyLauncherFilePath(this.launchSpec.managerDirectory);

    const [currentBootstrap, currentLauncher, legacyExists] = await Promise.all([
      readFileIfRegular(bootstrapPath),
      readFileIfRegular(launcherPath),
      hasFileEntry(legacyPath),
    ]);
    if (
      currentBootstrap === nextBootstrapSource &&
      currentLauncher === nextLauncherSource &&
      !legacyExists
    ) {
      return false;
    }
    await writeAutostartFiles(this.launchSpec.managerDirectory, effectiveFallbackSpec);
    return true;
  }

  /**
   * 校验当前平台支持 Windows 用户登录自动启动。
   *
   * @returns Windows 平台时正常结束。
   * @throws {WindowsLogonAutoStartError} 非 Windows 平台时抛出。
   */
  private assertWindows(): void {
    if (this.platform !== "win32") {
      throw new WindowsLogonAutoStartError("Windows 登录自动启动仅支持 Windows。 ");
    }
  }
}

/**
 * 从 Pi `settings.json` 动态解析当前生效的 Hub 包入口, 兼容本地源码版、npm 版与 git 版切换。
 *
 * 解析优先级:
 * 1. 读取 `<agentDirectory>/settings.json` 的 `packages`, 过滤出未禁用且有效的本包候选。
 * 2. 若无有效候选且 `fallbackSpec.daemonEntry` 存在, 回退到 `fallbackSpec`。
 * 3. 若 `fallbackSpec.daemonEntry` 已失效, 尝试默认全局 npm 目录。
 * 4. 上述均未命中时原样返回 `fallbackSpec`。
 *
 * @param fallbackSpec 兜底启动参数。
 * @param options 可选的 agent 目录覆盖项。
 * @returns 解析后的 launch spec 与来源标记。
 */
export function resolveAutostartLaunchSpecFromSettings(
  fallbackSpec: GatewayDaemonLaunchSpec,
  options: { agentDirectory?: string } = {},
): ResolvedAutostartLaunchSpec {
  const agentDirectory = options.agentDirectory ?? dirname(fallbackSpec.managerDirectory);
  const candidates = collectPackageCandidatesFromSettings(agentDirectory);
  if (candidates.length > 0) {
    const matched = candidates.find((candidate) =>
      pathsEqual(candidate.extensionPath, fallbackSpec.extensionPath),
    ) ?? candidates[0];
    return {
      spec: {
        ...fallbackSpec,
        extensionPath: matched.extensionPath,
        daemonEntry: matched.daemonEntry,
      },
      source: "settings",
      packageRoot: matched.packageRoot,
    };
  }

  if (isExistingRegularFile(fallbackSpec.daemonEntry)) {
    return {
      spec: fallbackSpec,
      source: "fallback",
    };
  }

  const defaultNpmRoot = join(agentDirectory, "npm", "node_modules", PACKAGE_NAME);
  const defaultNpmCandidate = inspectPackageCandidate(defaultNpmRoot);
  if (defaultNpmCandidate) {
    return {
      spec: {
        ...fallbackSpec,
        extensionPath: defaultNpmCandidate.extensionPath,
        daemonEntry: defaultNpmCandidate.daemonEntry,
      },
      source: "default_npm",
      packageRoot: defaultNpmCandidate.packageRoot,
    };
  }

  return {
    spec: fallbackSpec,
    source: "fallback",
  };
}

/**
 * 生成写入 HKCU Run 的短命令, 由隐藏 PowerShell launcher 启动 daemon。
 *
 * @param spec Gateway daemon 的固定启动参数。
 * @returns 可由 Windows Run 项执行的命令行。
 */
export function buildWindowsLogonRunCommand(spec: GatewayDaemonLaunchSpec): string {
  const launcherPath = getWindowsLauncherPath(spec.managerDirectory);
  const powershellPath = win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return [
    quoteWindowsArgument(powershellPath),
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    quoteWindowsArgument(launcherPath),
  ].join(" ");
}

interface PackageCandidate {
  packageRoot: string;
  extensionPath: string;
  daemonEntry: string;
}

/**
 * 读取并解析 `settings.json` 中所有启用本扩展的 Hub 包候选。
 *
 * @param agentDirectory Pi agent 配置目录。
 * @returns 有效候选列表, 按配置声明顺序排列。
 */
function collectPackageCandidatesFromSettings(agentDirectory: string): PackageCandidate[] {
  const settingsPath = join(agentDirectory, "settings.json");
  let parsed: unknown;
  try {
    if (!isExistingRegularFile(settingsPath)) {
      return [];
    }
    parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
  } catch {
    return [];
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.packages)) {
    return [];
  }

  const candidates: PackageCandidate[] = [];
  for (const entry of parsed.packages) {
    const normalized = parseSettingsPackageEntry(entry);
    if (!normalized) {
      continue;
    }
    if (normalized.extensions && !isHubExtensionEnabled(normalized.extensions)) {
      continue;
    }
    const candidateRoot = resolvePackageSourceDirectory(normalized.source, agentDirectory);
    if (!candidateRoot) {
      continue;
    }
    const candidate = inspectPackageCandidate(candidateRoot);
    if (candidate) {
      candidates.push(candidate);
    }
  }
  return candidates;
}

/**
 * 解析 `settings.json` 单条 `packages` 项。
 *
 * @param entry 数组元素, 支持字符串或 `{ source, extensions }` 对象。
 * @returns 标准化后的 source 与可选 extensions 过滤规则; 非法项返回 undefined。
 */
function parseSettingsPackageEntry(
  entry: unknown,
): { source: string; extensions?: unknown[] } | undefined {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    return trimmed ? { source: trimmed } : undefined;
  }
  if (!isPlainRecord(entry) || typeof entry.source !== "string") {
    return undefined;
  }
  const trimmed = entry.source.trim();
  if (!trimmed) {
    return undefined;
  }
  return {
    source: trimmed,
    extensions: Array.isArray(entry.extensions) ? entry.extensions : undefined,
  };
}

/**
 * 判断包配置中的 `extensions` 数组是否保留了本包扩展入口。
 *
 * @param rules 配置项中的 `extensions` 过滤列表。
 * @returns 未被禁用时返回 true。
 */
function isHubExtensionEnabled(rules: unknown[]): boolean {
  if (rules.length === 0) {
    return false;
  }
  const positiveRules: string[] = [];
  const negativeRules: string[] = [];
  for (const item of rules) {
    if (typeof item !== "string") {
      continue;
    }
    const normalized = item.trim().replace(/\\/g, "/");
    if (!normalized) {
      continue;
    }
    if (normalized.startsWith("-")) {
      negativeRules.push(stripLeadingPatternPrefix(normalized.slice(1)));
      continue;
    }
    const rawPositive = normalized.startsWith("+") ? normalized.slice(1) : normalized;
    positiveRules.push(stripLeadingPatternPrefix(rawPositive));
  }
  if (negativeRules.some(matchesHubExtensionPattern)) {
    return false;
  }
  if (positiveRules.length > 0 && !positiveRules.some(matchesHubExtensionPattern)) {
    return false;
  }
  return true;
}

/**
 * 去掉规则前导 `./` 与 `/`。
 *
 * @param pattern 原始规则文本。
 * @returns 规范化后的相对模式。
 */
function stripLeadingPatternPrefix(pattern: string): string {
  return pattern.replace(/^\.\//, "").replace(/^\/+/, "");
}

/**
 * 判断单条扩展路径规则是否命中 `extensions/wechat-session-hub.ts`。
 *
 * @param pattern 规范化后的相对模式。
 * @returns 命中时返回 true。
 */
function matchesHubExtensionPattern(pattern: string): boolean {
  return (
    pattern === EXTENSION_RELATIVE_PATH ||
    pattern === "extensions/*.ts" ||
    pattern === "*.ts" ||
    pattern === "*" ||
    pattern === "wechat-session-hub.ts" ||
    pattern === "extensions" ||
    pattern === "extensions/"
  );
}

/**
 * 将 `settings.json` 中的包来源转换为本地文件系统根目录。
 *
 * @param source 包来源声明, 如本地路径、`npm:`、`git:` 或 `https://`。
 * @param agentDirectory Pi agent 配置目录。
 * @returns 本地候选包根目录; 不属于本包的 npm 项或无效声明返回 undefined。
 */
function resolvePackageSourceDirectory(source: string, agentDirectory: string): string | undefined {
  if (source.startsWith("npm:")) {
    const spec = source.slice(4).trim();
    if (spec === PACKAGE_NAME || spec.startsWith(`${PACKAGE_NAME}@`)) {
      return join(agentDirectory, "npm", "node_modules", PACKAGE_NAME);
    }
    return undefined;
  }
  if (/^(git:|https?:\/\/|ssh:\/\/)/i.test(source)) {
    let rest = source.startsWith("git:") ? source.slice(4) : source;
    rest = rest.replace(/^(https?|ssh):\/\//i, "");
    const firstSlash = rest.indexOf("/");
    const userAt = rest.indexOf("@");
    if (userAt !== -1 && (firstSlash === -1 || userAt < firstSlash)) {
      rest = rest.slice(userAt + 1);
    }
    const slashAfterUser = rest.indexOf("/");
    const colonIdx = rest.indexOf(":");
    if (colonIdx !== -1 && (slashAfterUser === -1 || colonIdx < slashAfterUser)) {
      const afterColon = rest.slice(colonIdx + 1);
      if (!/^\d+\//.test(afterColon)) {
        rest = `${rest.slice(0, colonIdx)}/${afterColon}`;
      }
    }
    const slashIdx = rest.indexOf("/");
    if (slashIdx !== -1) {
      const refAtIdx = rest.indexOf("@", slashIdx);
      if (refAtIdx !== -1) {
        rest = rest.slice(0, refAtIdx);
      }
    }
    rest = rest.replace(/\.git$/i, "").replace(/\/+$/, "");
    const segments = rest.split("/").filter(Boolean);
    if (segments.length < 2) {
      return undefined;
    }
    return join(agentDirectory, "git", ...segments);
  }
  return isAbsolute(source) ? resolve(source) : resolve(agentDirectory, source);
}

/**
 * 校验候选包目录是否为完整的 `pi-wechat-session-hub` 安装或源码仓库。
 *
 * @param packageRoot 候选包根目录。
 * @returns 校验通过时返回标准化入口路径, 否则返回 undefined。
 */
function inspectPackageCandidate(packageRoot: string): PackageCandidate | undefined {
  const manifestPath = join(packageRoot, "package.json");
  if (!isExistingRegularFile(manifestPath)) {
    return undefined;
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (!isPlainRecord(manifest) || manifest.name !== PACKAGE_NAME) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const extensionPath = join(packageRoot, "extensions", "wechat-session-hub.ts");
  if (!isExistingRegularFile(extensionPath)) {
    return undefined;
  }

  const mjsDaemonEntry = join(packageRoot, "extensions", "daemon-entry.mjs");
  const tsDaemonEntry = join(packageRoot, "src", "runtime", "gateway-daemon.ts");
  const daemonEntry = isExistingRegularFile(mjsDaemonEntry)
    ? mjsDaemonEntry
    : isExistingRegularFile(tsDaemonEntry)
      ? tsDaemonEntry
      : undefined;
  if (!daemonEntry) {
    return undefined;
  }
  return {
    packageRoot,
    extensionPath,
    daemonEntry,
  };
}

/**
 * 在 manager 私有目录中原子写入引导器与隐藏 PowerShell 启动器, 并清理遗留文件。
 *
 * @param managerDirectory Hub 私有数据目录。
 * @param spec Gateway daemon 的兜底启动参数。
 * @returns 写入完成后正常结束。
 * @throws {WindowsLogonAutoStartError} manager 目录不安全或文件无法写入时抛出。
 */
async function writeAutostartFiles(
  managerDirectory: string,
  spec: GatewayDaemonLaunchSpec,
): Promise<void> {
  await assertSafeManagerDirectory(managerDirectory);
  const bootstrapPath = getBootstrapFilePath(managerDirectory);
  const launcherPath = getLauncherFilePath(managerDirectory);
  const bootstrapSource = buildAutostartBootstrapSource(spec);
  const launcherSource = buildAutostartLauncherSource(spec);

  await writeSafeAutostartFile(bootstrapPath, bootstrapSource);
  await writeSafeAutostartFile(launcherPath, launcherSource);
  await unlinkIfPresent(getLegacyLauncherFilePath(managerDirectory));
}

/**
 * 校验 manager 私有目录存在且不是符号链接。
 *
 * @param managerDirectory Hub 私有数据目录。
 * @returns 目录合法时正常结束。
 * @throws {WindowsLogonAutoStartError} 目录不存在、不可访问或为符号链接时抛出。
 */
async function assertSafeManagerDirectory(managerDirectory: string): Promise<void> {
  let directoryInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    directoryInfo = await lstat(managerDirectory);
  } catch (error) {
    throw new WindowsLogonAutoStartError(
      `自动启动数据目录不存在或不可访问 (${isNodeError(error) ? error.code : "UnknownError"})。请先执行 /wx start。`,
    );
  }
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw new WindowsLogonAutoStartError("自动启动目录不是安全的普通目录, 拒绝写入 launcher。 ");
  }
}

/**
 * 以防符号链接覆盖、临时文件落盘并原子替换的方式写入自启动文件。
 *
 * @param targetPath 目标文件绝对路径。
 * @param content UTF-8 文本内容。
 * @returns 替换完成后正常结束。
 * @throws {WindowsLogonAutoStartError} 目标为符号链接或写入失败时抛出。
 */
async function writeSafeAutostartFile(targetPath: string, content: string): Promise<void> {
  try {
    const existing = await lstat(targetPath);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new WindowsLogonAutoStartError("自动启动 launcher 路径不是普通文件, 拒绝覆盖。 ");
    }
  } catch (error) {
    if (error instanceof WindowsLogonAutoStartError) {
      throw error;
    }
    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw error;
    }
  }

  const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporaryPath, targetPath);
    } catch (error) {
      if (isNodeError(error) && (error.code === "EEXIST" || error.code === "EPERM")) {
        await unlink(targetPath).catch(() => undefined);
        await rename(temporaryPath, targetPath);
      } else {
        throw error;
      }
    }
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw new WindowsLogonAutoStartError(
      `无法写入自动启动 launcher (${error instanceof Error ? `${error.name}: ${error.message}` : "UnknownError"})。`,
    );
  }
}

/**
 * 生成供 Windows Run 项调用的隐藏 PowerShell launcher 源码。
 *
 * @param spec Gateway daemon 启动参数。
 * @returns PowerShell 5.1 兼容的启动脚本文本。
 */
function buildAutostartLauncherSource(spec: GatewayDaemonLaunchSpec): string {
  const bootstrapPath = getWindowsBootstrapPath(spec.managerDirectory);
  const logPath = getWindowsLogPath(spec.managerDirectory);
  // Windows PowerShell 5.1 读取无 BOM 的脚本时默认使用系统 ANSI/GBK 代码页,
  // 必须写入 UTF-8 BOM 以避免日志文本中的中文字符把引号吃掉导致语法报错。
  return "\uFEFF" + [
    "$ErrorActionPreference = 'Stop'",
    `$logFile = ${quotePowerShellLiteral(logPath)}`,
    "function Write-AutoStartLog([string]$message) {",
    "  try {",
    "    $line = \"$([DateTime]::UtcNow.ToString('o')) [ps1] $message\"",
    "    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8",
    "  } catch {}",
    "}",
    "try {",
    `  $node = ${quotePowerShellLiteral(spec.piInvocation.command)}`,
    "  if (-not (Test-Path -LiteralPath $node -PathType Leaf)) {",
    "    $foundNode = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source",
    "    if ($foundNode) { $node = $foundNode }",
    "  }",
    "  if (-not $node -or -not (Test-Path -LiteralPath $node -PathType Leaf)) {",
    "    throw '找不到可用的 node.exe 可执行文件。'",
    "  }",
    `  $bootstrap = ${quotePowerShellLiteral(bootstrapPath)}`,
    "  if (-not (Test-Path -LiteralPath $bootstrap -PathType Leaf)) {",
    "    throw \"找不到自启动引导脚本: $bootstrap\"",
    "  }",
    `  $arguments = ${quotePowerShellLiteral(quoteWindowsArgument(bootstrapPath))}`,
    `  $workingDirectory = ${quotePowerShellLiteral(spec.managerDirectory)}`,
    "  $env:PI_WECHAT_HUB_DAEMON = '1'",
    "  Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $workingDirectory -WindowStyle Hidden",
    "} catch {",
    "  Write-AutoStartLog \"启动引导失败: $($_.Exception.Message)\"",
    "  exit 1",
    "}",
    "",
  ].join("\r\n");
}

/**
 * 生成零外部依赖的 Node 自启动动态引导脚本 `gateway-autostart-bootstrap.mjs`。
 *
 * 登录时按当前 `settings.json` 动态解析本地源码版或 npm/git 版入口,
 * 解析失败或入口失效时记录不含敏感凭证的安全日志到 `gateway-autostart.log`。
 *
 * @param fallbackSpec 兜底启动参数。
 * @returns 可直接由 Node 执行的 ESM 源码文本。
 */
function buildAutostartBootstrapSource(fallbackSpec: GatewayDaemonLaunchSpec): string {
  const serializedFallbackSpec = JSON.stringify(fallbackSpec);
  return `import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const PACKAGE_NAME = "pi-wechat-session-hub";
const EXTENSION_RELATIVE_PATH = "extensions/wechat-session-hub.ts";
const AUTOSTART_LOG_FILE_NAME = "gateway-autostart.log";
const MAX_LOG_BYTES = 64 * 1024;
const KEEP_LOG_BYTES = 32 * 1024;
const FALLBACK_SPEC = ${serializedFallbackSpec};

function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExistingRegularFile(filePath) {
  try {
    return typeof filePath === "string" && filePath.length > 0 && existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function pathsEqual(left, right) {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function stripLeadingPatternPrefix(pattern) {
  return pattern.replace(/^\\.\\//, "").replace(/^\\/+/, "");
}

function matchesHubExtensionPattern(pattern) {
  return (
    pattern === EXTENSION_RELATIVE_PATH ||
    pattern === "extensions/*.ts" ||
    pattern === "*.ts" ||
    pattern === "*" ||
    pattern === "wechat-session-hub.ts" ||
    pattern === "extensions" ||
    pattern === "extensions/"
  );
}

function isHubExtensionEnabled(rules) {
  if (rules.length === 0) {
    return false;
  }
  const positiveRules = [];
  const negativeRules = [];
  for (const item of rules) {
    if (typeof item !== "string") {
      continue;
    }
    const normalized = item.trim().replace(/\\\\/g, "/");
    if (!normalized) {
      continue;
    }
    if (normalized.startsWith("-")) {
      negativeRules.push(stripLeadingPatternPrefix(normalized.slice(1)));
      continue;
    }
    const rawPositive = normalized.startsWith("+") ? normalized.slice(1) : normalized;
    positiveRules.push(stripLeadingPatternPrefix(rawPositive));
  }
  if (negativeRules.some(matchesHubExtensionPattern)) {
    return false;
  }
  if (positiveRules.length > 0 && !positiveRules.some(matchesHubExtensionPattern)) {
    return false;
  }
  return true;
}

function parseSettingsPackageEntry(entry) {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    return trimmed ? { source: trimmed } : undefined;
  }
  if (!isPlainRecord(entry) || typeof entry.source !== "string") {
    return undefined;
  }
  const trimmed = entry.source.trim();
  if (!trimmed) {
    return undefined;
  }
  return {
    source: trimmed,
    extensions: Array.isArray(entry.extensions) ? entry.extensions : undefined,
  };
}

function resolvePackageSourceDirectory(source, agentDirectory) {
  if (source.startsWith("npm:")) {
    const spec = source.slice(4).trim();
    if (spec === PACKAGE_NAME || spec.startsWith(PACKAGE_NAME + "@")) {
      return join(agentDirectory, "npm", "node_modules", PACKAGE_NAME);
    }
    return undefined;
  }
  if (/^(git:|https?:\\/\\/|ssh:\\/\\/)/i.test(source)) {
    let rest = source.startsWith("git:") ? source.slice(4) : source;
    rest = rest.replace(/^(https?|ssh):\\/\\//i, "");
    const firstSlash = rest.indexOf("/");
    const userAt = rest.indexOf("@");
    if (userAt !== -1 && (firstSlash === -1 || userAt < firstSlash)) {
      rest = rest.slice(userAt + 1);
    }
    const slashAfterUser = rest.indexOf("/");
    const colonIdx = rest.indexOf(":");
    if (colonIdx !== -1 && (slashAfterUser === -1 || colonIdx < slashAfterUser)) {
      const afterColon = rest.slice(colonIdx + 1);
      if (!/^\\d+\\//.test(afterColon)) {
        rest = rest.slice(0, colonIdx) + "/" + afterColon;
      }
    }
    const slashIdx = rest.indexOf("/");
    if (slashIdx !== -1) {
      const refAtIdx = rest.indexOf("@", slashIdx);
      if (refAtIdx !== -1) {
        rest = rest.slice(0, refAtIdx);
      }
    }
    rest = rest.replace(/\\.git$/i, "").replace(/\\/+$/, "");
    const segments = rest.split("/").filter(Boolean);
    if (segments.length < 2) {
      return undefined;
    }
    return join(agentDirectory, "git", ...segments);
  }
  return isAbsolute(source) ? resolve(source) : resolve(agentDirectory, source);
}

function inspectPackageCandidate(packageRoot) {
  const manifestPath = join(packageRoot, "package.json");
  if (!isExistingRegularFile(manifestPath)) {
    return undefined;
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!isPlainRecord(manifest) || manifest.name !== PACKAGE_NAME) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const extensionPath = join(packageRoot, "extensions", "wechat-session-hub.ts");
  if (!isExistingRegularFile(extensionPath)) {
    return undefined;
  }
  const mjsDaemonEntry = join(packageRoot, "extensions", "daemon-entry.mjs");
  const tsDaemonEntry = join(packageRoot, "src", "runtime", "gateway-daemon.ts");
  const daemonEntry = isExistingRegularFile(mjsDaemonEntry)
    ? mjsDaemonEntry
    : isExistingRegularFile(tsDaemonEntry)
      ? tsDaemonEntry
      : undefined;
  if (!daemonEntry) {
    return undefined;
  }
  return { packageRoot, extensionPath, daemonEntry };
}

function collectPackageCandidatesFromSettings(agentDirectory) {
  const settingsPath = join(agentDirectory, "settings.json");
  let parsed;
  try {
    if (!isExistingRegularFile(settingsPath)) {
      return [];
    }
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return [];
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.packages)) {
    return [];
  }
  const candidates = [];
  for (const entry of parsed.packages) {
    const normalized = parseSettingsPackageEntry(entry);
    if (!normalized) {
      continue;
    }
    if (normalized.extensions && !isHubExtensionEnabled(normalized.extensions)) {
      continue;
    }
    const candidateRoot = resolvePackageSourceDirectory(normalized.source, agentDirectory);
    if (!candidateRoot) {
      continue;
    }
    const candidate = inspectPackageCandidate(candidateRoot);
    if (candidate) {
      candidates.push(candidate);
    }
  }
  return candidates;
}

function resolveLaunchSpec(fallbackSpec) {
  const agentDirectory = dirname(fallbackSpec.managerDirectory);
  const candidates = collectPackageCandidatesFromSettings(agentDirectory);
  if (candidates.length > 0) {
    const matched = candidates.find((candidate) =>
      pathsEqual(candidate.extensionPath, fallbackSpec.extensionPath),
    ) ?? candidates[0];
    return {
      spec: {
        ...fallbackSpec,
        extensionPath: matched.extensionPath,
        daemonEntry: matched.daemonEntry,
      },
      source: "settings",
      packageRoot: matched.packageRoot,
    };
  }
  if (isExistingRegularFile(fallbackSpec.daemonEntry)) {
    return { spec: fallbackSpec, source: "fallback" };
  }
  const defaultNpmRoot = join(agentDirectory, "npm", "node_modules", PACKAGE_NAME);
  const defaultNpmCandidate = inspectPackageCandidate(defaultNpmRoot);
  if (defaultNpmCandidate) {
    return {
      spec: {
        ...fallbackSpec,
        extensionPath: defaultNpmCandidate.extensionPath,
        daemonEntry: defaultNpmCandidate.daemonEntry,
      },
      source: "default_npm",
      packageRoot: defaultNpmCandidate.packageRoot,
    };
  }
  return { spec: fallbackSpec, source: "fallback" };
}

function appendAutostartLog(logPath, message) {
  try {
    if (existsSync(logPath) && statSync(logPath).size > MAX_LOG_BYTES) {
      const content = readFileSync(logPath, "utf8");
      const sliced = content.slice(-KEEP_LOG_BYTES);
      const lineStart = sliced.indexOf("\\n");
      const trimmed = lineStart >= 0 ? sliced.slice(lineStart + 1) : sliced;
      writeFileSync(logPath, trimmed, "utf8");
    }
    appendFileSync(logPath, new Date().toISOString() + " [bootstrap] " + message + "\\n", "utf8");
  } catch {
  }
}

function main() {
  const logPath = join(FALLBACK_SPEC.managerDirectory, AUTOSTART_LOG_FILE_NAME);
  const resolved = resolveLaunchSpec(FALLBACK_SPEC);
  const nodeExecutable = isExistingRegularFile(resolved.spec.piInvocation?.command)
    ? resolved.spec.piInvocation.command
    : process.execPath;

  if (!isExistingRegularFile(resolved.spec.daemonEntry)) {
    appendAutostartLog(
      logPath,
      "未找到可用的 daemon 入口 (" + String(resolved.spec.daemonEntry) + "), 跳过本次自启。",
    );
    process.exitCode = 1;
    return;
  }

  const effectiveSpec = {
    ...resolved.spec,
    piInvocation: {
      ...resolved.spec.piInvocation,
      command: nodeExecutable,
    },
  };
  const payload = Buffer.from(JSON.stringify(effectiveSpec), "utf8").toString("base64url");
  const args = [
    ...(effectiveSpec.daemonEntry.endsWith(".ts") ? ["--experimental-transform-types"] : []),
    effectiveSpec.daemonEntry,
    "--launch-payload",
    payload,
  ];
  const child = spawn(nodeExecutable, args, {
    cwd: effectiveSpec.managerDirectory,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      PI_WECHAT_HUB_DAEMON: "1",
    },
  });
  child.once("error", (error) => {
    appendAutostartLog(logPath, "启动后台 daemon 失败: " + error.message);
    process.exitCode = 1;
  });
  appendAutostartLog(
    logPath,
    "已拉起后台 daemon (source=" + resolved.source + ", pid=" + String(child.pid ?? "unknown") + ")",
  );
  child.unref();
}

main();
`;
}

/**
 * 清理自启动生成的 launcher、bootstrap 及遗留脚本。
 *
 * @param managerDirectory Hub 私有数据目录。
 * @returns 清理完成或文件已不存在时正常结束。
 * @throws {WindowsLogonAutoStartError} 文件存在但无法删除时抛出。
 */
async function removeAutostartFiles(managerDirectory: string): Promise<void> {
  const targets = [
    getLauncherFilePath(managerDirectory),
    getBootstrapFilePath(managerDirectory),
    getLegacyLauncherFilePath(managerDirectory),
  ];
  for (const filePath of targets) {
    try {
      await unlink(filePath);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw new WindowsLogonAutoStartError("自动启动项已处理, 但 launcher 文件无法清理。 ");
      }
    }
  }
}

/**
 * 若指定路径存在则删除, 忽略不存在或非致命清理失败。
 *
 * @param filePath 待清理文件路径。
 * @returns 无返回值。
 */
async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
  }
}

/**
 * 读取普通文本文件内容, 不存在或为非常规文件时返回 undefined。
 *
 * @param filePath 文件路径。
 * @returns UTF-8 文本内容或 undefined。
 */
async function readFileIfRegular(filePath: string): Promise<string | undefined> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) {
      return undefined;
    }
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * 检查给定路径是否存在目录项 (含普通文件或符号链接)。
 *
 * @param filePath 文件路径。
 * @returns 路径存在时返回 true。
 */
async function hasFileEntry(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断路径是否为存在的普通文件。
 *
 * @param filePath 待检查路径。
 * @returns 为普通文件时返回 true。
 */
function isExistingRegularFile(filePath: string): boolean {
  try {
    return filePath.length > 0 && existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 判断未知值是否为普通键值对象。
 *
 * @param value 待判断值。
 * @returns 非数组非 null 对象时返回 true。
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 比较两个路径是否指向同一位置 (Windows 上忽略大小写)。
 *
 * @param left 左侧路径。
 * @param right 右侧路径。
 * @returns 路径一致时返回 true。
 */
function pathsEqual(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

/**
 * 计算 launcher 的当前平台路径。
 *
 * @param managerDirectory Hub 私有数据目录。
 * @returns 当前平台的文件系统路径。
 */
function getLauncherFilePath(managerDirectory: string): string {
  return join(managerDirectory, LAUNCHER_FILE_NAME);
}

/**
 * 计算 bootstrap 的当前平台路径。
 *
 * @param managerDirectory Hub 私有数据目录。
 * @returns 当前平台的文件系统路径。
 */
function getBootstrapFilePath(managerDirectory: string): string {
  return join(managerDirectory, BOOTSTRAP_FILE_NAME);
}

/**
 * 计算遗留 JS launcher 的当前平台路径。
 *
 * @param managerDirectory Hub 私有数据目录。
 * @returns 当前平台的文件系统路径。
 */
function getLegacyLauncherFilePath(managerDirectory: string): string {
  return join(managerDirectory, LEGACY_LAUNCHER_FILE_NAME);
}

/**
 * 计算 launcher 的 Windows 路径。
 *
 * @param managerDirectory Hub 私有数据目录。
 * @returns Windows 风格绝对路径。
 */
function getWindowsLauncherPath(managerDirectory: string): string {
  return win32.join(managerDirectory, LAUNCHER_FILE_NAME);
}

/**
 * 计算 bootstrap 的 Windows 路径。
 *
 * @param managerDirectory Hub 私有数据目录。
 * @returns Windows 风格绝对路径。
 */
function getWindowsBootstrapPath(managerDirectory: string): string {
  return win32.join(managerDirectory, BOOTSTRAP_FILE_NAME);
}

/**
 * 计算自启动日志的 Windows 路径。
 *
 * @param managerDirectory Hub 私有数据目录。
 * @returns Windows 风格绝对路径。
 */
function getWindowsLogPath(managerDirectory: string): string {
  return win32.join(managerDirectory, AUTOSTART_LOG_FILE_NAME);
}

/**
 * 将字符串安全包入 PowerShell 单引号字面量。
 *
 * @param value 原始字符串。
 * @returns PowerShell 单引号字面量。
 */
function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * 清理并压缩注册表命令错误文本。
 *
 * @param text reg.exe 标准错误或标准输出。
 * @returns 单行错误说明。
 */
function normalizeCommandError(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim().slice(0, 240);
}

/**
 * 判断未知值是否为携带 Node 错误码的异常。
 *
 * @param error 待判断值。
 * @returns 值为 Node.js 文件系统错误时返回 true。
 */
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * 按 Windows argv 规则引用一个 command line 参数。
 *
 * @param value 原始参数。
 * @returns 可作为单个 argv 参数解析的引用字符串。
 */
export function quoteWindowsArgument(value: string): string {
  if (value.length > 0 && !/[\s"]/.test(value)) {
    return value;
  }
  let quoted = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      quoted += "\\".repeat(backslashes * 2 + 1);
      quoted += '"';
      backslashes = 0;
      continue;
    }
    quoted += "\\".repeat(backslashes);
    quoted += character;
    backslashes = 0;
  }
  quoted += "\\".repeat(backslashes * 2);
  quoted += '"';
  return quoted;
}

/**
 * 获取 Windows 注册表 CLI 的绝对路径。
 *
 * @returns System32 下的 reg.exe 路径。
 */
function getRegistryExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  return win32.join(systemRoot, "System32", "reg.exe");
}

/**
 * 使用 execFile 调用 reg.exe, 不经过 shell。
 *
 * @param executable 固定的 Windows 注册表 CLI。
 * @param args 结构化 argv 参数。
 * @returns exit code、stdout 与 stderr。
 */
function executeRegistryCommand(executable: string, args: string[]): Promise<RegistryCommandResult> {
  return new Promise<RegistryCommandResult>((resolveResult, rejectResult) => {
    execFile(executable, args, {
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 64 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) {
        resolveResult({ code: 0, stdout, stderr });
        return;
      }
      const rawExitCode = error.code;
      const exitCode = typeof rawExitCode === "number"
        ? rawExitCode
        : typeof rawExitCode === "string" && /^\d+$/.test(rawExitCode)
          ? Number(rawExitCode)
          : undefined;
      if (exitCode !== undefined) {
        resolveResult({ code: exitCode, stdout, stderr });
        return;
      }
      rejectResult(new WindowsLogonAutoStartError("无法访问当前用户的自动启动注册表项。 "));
    });
  });
}
