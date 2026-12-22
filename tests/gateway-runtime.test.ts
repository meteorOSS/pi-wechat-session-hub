import { createCipheriv, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ConfigurationStore } from "../src/config/store.ts";
import { GatewayRuntime, GatewayRuntimeError } from "../src/gateway/gateway-runtime.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { UiWorkerExtensionBridge } from "../src/gateway/ui-worker-extension-bridge.ts";
import { createStableNamedPipe, readUiWorkerLaunchRecord } from "../src/gateway/ui-worker-ipc.ts";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import { ManagerRegistry } from "../src/registry/manager-registry.ts";
import type { SessionIndexRecord, WorkerInstanceRecord } from "../src/registry/types.ts";
import { ProjectService } from "../src/projects/project-service.ts";
import type { PiCliInvocation } from "../src/runtime/pi-cli.ts";
import { TEST_PNG } from "./fixtures/test-png.ts";

const AUTHORIZED_USER_ID = "wx-runtime-test-user";

interface RuntimeFixture {
  root: string;
  managerDirectory: string;
  configStore: ConfigurationStore;
  projectService: ProjectService;
}

/**
 * 创建带有 fake iLink credentials 的隔离 Gateway runtime 测试目录。
 *
 * @returns 目录、配置存储和项目服务。
 */
async function createRuntimeFixture(): Promise<RuntimeFixture> {
  const root = await mkdtemp(join(tmpdir(), "pi-wechat-runtime-"));
  const agentDirectory = join(root, "pi-agent");
  const managerDirectory = join(agentDirectory, "wechat-session-manager");
  await mkdir(managerDirectory, { recursive: true, mode: 0o700 });
  const configStore = new ConfigurationStore(join(agentDirectory, "wechat-session-manager.json"));
  const projectRoot = join(root, "projects");
  const projectPath = join(projectRoot, "demo");
  await mkdir(projectPath, { recursive: true });
  await configStore.update((config) => ({
    ...config,
    allowedProjectRoots: [projectRoot],
    projects: {
      ...config.projects,
      demo: { displayName: "测试项目", path: projectPath },
    },
    defaultProject: "demo",
    wechat: {
      ...config.wechat,
      authorizedUserId: AUTHORIZED_USER_ID,
    },
  }));
  await writeFile(
    join(managerDirectory, "credentials.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      authorizedUserId: AUTHORIZED_USER_ID,
      token: "fake-runtime-token",
      baseUrl: "https://ilinkai.weixin.qq.com",
    })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return {
    root,
    managerDirectory,
    configStore,
    projectService: new ProjectService(configStore),
  };
}

function createFakeUiBridge(
  launch: Awaited<ReturnType<typeof readUiWorkerLaunchRecord>>,
  projectService: ProjectService,
): { bridge: UiWorkerExtensionBridge; pi: ExtensionAPI; context: ExtensionContext } {
  const state = {
    sessionId: launch.sessionId ?? "fake-runtime-ui-session",
    sessionFile: launch.sessionFile ?? join(launch.projectPath, "fake-runtime-ui-session.jsonl"),
    cwd: launch.projectPath,
    name: launch.sessionName,
    idle: true,
  };
  let bridge: UiWorkerExtensionBridge;
  const pi = {
    setSessionName: (name: string) => {
      state.name = name;
    },
    sendUserMessage: (content: string) => {
      setImmediate(() => {
        state.idle = false;
        bridge.onAgentStart();
        bridge.onMessageEnd({ message: { role: "user", content: [{ type: "text", text: content }] } });
        bridge.onMessageEnd({ message: { role: "assistant", content: [{ type: "text", text: `UI reply: ${content}` }] } });
        state.idle = true;
        bridge.onAgentSettled();
      });
    },
  } as unknown as ExtensionAPI;
  const context = {
    mode: "tui",
    cwd: state.cwd,
    sessionManager: {
      getSessionId: () => state.sessionId,
      getSessionFile: () => state.sessionFile,
      getCwd: () => state.cwd,
      getSessionName: () => state.name,
    },
    isIdle: () => state.idle,
    abort: () => {
      state.idle = true;
      bridge.onAgentSettled();
    },
    shutdown: () => {
      void bridge.onSessionShutdown({ reason: "quit" });
    },
  } as unknown as ExtensionContext;
  bridge = new UiWorkerExtensionBridge(launch, projectService);
  return { bridge, pi, context };
}

function runtimeOptions(
  fixture: RuntimeFixture,
  fetcher: typeof fetch,
  invocation: PiCliInvocation = { command: process.execPath, args: [] },
  extra: Partial<Pick<
    Parameters<typeof GatewayRuntime.start>[0],
    "uiWorkerLauncher" | "uiWorkerCapability" | "uiIpcEndpoint" | "uiPlatform" | "lease"
  >> = {},
) {
  return {
    dataDirectory: fixture.managerDirectory,
    configStore: fixture.configStore,
    projectService: fixture.projectService,
    invocation,
    fetcher,
    credentialStoreOptions: {
      platform: "win32" as NodeJS.Platform,
      verifyWindowsAcl: async () => undefined,
    },
    ...extra,
  };
}

test("Gateway runtime 启停 poller, 持久化状态并释放 lease", async () => {
  const fixture = await createRuntimeFixture();
  let notifyPollStarted!: () => void;
  const pollStarted = new Promise<void>((resolveStarted) => {
    notifyPollStarted = resolveStarted;
  });
  const fetcher: typeof fetch = async (_input, init) => {
    notifyPollStarted();
    const signal = init?.signal as AbortSignal;
    return new Promise<Response>((_resolveResponse, rejectResponse) => {
      const rejectOnAbort = (): void => rejectResponse(new DOMException("已取消", "AbortError"));
      if (signal.aborted) {
        rejectOnAbort();
        return;
      }
      signal.addEventListener("abort", rejectOnAbort, { once: true });
    });
  };

  try {
    const runtime = await GatewayRuntime.start(runtimeOptions(fixture, fetcher));
    await pollStarted;
    assert.equal(runtime.status, "online");
    await runtime.stop();
    assert.equal(runtime.status, "stopped");
    await assert.rejects(readFile(join(fixture.managerDirectory, "manager.lock")), { code: "ENOENT" });
    await assert.rejects(readFile(join(fixture.managerDirectory, "gateway.json")), { code: "ENOENT" });

    const restartedRuntime = await GatewayRuntime.start(runtimeOptions(fixture, fetcher));
    assert.equal(restartedRuntime.status, "online");
    await restartedRuntime.stop();
    assert.equal(restartedRuntime.status, "stopped");
    await assert.rejects(readFile(join(fixture.managerDirectory, "manager.lock")), { code: "ENOENT" });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Gateway runtime 可使用 daemon 预先取得的 lease", async () => {
  const fixture = await createRuntimeFixture();
  const lease = await GatewayLease.acquire(fixture.managerDirectory);
  let notifyPollStarted!: () => void;
  const pollStarted = new Promise<void>((resolveStarted) => {
    notifyPollStarted = resolveStarted;
  });
  const fetcher: typeof fetch = async (_input, init) => {
    notifyPollStarted();
    const signal = init?.signal as AbortSignal;
    return new Promise<Response>((_resolveResponse, rejectResponse) => {
      const rejectOnAbort = (): void => rejectResponse(new DOMException("已取消", "AbortError"));
      if (signal.aborted) {
        rejectOnAbort();
        return;
      }
      signal.addEventListener("abort", rejectOnAbort, { once: true });
    });
  };
  let runtime: GatewayRuntime | undefined;
  try {
    runtime = await GatewayRuntime.start(runtimeOptions(fixture, fetcher, undefined, { lease }));
    await pollStarted;
    assert.equal(runtime.status, "online");
    await runtime.stop();
    await assert.rejects(readFile(join(fixture.managerDirectory, "manager.lock")), { code: "ENOENT" });
  } finally {
    await runtime?.stop().catch(() => undefined);
    await lease.release().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Gateway runtime 恢复已保存 route 到同一 Pi session 并更新 owner generation", async () => {
  const fixture = await createRuntimeFixture();
  const sessionDirectory = join(fixture.root, "sessions");
  const sessionFile = join(sessionDirectory, "saved-session.jsonl");
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(sessionFile, `${JSON.stringify({ id: "saved-runtime-session", name: "恢复测试" })}\n`, "utf8");
  const lease = await GatewayLease.acquire(fixture.managerDirectory);
  const registry = new ManagerRegistry(fixture.managerDirectory, lease);
  const now = new Date().toISOString();
  await registry.upsertSession({
    sessionId: "saved-runtime-session",
    sessionFile,
    cwd: join(fixture.root, "projects", "demo"),
    projectAlias: "demo",
    name: "恢复测试",
    mode: "background",
    state: "saved",
    lastActivityAt: now,
  });
  await registry.setRoute("wx-saved-route", {
    sessionId: "saved-runtime-session",
    workerInstanceId: "previous-instance",
    generation: 4,
    updatedAt: now,
  });
  await lease.release();

  const fakeCli = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi-session-manager.mjs");
  let notifyPollStarted!: () => void;
  const pollStarted = new Promise<void>((resolveStarted) => {
    notifyPollStarted = resolveStarted;
  });
  const fetcher: typeof fetch = async (_input, init) => {
    notifyPollStarted();
    const signal = init?.signal as AbortSignal;
    return new Promise<Response>((_resolveResponse, rejectResponse) => {
      const rejectOnAbort = (): void => rejectResponse(new DOMException("已取消", "AbortError"));
      if (signal.aborted) {
        rejectOnAbort();
        return;
      }
      signal.addEventListener("abort", rejectOnAbort, { once: true });
    });
  };
  let runtime: GatewayRuntime | undefined;

  try {
    runtime = await GatewayRuntime.start(runtimeOptions(fixture, fetcher, {
      command: process.execPath,
      args: [fakeCli],
    }));
    await pollStarted;
    const recovered = await registry.readSnapshot();
    const owner = Object.values(recovered.instances).find((instance) =>
      instance.sessionId === "saved-runtime-session",
    );
    assert.ok(owner);
    assert.equal(recovered.sessions["saved-runtime-session"].state, "active");
    assert.equal(recovered.routes["wx-saved-route"].workerInstanceId, owner.instanceId);
    assert.equal(recovered.routes["wx-saved-route"].generation, 5);

    await runtime.stop();
    const stopped = await registry.readSnapshot();
    assert.equal(stopped.instances[owner.instanceId], undefined);
    assert.equal(stopped.sessions["saved-runtime-session"].state, "saved");
  } finally {
    await runtime?.stop().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Gateway runtime 将已保存 UI route 恢复为后台, 不自动打开 Windows Terminal tab", { timeout: 15000 }, async () => {
  const fixture = await createRuntimeFixture();
  const fakeCli = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi-session-manager.mjs");
  const sessionId = "saved-ui-runtime-session";
  const sessionDirectory = join(fixture.root, "ui-sessions");
  const sessionFile = join(sessionDirectory, `${sessionId}.jsonl`);
  const projectPath = join(fixture.root, "projects", "demo");
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(sessionFile, `${JSON.stringify({ id: sessionId, name: "已保存 UI" })}\n`, "utf8");
  const priorLease = await GatewayLease.acquire(fixture.managerDirectory);
  const registry = new ManagerRegistry(fixture.managerDirectory, priorLease);
  const now = new Date().toISOString();
  await registry.upsertSession({
    sessionId,
    sessionFile,
    cwd: projectPath,
    projectAlias: "demo",
    name: "已保存 UI",
    mode: "ui",
    state: "saved",
    lastActivityAt: now,
  });
  await registry.setRoute(AUTHORIZED_USER_ID, {
    sessionId,
    workerInstanceId: "previous-ui-owner",
    generation: 7,
    updatedAt: now,
  });
  await priorLease.release();

  const uiEndpoint = createStableNamedPipe(fixture.managerDirectory);
  let resolvePollStarted!: () => void;
  const pollStarted = new Promise<void>((resolveStarted) => {
    resolvePollStarted = resolveStarted;
  });
  const sentUiMessages: Array<{
    context_token: string;
    to_user_id: string;
    item_list: Array<{ text_item: { text: string } }>;
  }> = [];
  let resolveUiReply!: () => void;
  const uiReplySent = new Promise<void>((resolveSent) => {
    resolveUiReply = resolveSent;
  });
  let updateBatchReturned = false;
  const typingStatuses: number[] = [];
  let resolveTypingCancelled!: () => void;
  const typingCancelled = new Promise<void>((resolveCancelled) => {
    resolveTypingCancelled = resolveCancelled;
  });
  const fetcher: typeof fetch = async (input, init) => {
    const requestUrl = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (requestUrl.endsWith("/getconfig")) {
      return new Response(JSON.stringify({ ret: 0, typing_ticket: "fake-typing-ticket" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (requestUrl.endsWith("/sendtyping")) {
      const status = body.status;
      if (status === 1 || status === 2) {
        typingStatuses.push(status);
      }
      if (status === 2) {
        resolveTypingCancelled();
      }
      return new Response(JSON.stringify({ ret: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (requestUrl.endsWith("/sendmessage")) {
      const message = (body as {
        msg: {
          context_token: string;
          to_user_id: string;
          item_list: Array<{ text_item: { text: string } }>;
        };
      }).msg;
      sentUiMessages.push(message);
      resolveUiReply();
      return new Response(JSON.stringify({ ret: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    resolvePollStarted();
    if (!updateBatchReturned && body.get_updates_buf === "") {
      updateBatchReturned = true;
      return new Response(JSON.stringify({
        ret: 0,
        get_updates_buf: "ui-runtime-cursor",
        msgs: [{
          message_id: 501,
          from_user_id: AUTHORIZED_USER_ID,
          context_token: "ui-runtime-reply-context",
          message_type: 1,
          item_list: [{ type: 1, text_item: { text: "从微信发到可见 Pi TUI" } }],
        }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const signal = init?.signal as AbortSignal;
    return new Promise<Response>((_resolveResponse, rejectResponse) => {
      const rejectOnAbort = (): void => rejectResponse(new DOMException("已取消", "AbortError"));
      if (signal.aborted) {
        rejectOnAbort();
        return;
      }
      signal.addEventListener("abort", rejectOnAbort, { once: true });
    });
  };
  const bridges: UiWorkerExtensionBridge[] = [];
  let uiLaunches = 0;
  const uiWorkerLauncher = {
    launch: async (managerDirectory: string, _cwd: string, launchId: string): Promise<void> => {
      uiLaunches += 1;
      const launch = await readUiWorkerLaunchRecord(managerDirectory, launchId);
      const bridge = createFakeUiBridge(launch, fixture.projectService);
      bridges.push(bridge.bridge);
      await bridge.bridge.attach(bridge.pi, bridge.context);
    },
  };
  let runtime: GatewayRuntime | undefined;

  try {
    runtime = await GatewayRuntime.start(runtimeOptions(
      fixture,
      fetcher,
      { command: process.execPath, args: [fakeCli] },
      {
        uiPlatform: "win32",
        uiIpcEndpoint: uiEndpoint,
        uiWorkerLauncher,
      },
    ));
    await pollStarted;
    await uiReplySent;
    await typingCancelled;
    assert.deepEqual(typingStatuses, [1, 2]);
    assert.equal(sentUiMessages.length, 1);
    assert.equal(sentUiMessages[0].context_token, "ui-runtime-reply-context");
    assert.equal(sentUiMessages[0].to_user_id, AUTHORIZED_USER_ID);
    assert.match(sentUiMessages[0].item_list[0].text_item.text, /测试回复: 从微信发到可见 Pi TUI/);
    const recovered = await registry.readSnapshot();
    const route = recovered.routes[AUTHORIZED_USER_ID];
    const owner = route ? recovered.instances[route.workerInstanceId] : undefined;
    assert.ok(owner);
    assert.equal(owner.mode, "background");
    assert.equal(route.sessionId, sessionId);
    assert.equal(route.generation, 8);
    assert.equal(recovered.sessions[sessionId].mode, "background");
    assert.equal(recovered.sessions[sessionId].state, "active");
    assert.equal(uiLaunches, 0);

    await runtime.stop();
    runtime = undefined;
    const detached = await registry.readSnapshot();
    assert.equal(detached.instances[owner.instanceId], undefined);
    assert.equal(detached.sessions[sessionId].state, "saved");
    assert.equal(detached.routes[AUTHORIZED_USER_ID].sessionId, sessionId);

    runtime = await GatewayRuntime.start(runtimeOptions(
      fixture,
      fetcher,
      { command: process.execPath, args: [fakeCli] },
      {
        uiPlatform: "win32",
        uiIpcEndpoint: uiEndpoint,
        uiWorkerLauncher,
      },
    ));
    await pollStarted;
    const reattached = await registry.readSnapshot();
    const recoveredOwner = reattached.instances[reattached.routes[AUTHORIZED_USER_ID].workerInstanceId];
    assert.ok(recoveredOwner);
    assert.notEqual(recoveredOwner.pid, owner.pid);
    assert.equal(recoveredOwner.mode, "background");
    assert.equal(reattached.routes[AUTHORIZED_USER_ID].generation, 9);
    await runtime.stop();
    runtime = undefined;
  } finally {
    await runtime?.stop().catch(() => undefined);
    for (const bridge of bridges) {
      await bridge.onSessionShutdown({ reason: "quit" }).catch(() => undefined);
    }
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Gateway runtime 端到端接收四类附件，保留语音转写并清理临时文件", { timeout: 15000 }, async () => {
  const fixture = await createRuntimeFixture();
  const fakeCli = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi-session-manager.mjs");
  const sentMessages: Array<{
    context_token: string;
    to_user_id: string;
    item_list: Array<{ text_item: { text: string } }>;
  }> = [];
  let resolveReplies!: () => void;
  const repliesSent = new Promise<void>((resolveSent) => {
    resolveReplies = resolveSent;
  });
  const cdnRequests: string[] = [];
  const cdnKey = Buffer.alloc(16, 31);
  const cdnMedia = (id: string) => ({ encrypt_query_param: id, aes_key: cdnKey.toString("base64") });
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://novac2c.cdn.weixin.qq.com/")) {
      const parameter = new URL(url).searchParams.get("encrypted_query_param")!;
      cdnRequests.push(parameter);
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      if (parameter.startsWith("fake-expired-")) return new Response(null, { status: 404 });
      if (["test-file", "test-audio", "test-video"].includes(parameter)) {
        const cipher = createCipheriv("aes-128-ecb", cdnKey, null);
        return new Response(Uint8Array.from(Buffer.concat([cipher.update(parameter), cipher.final()])));
      }
      return new Response(Uint8Array.from(TEST_PNG));
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (url.endsWith("/getconfig")) {
      return new Response(JSON.stringify({ ret: 0, typing_ticket: "fake-background-typing-ticket" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/sendtyping")) {
      return new Response(JSON.stringify({ ret: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/sendmessage")) {
      const message = (body as {
        msg: {
          context_token: string;
          to_user_id: string;
          item_list: Array<{ text_item: { text: string } }>;
        };
      }).msg;
      sentMessages.push(message);
      if (sentMessages.length === 6) {
        resolveReplies();
      }
      return new Response(JSON.stringify({ ret: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (body.get_updates_buf === "") {
      return new Response(JSON.stringify({
        ret: 0,
        get_updates_buf: "runtime-e2e-cursor",
        msgs: [
          {
            message_id: 100,
            from_user_id: AUTHORIZED_USER_ID,
            context_token: "runtime-context-new",
            message_type: 1,
            item_list: [{ type: 1, text_item: { text: "/new --project demo --name E2E" } }],
          },
          {
            message_id: 101,
            from_user_id: AUTHORIZED_USER_ID,
            context_token: "runtime-context-prompt",
            message_type: 1,
            item_list: [{ type: 1, text_item: { text: "请检查 E2E 路由" } }],
          },
          ...[
            { id: 102, query: "fake-pure-image", text: undefined },
            { id: 103, query: "fake-expired-image", text: undefined },
            { id: 104, query: "fake-image-caption", text: "请看这个截图" },
            { id: 105, query: "must-not-download", text: undefined },
          ].map(({ id, query, text }) => ({
            message_id: id,
            from_user_id: id === 105 ? "unauthorized-user" : AUTHORIZED_USER_ID,
            context_token: `runtime-context-${id}`,
            message_type: 1,
            item_list: [
              { type: 2, image_item: { media: { encrypt_query_param: query } } },
              ...(text ? [{ type: 1, text_item: { text } }] : []),
              ...(id === 104 ? [{ type: 4, file_item: { file_name: "mixed.log", media: cdnMedia("test-file") } }] : []),
            ],
          })),
          {
            message_id: 106,
            from_user_id: AUTHORIZED_USER_ID,
            context_token: "runtime-context-106",
            message_type: 1,
            item_list: [
              { type: 4, file_item: { file_name: "../notes.txt", media: cdnMedia("test-file") } },
              { type: 3, voice_item: { text: "测试语音转写", encode_type: 6, media: cdnMedia("test-audio") } },
              { type: 5, video_item: { media: cdnMedia("test-video") } },
              { type: 3, voice_item: { text: "链接已过期仍可读的转写", media: cdnMedia("fake-expired-voice") } },
            ],
          },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const signal = init?.signal as AbortSignal;
    return new Promise<Response>((_resolveResponse, rejectResponse) => {
      const rejectOnAbort = (): void => rejectResponse(new DOMException("已取消", "AbortError"));
      if (signal.aborted) {
        rejectOnAbort();
        return;
      }
      signal.addEventListener("abort", rejectOnAbort, { once: true });
    });
  };
  let runtime: GatewayRuntime | undefined;

  try {
    runtime = await GatewayRuntime.start(runtimeOptions(fixture, fetcher, {
      command: process.execPath,
      args: [fakeCli],
    }));
    await repliesSent;
    assert.equal(sentMessages.length, 6);
    assert.equal(sentMessages[0].context_token, "runtime-context-new");
    assert.match(sentMessages[0].item_list[0].text_item.text, /\*\*已创建会话\*\*/);
    assert.equal(sentMessages[1].context_token, "runtime-context-prompt");
    assert.match(sentMessages[1].item_list[0].text_item.text, /测试回复: 请检查 E2E 路由/);
    assert.equal(sentMessages[2].context_token, "runtime-context-102");
    assert.match(sentMessages[2].item_list[0].text_item.text, /请查看这张图片。 \[收到 1 张 PNG\]/);
    assert.equal(sentMessages[3].context_token, "runtime-context-103");
    assert.match(sentMessages[3].item_list[0].text_item.text, /微信图片无法读取/);
    assert.equal(sentMessages[4].context_token, "runtime-context-104");
    assert.match(sentMessages[4].item_list[0].text_item.text, /请看这个截图 \[收到 1 张 PNG\].*file:mixed\.log:attachment-2\.log:test-file/);
    assert.equal(sentMessages[5].context_token, "runtime-context-106");
    const attachmentReply = sentMessages[5].item_list[0].text_item.text;
    assert.match(attachmentReply, /部分微信附件未能下载.*语音 4/);
    assert.match(attachmentReply, /file:notes\.txt:attachment-1\.txt:test-file/);
    assert.match(attachmentReply, /voice:attachment-2\.silk:test-audio:测试语音转写/);
    assert.match(attachmentReply, /video:attachment-3\.mp4:test-video/);
    assert.match(attachmentReply, /voice:链接已过期仍可读的转写/);
    assert.deepEqual(cdnRequests, ["fake-pure-image", "fake-expired-image", "fake-image-caption", "test-file",
      "test-file", "test-audio", "test-video", "fake-expired-voice"]);
    assert.ok(sentMessages.every((message) => message.to_user_id === AUTHORIZED_USER_ID));

    await runtime.stop();
    runtime = undefined;
    const routes = JSON.parse(await readFile(join(fixture.managerDirectory, "routes.json"), "utf8")) as Record<string, {
      sessionId: string;
      workerInstanceId: string;
    }>;
    const sessions = JSON.parse(await readFile(join(fixture.managerDirectory, "session-index.json"), "utf8")) as Record<string, {
      state: string;
    }>;
    assert.ok(routes[AUTHORIZED_USER_ID]);
    assert.equal(sessions[routes[AUTHORIZED_USER_ID].sessionId].state, "saved");
    const queueDirectory = join(fixture.managerDirectory, "queue");
    const queueContents = await Promise.all((await readdir(queueDirectory)).map((fileName) =>
      readFile(join(queueDirectory, fileName), "utf8"),
    ));
    assert.equal(queueContents.join("\n").includes("runtime-context-"), false);
    assert.equal(queueContents.join("\n").includes("fake-pure-image"), false);
    assert.equal(queueContents.join("\n").includes(cdnKey.toString("base64")), false);
    assert.deepEqual(await readdir(join(fixture.managerDirectory, "inbound-files")), []);
    assert.equal(queueContents.join("\n").includes(TEST_PNG.toString("base64")), false);
    assert.equal((await readFile(join(fixture.managerDirectory, "events.jsonl"), "utf8"))
      .includes("runtime-context-"), false);
  } finally {
    await runtime?.stop().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Gateway runtime 不因存活但 stale 的 UI owner 阻塞启动, 并保留 route 等待重连", { timeout: 30000 }, async () => {
  const fixture = await createRuntimeFixture();
  const lease = await GatewayLease.acquire(fixture.managerDirectory);
  const registry = new ManagerRegistry(fixture.managerDirectory, lease);
  const sessionId = "stale-ui-session";
  const sessionFile = join(fixture.root, "stale-ui-session.jsonl");
  const now = new Date().toISOString();
  await writeFile(sessionFile, `${JSON.stringify({ id: sessionId })}\n`, "utf8");
  await registry.upsertSession({
    sessionId,
    sessionFile,
    cwd: join(fixture.root, "projects", "demo"),
    projectAlias: "demo",
    mode: "ui",
    state: "saved",
    lastActivityAt: now,
  });
  await registry.upsertInstance({
    instanceId: "stale-ui-owner",
    pid: process.pid,
    processBirthId: `${process.pid}:stale-ui-owner`,
    sessionId,
    sessionFile,
    cwd: join(fixture.root, "projects", "demo"),
    projectAlias: "demo",
    mode: "ui",
    state: "stale",
    heartbeatAt: now,
  });
  await registry.setRoute("stale-ui-route", {
    sessionId,
    workerInstanceId: "stale-ui-owner",
    generation: 4,
    updatedAt: now,
  });
  await lease.release();

  let notifyPollStarted!: () => void;
  const pollStarted = new Promise<void>((resolveStarted) => {
    notifyPollStarted = resolveStarted;
  });
  const fetcher: typeof fetch = async (_input, init) => {
    notifyPollStarted();
    const signal = init?.signal as AbortSignal;
    return new Promise<Response>((_resolveResponse, rejectResponse) => {
      const rejectOnAbort = (): void => rejectResponse(new DOMException("已取消", "AbortError"));
      if (signal.aborted) {
        rejectOnAbort();
        return;
      }
      signal.addEventListener("abort", rejectOnAbort, { once: true });
    });
  };
  let runtime: GatewayRuntime | undefined;
  try {
    // 该用例验证「存活但 stale 的 UI owner 不阻塞启动」, 前提是当前部署支持 UI 模式。
    // 显式注入 win32 与能力探测, 避免在 Linux CI 上退化为 live_worker_detected 分支。
    runtime = await GatewayRuntime.start(runtimeOptions(fixture, fetcher, undefined, {
      uiPlatform: "win32",
      uiIpcEndpoint: createStableNamedPipe(fixture.managerDirectory),
      uiWorkerCapability: async () => ({ supported: true, executable: "C:/WindowsApps/wt.exe" }),
    }));
    await pollStarted;
    assert.equal(runtime.status, "online");
    const recovered = await registry.readSnapshot();
    assert.equal(recovered.sessions[sessionId].mode, "ui");
    assert.equal(recovered.instances["stale-ui-owner"].state, "stale");
    assert.equal(recovered.routes["stale-ui-route"].workerInstanceId, "stale-ui-owner");
    await runtime.stop();
  } finally {
    await runtime?.stop().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Gateway runtime 拒绝活跃旧 worker 且不清除 owner/route 记录", async () => {
  const fixture = await createRuntimeFixture();
  const lease = await GatewayLease.acquire(fixture.managerDirectory);
  const registry = new ManagerRegistry(fixture.managerDirectory, lease);
  const sessionFile = join(fixture.root, "live-session.jsonl");
  await writeFile(sessionFile, "{}\n", "utf8");
  const now = new Date().toISOString();
  const instance: WorkerInstanceRecord = {
    instanceId: "live-worker",
    pid: process.pid,
    processBirthId: `${process.pid}:still-alive`,
    sessionId: "live-session",
    sessionFile,
    cwd: fixture.root,
    projectAlias: "demo",
    mode: "background",
    state: "idle",
    heartbeatAt: now,
  };
  const session: SessionIndexRecord = {
    sessionId: instance.sessionId,
    sessionFile,
    cwd: fixture.root,
    projectAlias: "demo",
    mode: "background",
    state: "active",
    lastActivityAt: now,
  };
  await registry.upsertInstance(instance);
  await registry.upsertSession(session);
  await registry.setRoute("wechat-user-route", {
    sessionId: session.sessionId,
    workerInstanceId: instance.instanceId,
    generation: 3,
    updatedAt: now,
  });
  await lease.release();

  let networkTouched = false;
  try {
    await assert.rejects(
      GatewayRuntime.start(runtimeOptions(fixture, async () => {
        networkTouched = true;
        return new Response("{}", { status: 200 });
      })),
      (error: unknown) => error instanceof GatewayRuntimeError && error.code === "live_worker_detected",
    );
    assert.equal(networkTouched, false);

    const verifyLease = await GatewayLease.acquire(fixture.managerDirectory);
    const unchanged = await new ManagerRegistry(fixture.managerDirectory, verifyLease).readSnapshot();
    assert.equal(unchanged.instances[instance.instanceId].pid, process.pid);
    assert.equal(unchanged.routes["wechat-user-route"].generation, 3);
    await verifyLease.release();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Gateway runtime 在授权凭证不匹配时不联网并释放 lease", async () => {
  const fixture = await createRuntimeFixture();
  await writeFile(
    join(fixture.managerDirectory, "credentials.json"),
    JSON.stringify({
      schemaVersion: 1,
      authorizedUserId: "another-user",
      token: "fake-runtime-token",
      baseUrl: "https://ilinkai.weixin.qq.com",
    }),
    { encoding: "utf8", mode: 0o600 },
  );
  let networkTouched = false;

  try {
    await assert.rejects(
      GatewayRuntime.start(runtimeOptions(fixture, async () => {
        networkTouched = true;
        return new Response("{}", { status: 200 });
      })),
      (error: unknown) => error instanceof Error && error.name === "IlinkCredentialStoreError",
    );
    assert.equal(networkTouched, false);
    await assert.rejects(readFile(join(fixture.managerDirectory, "manager.lock")), { code: "ENOENT" });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
