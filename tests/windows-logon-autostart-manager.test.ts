import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import {
  WindowsLogonAutoStartError,
  WindowsLogonAutoStartManager,
  buildWindowsLogonRunCommand,
  resolveAutostartLaunchSpecFromSettings,
} from "../src/runtime/windows-logon-autostart-manager.ts";
import {
  decodeGatewayDaemonLaunchSpec,
  type GatewayDaemonLaunchSpec,
} from "../src/runtime/gateway-service-controller.ts";

const launchSpec: GatewayDaemonLaunchSpec = {
  managerDirectory: "C:\\Users\\tester\\.pi\\agent\\wechat-session-manager",
  extensionPath: "C:\\Program Files\\Pi Hub\\extensions\\wechat-session-hub.ts",
  daemonEntry: "C:\\Program Files\\Pi Hub\\src\\runtime\\gateway-daemon.ts",
  piInvocation: {
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: ["C:\\Program Files\\Pi\\dist\\cli.js"],
  },
};

/**
 * 在临时目录下创建测试用的最小 Hub 包结构。
 *
 * @param packageRoot 目标包根目录。
 * @param options 包名与标记选项。
 * @returns 生成的 extensionPath 与 daemonEntry 路径。
 */
async function createMockHubPackage(
  packageRoot: string,
  options: {
    packageName?: string;
    daemonEntryKind?: "mjs" | "ts" | "none";
    resultMarker?: string;
  } = {},
): Promise<{ extensionPath: string; daemonEntry: string }> {
  const packageName = options.packageName ?? "pi-wechat-session-hub";
  const daemonEntryKind = options.daemonEntryKind ?? "mjs";
  const extensionsDirectory = join(packageRoot, "extensions");
  await mkdir(extensionsDirectory, { recursive: true });
  await writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify({ name: packageName, version: "0.1.5" }, null, 2),
    "utf8",
  );
  const extensionPath = join(extensionsDirectory, "wechat-session-hub.ts");
  await writeFile(extensionPath, "export default function () {}\n", "utf8");

  if (daemonEntryKind === "none") {
    return { extensionPath, daemonEntry: "" };
  }
  if (daemonEntryKind === "ts") {
    const runtimeDirectory = join(packageRoot, "src", "runtime");
    await mkdir(runtimeDirectory, { recursive: true });
    const daemonEntry = join(runtimeDirectory, "gateway-daemon.ts");
    await writeFile(daemonEntry, "export {};\n", "utf8");
    return { extensionPath, daemonEntry };
  }
  const daemonEntry = join(extensionsDirectory, "daemon-entry.mjs");
  const marker = JSON.stringify(options.resultMarker ?? packageRoot);
  const daemonScript = [
    "import { renameSync, writeFileSync } from 'node:fs';",
    "const resultFile = process.env.PI_WECHAT_TEST_RESULT_FILE;",
    "if (resultFile) {",
    "  const idx = process.argv.indexOf('--launch-payload');",
    "  const payload = idx >= 0 ? process.argv[idx + 1] : '';",
    "  const tmp = resultFile + '.tmp';",
    `  writeFileSync(tmp, JSON.stringify({ marker: ${marker}, execArgv: process.execArgv, payload }), 'utf8');`,
    "  renameSync(tmp, resultFile);",
    "}",
    "process.exit(0);",
    "",
  ].join("\n");
  await writeFile(daemonEntry, daemonScript, "utf8");
  return { extensionPath, daemonEntry };
}

/**
 * 运行一次 `node <scriptPath>` 并收集退出码与输出。
 *
 * @param scriptPath 待执行的 Node 脚本路径。
 * @param env 额外环境变量。
 * @returns 退出码、标准输出与标准错误。
 */
function runNodeScript(
  scriptPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveResult, rejectResult) => {
    execFile(
      process.execPath,
      [scriptPath],
      { env, timeout: 10000, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolveResult({ code: 0, stdout, stderr });
          return;
        }
        const rawCode = error.code;
        if (typeof rawCode === "number") {
          resolveResult({ code: rawCode, stdout, stderr });
          return;
        }
        rejectResult(error);
      },
    );
  });
}

/**
 * 通过文件系统事件等待结果文件原子写入完成, 避免固定延时。
 *
 * @param resultFile 期望出现的结果文件路径。
 * @param timeoutMs 超时毫秒数。
 * @returns 解析后的 JSON 结果对象。
 */
async function waitForResultJson(
  resultFile: string,
  timeoutMs = 5000,
): Promise<{ marker: string; execArgv: string[]; payload: string }> {
  const parentDirectory = dirname(resultFile);
  const targetName = basename(resultFile);
  if (existsSync(resultFile)) {
    return JSON.parse(await readFile(resultFile, "utf8")) as {
      marker: string;
      execArgv: string[];
      payload: string;
    };
  }
  await new Promise<void>((resolveWait, rejectWait) => {
    let settled = false;
    const watcher = watch(parentDirectory, (_eventType, filename) => {
      if (!settled && (!filename || filename === targetName) && existsSync(resultFile)) {
        settled = true;
        clearTimeout(timer);
        watcher.close();
        resolveWait();
      }
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        watcher.close();
        rejectWait(new Error(`等待引导结果文件超时: ${resultFile}`));
      }
    }, timeoutMs);
    if (existsSync(resultFile) && !settled) {
      settled = true;
      clearTimeout(timer);
      watcher.close();
      resolveWait();
    }
  });
  return JSON.parse(await readFile(resultFile, "utf8")) as {
    marker: string;
    execArgv: string[];
    payload: string;
  };
}

test("Run 项命令使用当前用户隐藏 PowerShell launcher, 不受 schtasks /TR 长度限制", () => {
  const command = buildWindowsLogonRunCommand(launchSpec);
  assert.match(command, /powershell\.exe/);
  assert.match(command, /-WindowStyle Hidden/);
  assert.match(command, /gateway-autostart-launcher\.ps1/);
  assert.ok(command.length < 261);
  assert.doesNotMatch(command, /--launch-payload/);
});

test("启用时写入隐藏 launcher 与动态 bootstrap, 关闭时全部清理含遗留脚本", async () => {
  const managerDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-run-key-"));
  const spec = { ...launchSpec, managerDirectory };
  const calls: Array<{ executable: string; args: string[] }> = [];
  const manager = new WindowsLogonAutoStartManager(spec, {
    platform: "win32",
    execute: async (executable, args) => {
      calls.push({ executable, args });
      return { code: 0, stdout: "The operation completed successfully.", stderr: "" };
    },
  });
  const launcherPath = join(managerDirectory, "gateway-autostart-launcher.ps1");
  const bootstrapPath = join(managerDirectory, "gateway-autostart-bootstrap.mjs");
  const legacyPath = join(managerDirectory, "gateway-autostart-launcher.mjs");

  try {
    await writeFile(legacyPath, "// legacy", "utf8");
    await manager.enable();
    const launcher = await readFile(launcherPath, "utf8");
    const bootstrap = await readFile(bootstrapPath, "utf8");
    assert.equal(launcher.startsWith("\uFEFF"), true);
    assert.match(launcher, /Start-Process -FilePath \$node/);
    assert.match(launcher, /-WindowStyle Hidden/);
    assert.match(launcher, /gateway-autostart-bootstrap\.mjs/);
    assert.doesNotMatch(launcher, /--launch-payload/);
    assert.match(bootstrap, /--experimental-transform-types/);
    assert.match(bootstrap, /--launch-payload/);
    await assert.rejects(stat(legacyPath));

    assert.equal(calls.length, 1);
    assert.match(calls[0].executable, /reg\.exe$/i);
    assert.ok(calls[0].args.includes("ADD"));
    assert.ok(calls[0].args.includes(String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`));
    assert.ok(calls[0].args.includes("PiWeChatSessionHub"));
    const runValue = calls[0].args[calls[0].args.indexOf("/D") + 1];
    assert.ok(runValue.length < 261);

    assert.equal(await manager.isEnabled(), true);
    assert.ok(calls.at(-1)?.args.includes("QUERY"));

    await manager.disable();
    assert.ok(calls.at(-1)?.args.includes("DELETE"));
    await assert.rejects(stat(launcherPath));
    await assert.rejects(stat(bootstrapPath));
    await assert.rejects(stat(legacyPath));
  } finally {
    await rm(managerDirectory, { recursive: true, force: true });
  }
});

test(".mjs daemon shim 的 Windows launcher 不传 Node TS flag", async () => {
  const managerDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-run-key-mjs-"));
  const spec = {
    ...launchSpec,
    managerDirectory,
    daemonEntry: "C:\\Program Files\\Pi Hub\\extensions\\daemon-entry.mjs",
  };
  const manager = new WindowsLogonAutoStartManager(spec, {
    platform: "win32",
    execute: async () => ({ code: 0, stdout: "ok", stderr: "" }),
  });
  const launcherPath = join(managerDirectory, "gateway-autostart-launcher.ps1");
  const bootstrapPath = join(managerDirectory, "gateway-autostart-bootstrap.mjs");
  try {
    await manager.enable();
    const launcher = await readFile(launcherPath, "utf8");
    const bootstrap = await readFile(bootstrapPath, "utf8");
    assert.doesNotMatch(launcher, /--experimental-transform-types/);
    assert.match(bootstrap, /daemon-entry\.mjs/);
    assert.match(bootstrap, /--launch-payload/);
  } finally {
    await rm(managerDirectory, { recursive: true, force: true });
  }
});

test("注册表拒绝写入时保留 Windows 返回原因", async () => {
  const managerDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-run-key-fail-"));
  const manager = new WindowsLogonAutoStartManager(
    { ...launchSpec, managerDirectory },
    {
      platform: "win32",
      execute: async () => ({ code: 1, stdout: "", stderr: "Access is denied." }),
    },
  );
  try {
    await assert.rejects(
      manager.enable(),
      (error: unknown) => error instanceof WindowsLogonAutoStartError && /Access is denied/.test(error.message),
    );
  } finally {
    await rm(managerDirectory, { recursive: true, force: true });
  }
});

test("非 Windows 平台拒绝创建 Windows 登录自动启动项", async () => {
  const manager = new WindowsLogonAutoStartManager(launchSpec, { platform: "linux" });
  await assert.rejects(manager.enable(), /仅支持 Windows/);
});

test("resolveAutostartLaunchSpecFromSettings 支持本地、npm、git、禁用过滤与兜底回退", async () => {
  const agentDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-resolve-"));
  const managerDirectory = join(agentDirectory, "wechat-session-manager");
  await mkdir(managerDirectory, { recursive: true });

  const localPackageRoot = join(agentDirectory, "local-repo");
  const npmPackageRoot = join(agentDirectory, "npm", "node_modules", "pi-wechat-session-hub");
  const gitPackageRoot = join(agentDirectory, "git", "github.com", "yangfeng20", "pi-wechat-session-hub");
  const otherPackageRoot = join(agentDirectory, "other-plugin");

  try {
    const localFiles = await createMockHubPackage(localPackageRoot);
    const npmFiles = await createMockHubPackage(npmPackageRoot);
    const gitFiles = await createMockHubPackage(gitPackageRoot);
    await createMockHubPackage(otherPackageRoot, { packageName: "other-pi-plugin" });

    const fallbackSpec: GatewayDaemonLaunchSpec = {
      managerDirectory,
      extensionPath: npmFiles.extensionPath,
      daemonEntry: npmFiles.daemonEntry,
      piInvocation: { command: process.execPath, args: ["cli.js"] },
    };

    await writeFile(
      join(agentDirectory, "settings.json"),
      JSON.stringify({
        packages: [
          otherPackageRoot,
          { source: localPackageRoot, extensions: ["+extensions\\wechat-session-hub.ts"] },
        ],
      }),
      "utf8",
    );
    const localResolved = resolveAutostartLaunchSpecFromSettings(fallbackSpec);
    assert.equal(localResolved.source, "settings");
    assert.equal(localResolved.spec.daemonEntry, localFiles.daemonEntry);
    assert.equal(localResolved.spec.extensionPath, localFiles.extensionPath);

    await writeFile(
      join(agentDirectory, "settings.json"),
      JSON.stringify({
        packages: ["npm:pi-wechat-session-hub@0.1.5"],
      }),
      "utf8",
    );
    const npmResolved = resolveAutostartLaunchSpecFromSettings({
      ...fallbackSpec,
      extensionPath: localFiles.extensionPath,
      daemonEntry: localFiles.daemonEntry,
    });
    assert.equal(npmResolved.source, "settings");
    assert.equal(npmResolved.spec.daemonEntry, npmFiles.daemonEntry);

    await writeFile(
      join(agentDirectory, "settings.json"),
      JSON.stringify({
        packages: ["https://github.com/yangfeng20/pi-wechat-session-hub.git@v0.1.5"],
      }),
      "utf8",
    );
    const gitResolved = resolveAutostartLaunchSpecFromSettings(fallbackSpec);
    assert.equal(gitResolved.source, "settings");
    assert.equal(gitResolved.spec.daemonEntry, gitFiles.daemonEntry);

    await writeFile(
      join(agentDirectory, "settings.json"),
      JSON.stringify({
        packages: [
          { source: localPackageRoot, extensions: ["-extensions\\wechat-session-hub.ts"] },
          { source: "npm:pi-wechat-session-hub", extensions: [] },
          "git:github.com/yangfeng20/pi-wechat-session-hub",
        ],
      }),
      "utf8",
    );
    const filteredResolved = resolveAutostartLaunchSpecFromSettings(fallbackSpec);
    assert.equal(filteredResolved.source, "settings");
    assert.equal(filteredResolved.spec.daemonEntry, gitFiles.daemonEntry);

    await writeFile(
      join(agentDirectory, "settings.json"),
      JSON.stringify({ packages: [{ source: localPackageRoot, extensions: ["+extensions/other.ts"] }] }),
      "utf8",
    );
    const fallbackResolved = resolveAutostartLaunchSpecFromSettings({
      ...fallbackSpec,
      extensionPath: localFiles.extensionPath,
      daemonEntry: localFiles.daemonEntry,
    });
    assert.equal(fallbackResolved.source, "fallback");
    assert.equal(fallbackResolved.spec.daemonEntry, localFiles.daemonEntry);

    const missingFallbackSpec: GatewayDaemonLaunchSpec = {
      ...fallbackSpec,
      extensionPath: join(agentDirectory, "deleted", "extensions", "wechat-session-hub.ts"),
      daemonEntry: join(agentDirectory, "deleted", "extensions", "daemon-entry.mjs"),
    };
    const defaultNpmResolved = resolveAutostartLaunchSpecFromSettings(missingFallbackSpec);
    assert.equal(defaultNpmResolved.source, "default_npm");
    assert.equal(defaultNpmResolved.spec.daemonEntry, npmFiles.daemonEntry);
  } finally {
    await rm(agentDirectory, { recursive: true, force: true });
  }
});

test("gateway-autostart-bootstrap.mjs 无需重写即可随 settings.json 切换本地版与 npm 版并记录日志", async () => {
  const agentDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-bootstrap-e2e-"));
  const managerDirectory = join(agentDirectory, "wechat-session-manager");
  await mkdir(managerDirectory, { recursive: true });

  const localPackageRoot = join(agentDirectory, "local-repo");
  const npmPackageRoot = join(agentDirectory, "npm", "node_modules", "pi-wechat-session-hub");

  try {
    const localFiles = await createMockHubPackage(localPackageRoot, { resultMarker: "local" });
    const npmFiles = await createMockHubPackage(npmPackageRoot, { resultMarker: "npm" });

    const spec: GatewayDaemonLaunchSpec = {
      managerDirectory,
      extensionPath: localFiles.extensionPath,
      daemonEntry: localFiles.daemonEntry,
      piInvocation: { command: process.execPath, args: ["cli.js"] },
    };
    const manager = new WindowsLogonAutoStartManager(spec, {
      platform: "win32",
      execute: async () => ({ code: 0, stdout: "ok", stderr: "" }),
    });
    await manager.enable();
    const bootstrapPath = join(managerDirectory, "gateway-autostart-bootstrap.mjs");

    await writeFile(
      join(agentDirectory, "settings.json"),
      JSON.stringify({ packages: [{ source: localPackageRoot, extensions: ["+extensions\\wechat-session-hub.ts"] }] }),
      "utf8",
    );
    const localResultFile = join(agentDirectory, "result-local.json");
    const firstRun = await runNodeScript(bootstrapPath, {
      ...process.env,
      PI_WECHAT_TEST_RESULT_FILE: localResultFile,
    });
    assert.equal(firstRun.code, 0);
    const localResult = await waitForResultJson(localResultFile);
    assert.equal(localResult.marker, "local");
    assert.ok(!localResult.execArgv.includes("--experimental-transform-types"));
    const decodedLocalSpec = decodeGatewayDaemonLaunchSpec(localResult.payload);
    assert.equal(decodedLocalSpec.daemonEntry, localFiles.daemonEntry);
    assert.equal(decodedLocalSpec.extensionPath, localFiles.extensionPath);

    await writeFile(
      join(agentDirectory, "settings.json"),
      JSON.stringify({ packages: ["npm:pi-wechat-session-hub"] }),
      "utf8",
    );
    const npmResultFile = join(agentDirectory, "result-npm.json");
    const secondRun = await runNodeScript(bootstrapPath, {
      ...process.env,
      PI_WECHAT_TEST_RESULT_FILE: npmResultFile,
    });
    assert.equal(secondRun.code, 0);
    const npmResult = await waitForResultJson(npmResultFile);
    assert.equal(npmResult.marker, "npm");
    assert.ok(!npmResult.execArgv.includes("--experimental-transform-types"));
    const decodedNpmSpec = decodeGatewayDaemonLaunchSpec(npmResult.payload);
    assert.equal(decodedNpmSpec.daemonEntry, npmFiles.daemonEntry);
    assert.equal(decodedNpmSpec.extensionPath, npmFiles.extensionPath);

    await rm(localPackageRoot, { recursive: true, force: true });
    await rm(npmPackageRoot, { recursive: true, force: true });
    const thirdRun = await runNodeScript(bootstrapPath, process.env);
    assert.equal(thirdRun.code, 1);
    const logContent = await readFile(join(managerDirectory, "gateway-autostart.log"), "utf8");
    assert.match(logContent, /未找到可用的 daemon 入口/);
  } finally {
    await rm(agentDirectory, { recursive: true, force: true });
  }
});

test("syncLauncherIfEnabled 自动平滑升级旧版脚本且幂等无多余写盘", async () => {
  const agentDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-sync-"));
  const managerDirectory = join(agentDirectory, "wechat-session-manager");
  await mkdir(managerDirectory, { recursive: true });
  const localPackageRoot = join(agentDirectory, "local-repo");
  const files = await createMockHubPackage(localPackageRoot);

  const spec: GatewayDaemonLaunchSpec = {
    managerDirectory,
    extensionPath: files.extensionPath,
    daemonEntry: files.daemonEntry,
    piInvocation: { command: process.execPath, args: ["cli.js"] },
  };
  let registryEnabled = true;
  const regCalls: string[][] = [];
  const manager = new WindowsLogonAutoStartManager(spec, {
    platform: "win32",
    execute: async (_executable, args) => {
      regCalls.push(args);
      return { code: registryEnabled ? 0 : 1, stdout: "", stderr: "" };
    },
  });

  try {
    const launcherPath = join(managerDirectory, "gateway-autostart-launcher.ps1");
    const bootstrapPath = join(managerDirectory, "gateway-autostart-bootstrap.mjs");
    const legacyPath = join(managerDirectory, "gateway-autostart-launcher.mjs");
    await writeFile(launcherPath, "# old static launcher", "utf8");
    await writeFile(legacyPath, "// old legacy", "utf8");

    const updated = await manager.syncLauncherIfEnabled();
    assert.equal(updated, true);
    assert.ok(regCalls.every((args) => args[0] === "QUERY"));
    assert.match(await readFile(launcherPath, "utf8"), /gateway-autostart-bootstrap\.mjs/);
    assert.equal(existsSync(bootstrapPath), true);
    assert.equal(existsSync(legacyPath), false);

    const secondSync = await manager.syncLauncherIfEnabled();
    assert.equal(secondSync, false);

    registryEnabled = false;
    await rm(launcherPath, { force: true });
    const disabledSync = await manager.syncLauncherIfEnabled();
    assert.equal(disabledSync, false);
    assert.equal(existsSync(launcherPath), false);

    const linuxManager = new WindowsLogonAutoStartManager(spec, { platform: "linux" });
    assert.equal(await linuxManager.syncLauncherIfEnabled(), false);
  } finally {
    await rm(agentDirectory, { recursive: true, force: true });
  }
});
