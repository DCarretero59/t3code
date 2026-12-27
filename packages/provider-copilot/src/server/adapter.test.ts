import { CopilotClient } from "@microsoft/copilot-sdk";
import { assert, describe, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  RunAttemptId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import { ProviderContinuationRequests } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as HttpClient from "effect/http/HttpClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { CopilotDriver } from "./driver.ts";
import {
  COPILOT_TEST_LAYER,
  FakeCopilotRuntime,
  makeFakeCopilotAdapter,
  type FakeCopilotSession,
} from "./fakeCopilotSdk.ts";
import { copilotProviderModels } from "./models.ts";
import {
  CopilotSdk,
  copilotCall,
  copilotEnvironmentProvider,
  copilotInstanceEnvironment,
  isCopilotSdkError,
  type CopilotCommandResult,
  type CopilotMessageOptions,
} from "./sdk.ts";

const CWD = "/work/project";
const MODEL = { instanceId: ProviderInstanceId.make("copilot-test"), model: "auto" };

const open = (options: {
  readonly runtimeMode?: RuntimeMode;
  readonly onSend?: (session: FakeCopilotSession, message: CopilotMessageOptions) => void;
}) =>
  Effect.gen(function* () {
    const copilot = new FakeCopilotRuntime();
    if (options.onSend !== undefined) copilot.onSend = options.onSend;
    const harness = yield* AdapterHarness.open(yield* makeFakeCopilotAdapter(copilot), {
      cwd: CWD,
      model: "auto",
      ...(options.runtimeMode === undefined ? {} : { runtimeMode: options.runtimeMode }),
    });
    return { copilot, harness, thread: yield* harness.ensureThread() };
  });

const notices = (harness: AdapterHarness.AdapterHarness) =>
  harness
    .events()
    .flatMap((event) =>
      event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
        ? [event.turnItem.message]
        : [],
    );

const askToWrite = (session: FakeCopilotSession, file: string, humanOnly = false) => {
  const promptRequest = {
    kind: "write",
    toolCallId: "write-1",
    fileName: file,
    intention: "Edit a file",
    diff: "",
    canOfferSessionApproval: true,
  };
  return Promise.resolve(
    session.options.permissions?.onRequest?.(
      promptRequest as never,
      {
        sessionId: session.sessionId,
        requestId: "permission-1",
        promptRequest,
        ...(humanOnly ? { requiresHumanApproval: true } : {}),
      } as never,
    ),
  ).then((answer) => (answer?.kind === "attributed" ? answer.result : answer));
};

const launchBackgroundAgent = (session: FakeCopilotSession, message: CopilotMessageOptions) => {
  session.readPrompt(message);
  session.emit("tool.execution_start", {
    toolCallId: "task-1",
    toolName: "task",
    arguments: { name: "lister", prompt: "List the files", mode: "background" },
  });
  session.emit(
    "subagent.started",
    { toolCallId: "task-1", agentName: "explore", agentDisplayName: "lister" },
    { agentId: "agent-1" },
  );
  session.emit("tool.execution_complete", {
    toolCallId: "task-1",
    success: true,
    result: { content: "Agent started in background" },
  });
};

const startBackgroundAgent = (session: FakeCopilotSession, message: CopilotMessageOptions) => {
  launchBackgroundAgent(session, message);
  session.say("Launched");
  session.idle();
};

const finishBackgroundAgent = (session: FakeCopilotSession) => {
  session.emit(
    "subagent.completed",
    { toolCallId: "task-1", agentName: "explore" },
    {
      agentId: "agent-1",
    },
  );
  session.emit("system.notification", { content: "done", kind: { type: "agent_idle" } });
  session.emit("assistant.turn_start", { turnId: "0" });
  session.say("The agent found two files");
  session.idle();
};

describe("copilotEnvironmentProvider", () => {
  it("takes the provider and model the CLI would, unless a providers file is named", () => {
    const environment = {
      COPILOT_PROVIDER_BASE_URL: "https://gateway.test/v1",
      COPILOT_PROVIDER_BEARER_TOKEN: "secret",
      COPILOT_PROVIDER_HEADERS: "X-Tenant: a:b\\nX-Team: c",
      COPILOT_PROVIDER_WIRE_MODEL: "deployment",
      COPILOT_MODEL: "org/large",
    };
    assert.deepEqual(copilotEnvironmentProvider(environment), {
      providers: [
        {
          provider: {
            name: "custom",
            baseUrl: "https://gateway.test/v1",
            bearerToken: "secret",
            headers: { "X-Tenant": "a:b", "X-Team": "c" },
          },
        },
      ] as never,
      models: [{ provider: "custom", id: "org/large", name: "org/large", wireModel: "deployment" }],
    });
    assert.isUndefined(
      copilotEnvironmentProvider({ ...environment, COPILOT_PROVIDERS_CONFIG: "/p.json" }),
    );
  });
});

describe("copilotProviderModels", () => {
  it("offers only visible, enabled routing choices the SDK can run", () => {
    const models = [{ id: "auto", name: "Auto", capabilities: { limits: {} } }];
    const standard = {
      id: "balanced-v2",
      displayName: "Standard",
      description: "Everyday tasks",
      type: "auto",
      fusionTier: "standard",
      status: { enabled: true },
      isDefault: true,
    };
    const hidden = { ...standard, id: "fast", status: { enabled: true, pickerVisible: false } };
    const disabled = {
      ...standard,
      id: "deep",
      type: "fusion",
      fusionTier: "max",
      status: { enabled: false },
    };
    const unsupported = { ...standard, type: "fusion", id: "unknown", fusionTier: "" };
    const [fusion] = copilotProviderModels(models, [standard, hidden, disabled, unsupported]);
    assert.equal(fusion?.slug, "auto");
    assert.equal(fusion?.name, "Copilot Fusion");
    assert.deepEqual(fusion?.capabilities?.optionDescriptors, [
      {
        id: "autoTier",
        label: "Effort Level",
        role: "reasoning",
        type: "select",
        options: [
          { id: "balanced-v2", label: "Standard", description: "Everyday tasks", isDefault: true },
        ],
      },
    ]);
    const [auto] = copilotProviderModels(models, [hidden, disabled]);
    assert.equal(auto?.name, "Auto");
    assert.deepEqual(auto?.capabilities?.optionDescriptors, []);
  });
});

describe("CopilotAdapter", () => {
  it.layer(COPILOT_TEST_LAYER)((it) => {
    it.effect(
      "an account switch or a recovered model list invalidates only that instance's GitHub processes",
      () =>
        Effect.gen(function* () {
          const copilot = new FakeCopilotRuntime();
          let failing = false;
          let onlyCustom = false;
          copilot.login = { ...copilot.login, host: "https://first.example.test" };
          const client = {
            ...copilot.client,
            models: async () => {
              if (failing) throw new Error("Unavailable");
              const id = onlyCustom ? "custom/example" : "example";
              return [{ id, name: "Example", capabilities: { limits: {} } }];
            },
          };
          const create = (id: string) =>
            CopilotDriver.create({
              instanceId: ProviderInstanceId.make(id),
              displayName: undefined,
              environment: [],
              enabled: true,
              config: { ...CopilotDriver.defaultConfig(), binaryPath: process.execPath },
            }).pipe(Effect.provideService(CopilotSdk, { open: () => Effect.succeed(client) }));
          const primary = yield* create("primary");
          const other = yield* create("other");
          const refresh = primary.snapshot.refresh.pipe(
            Effect.provideService(CopilotSdk, { open: () => Effect.succeed(client) }),
          );
          yield* refresh;
          const watch = Effect.fnUntraced(function* (instance: typeof primary) {
            const { session } = yield* AdapterHarness.open(instance.orchestrationAdapter, {
              cwd: CWD,
              model: "example",
            });
            assert.isDefined(session.idleRelease);
            return session.idleRelease.requested();
          });
          assert.equal((yield* primary.snapshot.getSnapshot).auth.email, "octocat");
          const closed = yield* Effect.scoped(watch(primary));
          const original = yield* watch(primary);
          const independent = yield* watch(other);
          const { session: custom } = yield* AdapterHarness.open(primary.orchestrationAdapter, {
            cwd: CWD,
            model: "custom/example",
          });
          assert.isDefined(custom.idleRelease);
          yield* refresh;
          assert.isFalse(yield* Deferred.isDone(original));
          copilot.login = { ...copilot.login, login: "hubot" };
          const switching = yield* Effect.forkChild(refresh);
          yield* Deferred.await(original);
          const switched = yield* watch(primary);
          yield* Fiber.join(switching);
          assert.isFalse(yield* Deferred.isDone(switched));
          copilot.login = { ...copilot.login, host: " FIRST.example.test:443/ " };
          yield* refresh;
          assert.isFalse(yield* Deferred.isDone(switched));
          copilot.login = { ...copilot.login, host: undefined };
          yield* refresh;
          assert.isFalse(yield* Deferred.isDone(switched));
          failing = true;
          copilot.login = { ...copilot.login, host: "second.example.test" };
          yield* refresh;
          assert.isTrue(yield* Deferred.isDone(switched));
          const current = yield* watch(primary);
          yield* refresh;
          assert.isFalse(yield* Deferred.isDone(current));
          failing = false;
          onlyCustom = true;
          yield* refresh;
          assert.isFalse(yield* Deferred.isDone(current));
          onlyCustom = false;
          yield* refresh;
          assert.isTrue(yield* Deferred.isDone(current));
          const recovered = yield* watch(primary);
          yield* refresh;
          assert.isFalse(yield* Deferred.isDone(recovered));
          assert.isFalse(yield* Deferred.isDone(closed));
          assert.isFalse(yield* Deferred.isDone(independent));
          assert.isFalse(yield* Deferred.isDone(custom.idleRelease.requested()));
          assert.isTrue(
            yield* Deferred.isDone(
              custom.idleRelease.requested({ instanceId: primary.instanceId, model: "auto" }),
            ),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(ProviderLatestVersions.layer),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected HTTP")),
          ),
        ),
    );

    it.effect("an MCP sign-in holds idle release without blocking a change of access mode", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const copilot = new FakeCopilotRuntime();
          const create = copilot.client.createSession;
          vi.spyOn(copilot.client, "createSession").mockImplementation(async (options) => ({
            ...(await create(options)),
            signInToMcp: async () => "https://example.invalid/authorize",
          }));
          const { session, ensureThread } = yield* AdapterHarness.open(
            yield* makeFakeCopilotAdapter(copilot),
            {
              cwd: CWD,
              model: "auto",
              runtimeMode: "full-access",
            },
          );
          const thread = yield* ensureThread();
          assert.isDefined(session.mcpSignIn);
          assert.isDefined(session.idleRelease);
          yield* session.mcpSignIn.start({
            providerThread: thread.currentProviderThread(),
            server: "example",
          });
          const original = copilot.session;
          assert.isTrue(yield* session.idleRelease.pinned);
          assert.isFalse(yield* session.hasPendingBackgroundWork ?? Effect.succeed(true));
          yield* thread.turn("Continue", { runtimePolicy: { runtimeMode: "approval-required" } });
          assert.isTrue(original.disconnected);
          assert.isFalse(yield* session.idleRelease.pinned);
        }),
      ),
    );

    it.effect("starts a session for a thread record that has none and keeps the record", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({});
          const record = { ...thread.currentProviderThread(), nativeThreadRef: null };
          const adopted = yield* harness.ensureThread({ existingProviderThread: record });
          const { terminal } = yield* adopted.turn("Hello");
          assert.equal(terminal.status, "completed");
          assert.equal(terminal.providerThreadId, record.id);
          assert.isNotNull(adopted.currentProviderThread().nativeThreadRef);
        }),
      ),
    );

    it.effect("attributes the committed Fusion answer separately from all billed calls", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              const draft = {
                fusionId: "f",
                pattern: "cascade",
                phaseId: "primary",
                sourceModel: "draft",
              };
              session.emit(
                "assistant.message_delta",
                { messageId: "draft", deltaContent: "Private", fusion: draft },
                { ephemeral: true },
              );
              session.emit("assistant.message", {
                messageId: "draft",
                content: "Discarded",
                fusion: draft,
              });
              session.emit("assistant.fusion_phase_completed", {
                fusionId: "f",
                phaseKind: "judge",
                status: "succeeded",
                model: "reviewer",
                content: "Private verdict",
              });
              for (const model of ["draft", "reviewer", "solver"]) {
                session.emit(
                  "assistant.usage",
                  { model, inputTokens: 10, fusion: { fusionId: "f" } },
                  { ephemeral: true },
                );
              }
              session.emit("assistant.message", {
                messageId: "answer",
                content: "Result",
                model: "hydrafusion",
                fusion: { fusionId: "f", commitId: "commit", sourceModel: "executor" },
              });
              session.emit("session.fusion_completed", {
                fusionId: "f",
                commitId: "commit",
                outcome: "completed",
                finalSourceModel: "solver",
                followUpModel: "next",
              });
              session.idle();
            },
          });
          const { turn } = yield* thread.turn("Solve");
          assert.equal(harness.assistantText(turn), "Result");
          const snapshot = yield* thread.readSnapshot();
          assert.deepEqual(
            snapshot.messages.map((message) => message.text),
            ["Solve", "Result"],
          );
          const completed = harness.providerTurns().at(-1);
          assert.equal(completed?.model, "solver");
          assert.deepEqual(completed?.turnTokenUsage?.models, ["draft", "reviewer", "solver"]);
          assert.equal(completed?.turnTokenUsage?.inputTokens, 30);
          assert.deepEqual(notices(harness), [
            "Copilot Fusion selected solver. Reviewed by reviewer.",
          ]);
        }),
      ),
    );

    it.effect("separates held, fresh and queued answers within one provider turn", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          yield* thread.turn("Start");
          copilot.session.say("Background result");
          copilot.session.emit(
            "assistant.usage",
            { model: "fallback", inputTokens: 2 },
            { ephemeral: true },
          );
          copilot.session.emit("session.fusion_completed", {
            fusionId: "s",
            pattern: "single",
            finalSourcePhaseId: null,
            outcome: "degraded",
            finalSourceModel: "fallback",
          });
          copilot.session.idle();
          copilot.session.emit("system.notification", {
            content: "done",
            kind: { type: "agent_idle" },
          });
          copilot.session.emit("assistant.message", {
            messageId: "held",
            content: "Second background result",
            model: "background",
          });
          copilot.session.idle();
          yield* (yield* ProviderContinuationRequests).take;
          copilot.onSend = (session, message) => {
            session.emit("user.message", {
              content: message.prompt,
              clientTurnId: message.clientTurnId,
              delivery: "idle",
            });
            session.emit("assistant.message", {
              messageId: "own",
              content: "Answer",
              model: "own",
            });
            session.emit("user.message", { content: "Follow up", delivery: "queued" });
            session.emit("assistant.message", {
              messageId: "later",
              content: "Queued",
              model: "later",
            });
            session.emit(
              "assistant.usage",
              { model: "later", inputTokens: 3 },
              { ephemeral: true },
            );
            session.idle();
          };
          yield* thread.turn("Ask");
          assert.deepEqual(notices(harness), [
            "Copilot Fusion selected fallback.",
            "Copilot selected background.",
            "Copilot selected own.",
            "Copilot selected later.",
          ]);
          const completed = harness.providerTurns().at(-1);
          assert.equal(completed?.model, "later");
          assert.equal(completed?.turnTokenUsage?.inputTokens, 5);
        }),
      ),
    );

    it.effect(
      "identifies Auto answers by message or matching call without changing the selection",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, harness, thread } = yield* open({});
            vi.spyOn(copilot.client, "models").mockResolvedValue([
              { id: "second", name: "Second Model", capabilities: { limits: {} } },
            ]);
            copilot.onSend = (session, message) => {
              session.readPrompt(message);
              session.emit("session.auto_mode_resolved", {
                chosenModel: "first",
                candidateModels: ["other"],
              });
              session.emit("assistant.message", {
                messageId: "next",
                content: "Another",
                model: "second",
              });
              session.emit(
                "assistant.usage",
                { model: "background" },
                { agentId: "child", ephemeral: true },
              );
              session.idle();
            };
            yield* thread.turn("Again");
            assert.equal(harness.providerTurns().at(-1)?.model, "second");
            assert.equal(notices(harness).at(-1), "Copilot selected Second Model.");
            copilot.onSend = (session, message) => {
              session.readPrompt(message);
              session.emit(
                "assistant.usage",
                { apiCallId: "a", model: "writer" },
                { ephemeral: true },
              );
              session.emit("assistant.message", {
                messageId: "reply",
                content: "Ready",
                apiCallId: "a",
              });
              session.emit(
                "assistant.usage",
                { apiCallId: "b", model: "unrelated" },
                { ephemeral: true },
              );
              session.idle();
            };
            yield* thread.turn("Same route");
            assert.equal(notices(harness).at(-1), "Copilot selected writer.");
            copilot.onSend = (session, message) => session.reply(message, "No attribution");
            yield* thread.turn("Last");
            assert.isUndefined(harness.providerTurns().at(-1)?.model);
            assert.lengthOf(notices(harness), 2);
            assert.isFalse(
              harness.events().some((event) => event.type === "thread_model_selection.updated"),
            );
          }),
        ),
    );

    it.effect.each(["tagged", "single", "matching call"] as const)(
      "excludes synthetic routing IDs from the answer model (%s)",
      (scenario) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { harness, thread } = yield* open({
              onSend: (session, message) => {
                session.readPrompt(message);
                const route = { fusionId: "f", syntheticModel: "router-v2" };
                session.emit("assistant.message", {
                  messageId: "answer",
                  content: "Ready",
                  model: route.syntheticModel,
                  apiCallId: "call",
                  ...(scenario === "tagged"
                    ? { fusion: { ...route, pattern: "cascade", commitId: "c" } }
                    : {}),
                });
                if (scenario === "matching call") {
                  session.emit(
                    "assistant.usage",
                    { apiCallId: "call", model: "writer" },
                    { ephemeral: true },
                  );
                }
                if (scenario !== "tagged") {
                  session.emit("session.fusion_completed", {
                    ...route,
                    pattern: "single",
                    finalSourcePhaseId: null,
                    outcome: "degraded",
                    finalSourceModel: null,
                  });
                }
                session.idle();
              },
            });
            const { turn } = yield* thread.turn("Check");
            assert.equal(harness.assistantText(turn), "Ready");
            const known = scenario === "matching call";
            assert.equal(harness.providerTurns().at(-1)?.model, known ? "writer" : undefined);
            assert.deepEqual(notices(harness), known ? ["Copilot Fusion selected writer."] : []);
          }),
        ),
    );

    it.effect("streams a phase-free Single without waiting for a commit", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              const fusion = { fusionId: "single", pattern: "single", sourceModel: "writer" };
              session.emit(
                "assistant.message_delta",
                { messageId: "answer", deltaContent: "Ready", fusion },
                { ephemeral: true },
              );
              session.emit("assistant.message", { messageId: "answer", content: "Ready", fusion });
              session.idle();
            },
          });
          const { turn } = yield* thread.turn("Check");
          assert.equal(harness.assistantText(turn), "Ready");
          assert.equal(harness.providerTurns().at(-1)?.model, "writer");
          assert.equal((yield* thread.readSnapshot()).messages.at(-1)?.text, "Ready");
        }),
      ),
    );

    it.effect("runs a turn as the chosen agent and refuses one the project lacks", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({});
          const as = (agent: string): ModelSelection => ({
            ...MODEL,
            options: [{ id: "agent", value: agent }],
          });
          copilot.agents = ["reviewer"];
          yield* thread.turn("Review", { modelSelection: as("reviewer") });
          yield* thread.turn("Again", { modelSelection: as("reviewer") });
          yield* thread.turn("Back", { modelSelection: as("default") });
          const calls = copilot.session.calls.filter((call) => /^(selectAgent|send)/.test(call));
          assert.deepEqual(calls, [
            "selectAgent:reviewer",
            "send:immediate",
            "send:immediate",
            "selectAgent:undefined",
            "send:immediate",
          ]);

          const error = yield* Effect.flip(
            thread.turn("Design", { modelSelection: as("architect") }),
          );
          assert.include(String(Reflect.get(error, "cause")), "architect");
          assert.lengthOf(
            copilot.session.calls.filter((call) => call.startsWith("send")),
            3,
          );
        }),
      ),
    );

    it.effect("runs a finished background agent's answer as a turn of its own", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ onSend: startBackgroundAgent });
          const { terminal } = yield* thread.turn("Launch an agent");
          assert.equal(terminal.status, "completed");
          assert.equal(harness.subagents().at(-1)?.status, "running");
          assert.isTrue(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false));

          finishBackgroundAgent(copilot.session);
          const { request } = yield* (yield* ProviderContinuationRequests).take;
          assert.equal(harness.subagents().at(-1)?.status, "completed");
          assert.notInclude(harness.assistantText(), "two files");

          const wake = yield* thread.startTurn("", {
            createdBy: "agent",
            creationSource: "provider",
          });
          assert.equal((yield* wake.awaitTerminal()).status, "completed");
          assert.include(harness.assistantText(wake), "The agent found two files");
          assert.equal(request.providerThreadId, thread.currentProviderThread().id);
          assert.deepEqual(
            copilot.session.calls.filter((call) => call.startsWith("send")),
            ["send:immediate"],
          );
          yield* harness.assertCanonicalInvariants();
        }),
      ),
    );

    it.effect.each([
      { name: "Copilot's own sign-in", token: undefined, expected: undefined },
      {
        name: "an instance token",
        token: "copilot-token",
        expected: "repository-token",
      },
    ])("a repository's GitHub login never replaces $name", ({ token, expected }) =>
      Effect.gen(function* () {
        const copilot = new FakeCopilotRuntime();
        const instance = yield* copilotInstanceEnvironment(
          token === undefined
            ? []
            : [{ name: "COPILOT_GITHUB_TOKEN", value: token, sensitive: true }],
        ).pipe(
          Effect.provideService(HostProcess.Environment, {
            GH_TOKEN: "server-token",
            GITHUB_TOKEN: "server-token",
            COPILOT_GITHUB_TOKEN: "server-token",
          }),
        );
        yield* AdapterHarness.open(
          yield* makeFakeCopilotAdapter(copilot, { environment: instance }),
          {
            cwd: CWD,
            runtimePolicy: { environment: { GH_TOKEN: Redacted.make("repository-token") } },
          },
        );
        assert.strictEqual(copilot.environment.GH_TOKEN, expected);
        assert.strictEqual(copilot.environment.COPILOT_GITHUB_TOKEN, token);
        assert.isUndefined(copilot.environment.GITHUB_TOKEN);
      }),
    );

    it.effect("keeps the instance prompt and T3 tool instructions on create and resume", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const copilot = new FakeCopilotRuntime();
          const instanceId = ProviderInstanceId.make("copilot-work");
          const systemPromptOverride =
            "Check the acceptance criteria first.\nExplain the tradeoffs.";
          const adapter = yield* makeFakeCopilotAdapter(copilot, {
            instanceId,
            systemPromptOverride,
          });
          const harness = yield* AdapterHarness.open(adapter, {
            cwd: CWD,
            model: "auto",
            threadId: ThreadId.make("work-thread"),
          });
          const thread = yield* harness.ensureThread();
          yield* (yield* McpProviderSessions).set({
            environmentId: EnvironmentId.make("test"),
            threadId: thread.threadId,
            providerInstanceId: instanceId,
            providerSessionId: "work-session",
            endpoint: "http://127.0.0.1:43123/mcp",
            authorizationHeader: "Bearer fixture",
            browserToolsAvailable: false,
          });
          yield* thread.turn("Start");
          const first = copilot.session;
          const prompt = first.options.systemMessage;
          assert(prompt?.mode === "customize");
          assert.equal(prompt.sections?.tone?.action, "remove");
          const transform = prompt.sections?.last_instructions?.action;
          assert(typeof transform === "function");
          const tools = "Keep the tool guidance.";
          const closing = "Respond concisely to the user, but be thorough in your work.";
          assert.equal(transform(`${tools}\n${closing}`), `${tools}\n`);
          assert.include(prompt.content, systemPromptOverride);
          assert.include(prompt.content, "<runtime_info>");
          assert.include(prompt.content, "t3_background_wait");

          const other = yield* open({});
          yield* other.thread.turn("Start");
          const standard = other.copilot.session.options.systemMessage;
          assert.equal(standard?.mode, "append");
          assert.notInclude(standard?.content, systemPromptOverride);

          copilot.settings = { programmaticToolCalling: { value: true, default: false } };
          yield* thread.turn("Continue");
          assert.notStrictEqual(copilot.session, first);
          assert.equal(copilot.session.sessionId, first.sessionId);
          assert.deepEqual(copilot.session.options.systemMessage, prompt);
        }),
      ),
    );

    it.effect("interrupting the answer keeps its background agent and delivers the result", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ onSend: launchBackgroundAgent });
          const turn = yield* thread.startTurn("Launch and keep working");
          yield* harness.awaitEventOf(
            "subagent.updated",
            ({ subagent }) => subagent.status === "running",
          );
          yield* turn.interrupt();
          const terminal = yield* turn.awaitTerminal();
          assert.equal(terminal.status, "interrupted");
          assert.isTrue(terminal.childTurnsContinue);
          assert.isTrue(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false));
          assert.notInclude(copilot.session.calls, "cancelTask:agent-1");
          finishBackgroundAgent(copilot.session);
          yield* harness.awaitEventOf(
            "subagent.updated",
            ({ subagent }) => subagent.status === "completed",
          );
          yield* (yield* ProviderContinuationRequests).take;
          const wake = yield* thread.turn("", { createdBy: "agent", creationSource: "provider" });
          assert.include(harness.assistantText(wake.turn), "two files");
          assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));
        }),
      ),
    );

    it.effect("a failed answer keeps its background agent and delivers the result", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              launchBackgroundAgent(session, message);
              session.emit("session.error", { errorType: "query", message: "Overloaded" });
              session.idle();
            },
          });
          const { terminal } = yield* thread.turn("Launch and keep working");
          assert.equal(terminal.status, "failed");
          assert.isTrue(terminal.childTurnsContinue);
          assert.equal(harness.subagents().at(-1)?.status, "running");
          assert.notInclude(copilot.session.calls, "cancelTask:agent-1");
          finishBackgroundAgent(copilot.session);
          yield* harness.awaitEventOf(
            "subagent.updated",
            ({ subagent }) => subagent.status === "completed",
          );
          yield* (yield* ProviderContinuationRequests).take;
          const wake = yield* thread.turn("", { createdBy: "agent", creationSource: "provider" });
          assert.include(harness.assistantText(wake.turn), "two files");
        }),
      ),
    );

    it.effect("keeps a background agent's approval open after the answer ends", () =>
      Effect.scoped(
        Effect.gen(function* () {
          let answer: ReturnType<typeof askToWrite> | undefined;
          const { harness, thread } = yield* open({
            runtimeMode: "approval-required",
            onSend: (session, message) => {
              launchBackgroundAgent(session, message);
              session.emit(
                "tool.execution_start",
                { toolCallId: "write-1", toolName: "edit", arguments: { path: `${CWD}/a.ts` } },
                { agentId: "agent-1" },
              );
              answer = askToWrite(session, `${CWD}/a.ts`);
              session.say("Launched");
              session.idle();
            },
          });
          const { turn, terminal } = yield* thread.turn("Launch an agent");
          assert.equal(terminal.status, "completed");
          const pending = harness.requests().at(-1);
          assert.isDefined(pending);
          assert.equal(pending.status, "pending");
          yield* harness.assertCanonicalInvariants();
          yield* turn.respond({ requestId: pending.id, decision: "accept" });
          assert.equal((yield* Effect.promise(async () => answer))?.kind, "approve-once");
        }),
      ),
    );

    it.effect("shows a background command's output and exit code after the turn has ended", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              session.emit("tool.execution_start", {
                toolCallId: "shell-1",
                toolName: "bash",
                arguments: { command: "make test", mode: "async" },
              });
              session.tasks = [
                {
                  id: "tests",
                  type: "shell",
                  status: "running",
                  executionMode: "background",
                  command: "make test",
                  description: "Run tests",
                } as never,
              ];
              session.emit("session.background_tasks_changed");
              session.emit("tool.execution_complete", {
                toolCallId: "shell-1",
                success: true,
                result: {
                  content: "<command started in background with shellId: tests>",
                  structuredContent: { shellId: "tests" },
                },
              });
              session.say("Started");
              session.idle();
            },
          });
          const firstList = Promise.withResolvers<void>();
          const create = copilot.client.createSession;
          vi.spyOn(copilot.client, "createSession").mockImplementation(async (options) => {
            const session = await create(options);
            return {
              ...session,
              tasks: async () => {
                await firstList.promise;
                return session.tasks();
              },
            };
          });
          yield* thread.turn("Run the tests");
          yield* TestClock.adjust("1 minute");
          assert.isTrue(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false));
          firstList.resolve();
          const command = () =>
            harness
              .events()
              .flatMap((event) =>
                event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
                  ? [event.turnItem]
                  : [],
              )
              .at(-1);
          assert.equal(command()?.status, "running");
          const itemId = command()?.nativeItemRef?.nativeId;
          assert.isDefined(itemId);
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            ({ providerThread }) =>
              providerThread.pendingBackgroundTasks?.[0]?.nativeItemId === itemId,
          );

          const { session } = copilot;
          const start = harness.events().length;
          session.tasks = [];
          session.emit("session.background_tasks_changed");
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            (event) =>
              harness.events().indexOf(event) >= start &&
              !event.providerThread.pendingBackgroundTasks?.length,
          );
          assert.isDefined(harness.session.idleRelease);
          assert.isTrue(yield* harness.session.idleRelease.pinned);
          session.emit(
            "tool.shell_output",
            { toolCallId: "shell-1", text: "1 failed\n" },
            { ephemeral: true },
          );
          session.emit("system.notification", {
            content: "done",
            kind: { type: "shell_completed", shellId: "tests", exitCode: 1 },
          });
          yield* harness.awaitEventOf(
            "turn_item.updated",
            ({ turnItem }) => turnItem.type === "command_execution" && turnItem.status === "failed",
          );
          const ended = command();
          assert.isTrue(ended?.type === "command_execution");
          assert.include(ended, { output: "1 failed\n", exitCode: 1 });
          assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));
        }),
      ),
    );

    it.effect.each(["confirmed before exit", "confirmed after exit", "interrupted"] as const)(
      "settles a buffered command when Stop is %s",
      (outcome) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, harness, thread } = yield* open({});
            let listed = false;
            const started = Promise.withResolvers<void>();
            const cancelled = Promise.withResolvers<boolean>();
            const create = copilot.client.createSession;
            vi.spyOn(copilot.client, "createSession").mockImplementationOnce(async (options) => ({
              ...(await create(options)),
              tasks: async () => {
                if (!listed) throw new Error("Task list unavailable");
                return [];
              },
              cancelTask: async () => {
                started.resolve();
                return cancelled.promise;
              },
            }));
            yield* thread.turn("Hello");
            const { session } = copilot;
            const notice = session.emit("system.notification", {
              content: "Run the tests",
              kind: { type: "new_inbox_message" },
            });
            session.emit("assistant.turn_start", { turnId: "0" });
            yield* (yield* ProviderContinuationRequests).take;
            session.emit("tool.execution_start", {
              toolCallId: "shell-1",
              toolName: "bash",
              arguments: { command: "make test", mode: "async" },
            });
            session.emit("tool.execution_complete", {
              toolCallId: "shell-1",
              success: true,
              result: { content: "Started", structuredContent: { shellId: "tests" } },
            });
            yield* harness.awaitEventOf(
              "provider_thread.updated",
              ({ providerThread }) =>
                providerThread.pendingBackgroundTasks?.[0]?.command === "make test",
            );
            const stop = harness.session.stopTask;
            assert.isDefined(stop);
            session.emit(
              "tool.shell_output",
              { toolCallId: "shell-1", text: "Running tests\n" },
              { ephemeral: true },
            );
            const stopping = yield* stop({
              providerThread: thread.currentProviderThread(),
              taskId: "tests",
            }).pipe(Effect.forkScoped);
            yield* Effect.promise(() => started.promise);
            const pending = harness.events().length;
            if (outcome === "confirmed before exit") {
              cancelled.resolve(true);
              yield* Fiber.join(stopping);
            }
            if (outcome !== "interrupted") {
              session.emit("system.notification", {
                content: "done",
                kind: { type: "shell_completed", shellId: "tests", exitCode: 143 },
              });
            }
            session.say("Started");
            session.idle();
            yield* thread.turn("", { createdBy: "agent", creationSource: "provider" });
            assert.equal(harness.providerTurns().at(-1)?.nativeTurnRef?.nativeId, `wake:${notice}`);
            if (outcome === "interrupted") {
              listed = true;
              session.emit("session.background_tasks_changed");
            }
            yield* harness.awaitEventOf(
              "provider_thread.updated",
              (event) =>
                harness.events().indexOf(event) >= pending &&
                event.providerThread.pendingBackgroundTasks?.length === 0,
            );
            if (outcome !== "confirmed before exit") {
              session.emit("system.notification", {
                content: "done",
                kind: { type: "agent_idle", agentId: "finished", agentType: "explore" },
              });
              session.emit("session.title_changed", { title: "Tests" });
              session.emit(
                "tool.shell_output",
                { toolCallId: "shell-1", text: "Stopping\n" },
                { ephemeral: true },
              );
              yield* harness.awaitEventOf(
                "command_output.delta",
                ({ chunk }) => chunk === "Stopping\n",
              );
            }
            if (outcome === "confirmed after exit") {
              session.emit("assistant.turn_start", { turnId: "1" });
              yield* (yield* ProviderContinuationRequests).take;
              session.say("Stopped");
              session.idle();
              yield* thread.turn("", { createdBy: "agent", creationSource: "provider" });
              yield* thread.resume({
                runtimePolicy: { workspace: { folders: [], extraRoots: ["/extra"] } },
              });
              assert.isFalse(session.disconnected);
              cancelled.resolve(true);
              yield* Fiber.join(stopping);
            } else if (outcome === "interrupted") {
              copilot.openElsewhere = true;
              yield* thread.resume();
              copilot.openElsewhere = false;
              const refused = yield* Effect.flip(thread.startTurn("Continue"));
              assert.isTrue(
                refused._tag === "ProviderAdapterTurnStartError" && refused.refusedBeforePrompt,
              );
              assert.isFalse(session.disconnected);
              yield* TestClock.adjust("3 seconds");
              session.emit("system.notification", {
                content: "done",
                kind: { type: "shell_detached_completed", shellId: "tests" },
              });
              yield* Fiber.interrupt(stopping);
              yield* TestClock.adjust("3 seconds");
            }
            const { turnItem } = yield* harness.awaitEventOf(
              "turn_item.updated",
              ({ turnItem }) =>
                turnItem.type === "command_execution" && turnItem.status !== "running",
            );
            assert.include(turnItem, {
              status: outcome === "interrupted" ? "completed" : "interrupted",
              output:
                outcome === "confirmed before exit"
                  ? "Running tests\n"
                  : "Running tests\nStopping\n",
            });
            assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));
            if (outcome === "interrupted") {
              assert.equal((yield* thread.turn("Retry")).terminal.status, "completed");
              assert.isTrue(session.disconnected);
              assert.equal(copilot.session.sessionId, session.sessionId);
            }
          }),
        ),
    );

    it.effect("keeps track of a finished agent that is given more work", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ onSend: startBackgroundAgent });
          yield* thread.turn("Launch an agent");
          const { session } = copilot;
          const asAgent = (type: "subagent.completed" | "user.message" | "assistant.message") =>
            session.emit(
              type,
              { toolCallId: "task-1", messageId: "again", content: "More" },
              { agentId: "agent-1" },
            );
          const awaitAgent = (seen: () => boolean) =>
            harness.awaitEventOf("subagent.updated", seen);
          asAgent("subagent.completed");
          yield* awaitAgent(() => harness.subagents().at(-1)?.status === "completed");

          session.tasks = [{ id: "agent-1", type: "agent", status: "running" } as never];
          asAgent("user.message");
          yield* awaitAgent(() => harness.subagents().at(-1)?.status === "running");
          assert.isTrue(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false));

          asAgent("assistant.message");
          session.tasks = [{ id: "agent-1", type: "agent", status: "idle" } as never];
          session.emit("session.background_tasks_changed");
          yield* awaitAgent(() => harness.subagents().at(-1)?.result === "More");
          assert.equal(harness.subagents().at(-1)?.status, "completed");
          assert.isDefined(harness.session.idleRelease);
          assert.isTrue(yield* harness.session.idleRelease.pinned);
          assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));
        }),
      ),
    );

    it.effect("removes write access while an agent keeps running after a refused send", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            runtimeMode: "auto-accept-edits",
            onSend: startBackgroundAgent,
          });
          yield* thread.turn("Launch an agent");
          const first = copilot.session;
          yield* Effect.flip(
            thread.startTurn("Continue", { runtimePolicy: { runtimeMode: "approval-required" } }),
          );
          assert.deepEqual(first.permissionModes, ["manual", "manual"]);
          assert.equal(harness.subagents().at(-1)?.status, "running");
          assert.isFalse(first.disconnected);
          assert.lengthOf(
            first.calls.filter((call) => call.startsWith("send:")),
            1,
          );
        }),
      ),
    );

    it.effect("delivers a background result after the access mode changed", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            runtimeMode: "approval-required",
            onSend: startBackgroundAgent,
          });
          yield* thread.turn("Launch an agent");
          finishBackgroundAgent(copilot.session);
          yield* (yield* ProviderContinuationRequests).take;
          const changed = { runtimePolicy: { runtimeMode: "full-access" } } as const;
          const modes = [...copilot.session.permissionModes];
          yield* thread.resume(changed);
          yield* Effect.flip(thread.startTurn("Continue", changed));
          const wake = yield* thread.turn("", {
            ...changed,
            createdBy: "agent",
            creationSource: "provider",
          });
          assert.include(harness.assistantText(wake.turn), "two files");
          assert.lengthOf(copilot.sessions, 1);
          assert.deepEqual(copilot.session.permissionModes, modes);
        }),
      ),
    );

    it.effect("keeps Stop pending until Copilot actually reads a delayed prompt", () =>
      Effect.scoped(
        Effect.gen(function* () {
          let delayed: CopilotMessageOptions | undefined;
          const { copilot, thread } = yield* open({
            onSend: (_, message) => {
              delayed = message;
            },
          });
          const turn = yield* thread.startTurn("Slow start");
          const stop = yield* turn
            .interrupt({ requestRuntimeRestart: true })
            .pipe(Effect.flip, Effect.forkScoped);
          yield* TestClock.adjust("13 seconds");
          assert.equal((yield* Fiber.join(stop))._tag, "ProviderAdapterInterruptTimeoutError");
          assert.notInclude(copilot.session.calls, "abort");
          assert.isDefined(delayed);
          copilot.session.readPrompt(delayed);
          assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
          assert.include(copilot.session.calls, "abort");
        }),
      ),
    );

    it.effect("Stop ends the agents a turn left running and shows no wake for them", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ onSend: startBackgroundAgent });
          const { turn } = yield* thread.turn("Launch an agent");
          const stop = harness.session.stopSubagent;
          assert.isDefined(stop);
          copilot.session.canCancelTask = false;
          yield* Effect.flip(
            stop({
              providerThread: thread.currentProviderThread(),
              nativeTaskId: "agent-1",
            }),
          );
          assert.isTrue(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false));
          copilot.session.canCancelTask = true;
          yield* turn.interrupt({ requestRuntimeRestart: true });
          yield* harness.awaitEventOf(
            "subagent.updated",
            ({ subagent }) => subagent.status === "interrupted",
          );
          assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));

          copilot.onSend = (session, message) => session.reply(message, "Next answer");
          const next = yield* thread.turn("Carry on");
          assert.equal(next.terminal.status, "completed");
          assert.include(copilot.session.calls, "cancelTask:agent-1");
          assert.equal(harness.assistantText(next.turn), "Next answer");
        }),
      ),
    );

    it.effect.each([
      { mode: "approval-required", humanOnly: false },
      { mode: "auto-accept-edits", humanOnly: false },
      { mode: "full-access", humanOnly: true },
    ] as const)("asks when Copilot still requests approval in $mode", ({ mode, humanOnly }) =>
      Effect.scoped(
        Effect.gen(function* () {
          let result: string | undefined;
          const { thread } = yield* open({
            runtimeMode: mode,
            onSend: (session, message) => {
              session.readPrompt(message);
              void askToWrite(session, `${CWD}/a.ts`, humanOnly).then((answer) => {
                // Copilot abandons the turn after a refusal that carries no feedback.
                result = answer?.kind === "reject" && answer.feedback ? "refused" : answer?.kind;
                session.idle();
              });
            },
          });
          const turn = yield* thread.startTurn("Write it");
          const pending = yield* turn.awaitRequest();
          yield* turn.respond({ requestId: pending.id, decision: "decline" });
          yield* turn.awaitTerminal();
          assert.equal(result, "refused");
        }),
      ),
    );

    it.effect.each([
      { serverName: "t3-code", decision: "decline", expected: "reject" },
      { serverName: "records", decision: "acceptForSession", expected: "approve-once" },
    ] as const)(
      "asks once for a program's change through $serverName",
      ({ serverName, decision, expected }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { thread, copilot } = yield* open({
              runtimeMode: "auto",
              onSend: (session, message) => session.readPrompt(message),
            });
            const turn = yield* thread.startTurn("Mark the sample");
            const session = copilot.session;
            const ask = session.options.permissions?.onRequest;
            assert.isDefined(ask);
            const request = {
              kind: "mcp",
              serverName,
              toolName: "mark_sample",
              toolTitle: "Mark the sample",
              readOnly: false,
            } as const;
            const answer = Promise.resolve(
              ask(request, {
                sessionId: session.sessionId,
                promptRequest: request,
                programToolCallId: "program",
                canAcceptAssistedApproval: true,
              }),
            );
            const pending = yield* turn.awaitRequest();
            yield* turn.respond({ requestId: pending.id, decision });
            const result = yield* Effect.promise(() => answer);
            assert.equal(result.kind === "attributed" && result.result.kind, expected);
            session.idle();
            yield* turn.awaitTerminal();
          }),
        ),
    );

    it.effect("keeps direct T3 calls and nested T3 reads under the server's own checks", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({ runtimeMode: "approval-required" });
          yield* thread.turn("Hello");
          const { sessionId, options } = copilot.session;
          const ask = options.permissions?.onRequest;
          assert.isDefined(ask);
          for (const readOnly of [false, true]) {
            const request = {
              kind: "mcp",
              serverName: "t3-code",
              toolName: "sample",
              toolTitle: "Sample",
              readOnly,
            } as const;
            const result = yield* Effect.promise(async () =>
              ask(request, {
                sessionId,
                promptRequest: request,
                ...(readOnly ? { programToolCallId: "program" } : {}),
              }),
            );
            assert.deepEqual(result, { kind: "approve-once" });
          }
        }),
      ),
    );

    it.effect.each([
      { mode: "approval-required", nested: false },
      { mode: "full-access", nested: true },
    ] as const)("asks for MCP consent in $mode and passes the answer on", ({ mode, nested }) =>
      Effect.scoped(
        Effect.gen(function* () {
          let action: string | undefined;
          const { thread } = yield* open({
            runtimeMode: mode,
            onSend: (session, message) => {
              session.readPrompt(message);
              if (nested) {
                session.emit("tool.execution_start", {
                  toolCallId: "child",
                  toolName: "records-mark_sample",
                  mcpConfigServerName: "records",
                  mcpServerName: "Sample server",
                  programToolCallId: "program",
                });
              }
              const answer = session.options.interaction?.onElicitationRequest?.({
                sessionId: session.sessionId,
                requestId: "elicitation-1",
                mode: "form",
                elicitationSource: "records",
                message: "Mark the sample?",
                requestedSchema: { type: "object", properties: {} },
              } as never);
              void Promise.resolve(answer).then((result) => {
                action = result?.action;
                session.idle();
              });
            },
          });
          const turn = yield* thread.startTurn("Mark it");
          const pending = yield* turn.awaitRequest();
          yield* turn.respond({ requestId: pending.id, decision: "decline" });
          yield* turn.awaitTerminal();
          assert.equal(action, "decline");
        }),
      ),
    );

    it.effect("a stopped program does not change direct MCP consent on the next turn", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({
            runtimeMode: "full-access",
            onSend: (session, message) => {
              session.readPrompt(message);
              session.emit("tool.execution_start", {
                toolCallId: "child",
                toolName: "records-mark_sample",
                mcpServerName: "records",
                programToolCallId: "program",
              });
              session.idle(true);
            },
          });
          yield* thread.turn("Start the program");
          copilot.onSend = (session, message) => session.readPrompt(message);
          const next = yield* thread.startTurn("Call directly");
          const { options, sessionId } = copilot.session;
          const answer = yield* Effect.promise(async () =>
            options.interaction?.onElicitationRequest?.({
              sessionId,
              message: "Mark the sample?",
              mode: "form",
              elicitationSource: "records",
              requestedSchema: { type: "object", properties: {} },
            }),
          );
          assert.equal(answer?.action, "accept");
          copilot.session.idle();
          yield* next.awaitTerminal();
        }),
      ),
    );

    it.effect("shows a rate limit Copilot waits out as a retry that recovered", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              // The SDK sends this event but does not type it.
              session.emit("assistant.turn_retry" as never, { reason: "rate_limit" });
              session.say("Recovered");
              session.idle();
            },
          });
          const { terminal } = yield* thread.turn("Try");
          assert.equal(terminal.status, "completed");
          const statuses = harness
            .events()
            .flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "error"
                ? [event.turnItem.status]
                : [],
            );
          assert.deepEqual(statuses, ["running", "completed"]);
        }),
      ),
    );

    it.effect("rewinds and forks at the prompt after the turn that is kept", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          const turns = [];
          for (const text of ["one", "two", "three"]) {
            const { turn } = yield* thread.turn(text);
            const id = yield* turn.providerTurnId;
            const providerTurn = harness.providerTurns().findLast((entry) => entry.id === id);
            assert.isDefined(providerTurn);
            turns.push(providerTurn);
          }
          const [first, second] = turns;
          assert.isDefined(first);
          assert.isDefined(second);

          const missing = turns.map((turn) =>
            turn.id === second.id ? { ...turn, nativeTurnRef: null } : turn,
          );
          yield* Effect.flip(
            thread.fork({ providerTurnId: first.id, sourceProviderTurns: missing }),
          );
          assert.lengthOf(copilot.sessions, 1);

          const fork = yield* thread.fork({
            targetThreadId: ThreadId.make("thread:fork"),
            providerTurnId: second.id,
            sourceProviderTurns: turns,
          });
          const prompts = (session: FakeCopilotSession | undefined) =>
            session?.history.flatMap((event) =>
              event.type === "user.message" ? [event.data.content] : [],
            );
          assert.deepEqual(prompts(copilot.sessions.at(-1)), ["one", "two"]);

          yield* thread.rollback(
            {
              type: "provider_turn",
              checkpointId: null,
              providerTurn: first,
            } as never,
            turns,
          );
          assert.deepEqual(prompts(copilot.sessions[0]), ["one"]);

          const forked = yield* harness.ensureThread({ existingProviderThread: fork });
          yield* forked.turn("four");
          assert.deepEqual(prompts(copilot.session), ["one", "two", "four"]);
          yield* forked.rollback();
          assert.deepEqual(prompts(copilot.session), ["one", "two"]);

          // Copilot refuses this prompt before it reaches the history.
          copilot.onSend = (session) => {
            session.emit("session.error", { errorType: "query", message: "No such model" });
          };
          const refused = yield* forked.startTurn("five");
          yield* TestClock.adjust("6 seconds");
          assert.equal((yield* refused.awaitTerminal()).status, "failed");
          assert.isDefined(harness.session.idleRelease);
          assert.isTrue(yield* Deferred.isDone(harness.session.idleRelease.requested()));
          yield* forked.rollback();
          assert.deepEqual(prompts(copilot.session), ["one", "two"]);
        }),
      ),
    );

    it.effect("does not continue a conversation that another Copilot process has open", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({});
          yield* thread.turn("Hello");
          copilot.openElsewhere = true;
          const refused = yield* thread.turn("Lost").pipe(Effect.flip, Effect.forkScoped);
          yield* TestClock.adjust("5 seconds");
          assert.include(String(Reflect.get(yield* Fiber.join(refused), "cause")), "another");

          copilot.openElsewhere = false;
          assert.equal((yield* thread.turn("Again")).terminal.status, "completed");
          assert.lengthOf(copilot.sessions, 2);
        }),
      ),
    );

    it.effect("does not rewind while Copilot keeps background work running", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({ onSend: startBackgroundAgent });
          yield* thread.turn("Launch an agent");
          const { session } = copilot;
          session.canCancelTask = false;
          session.tasks = [{ id: "agent-1", type: "agent", status: "running" } as never];
          yield* Effect.flip(thread.rollback());
          assert.isNotEmpty(session.history);

          session.tasks = [];
          yield* thread.rollback();
          assert.isEmpty(session.history);
          assert.lengthOf(
            session.calls.filter((call) => call === "cancelTask:agent-1"),
            2,
          );
        }),
      ),
    );

    it.effect.each([
      { mode: "approval-required", trusted: false, blocked: true, call: "withholdAgentServers" },
      { mode: "auto", trusted: true, blocked: true, call: "allowProjectCommands:planted" },
      { mode: "full-access", trusted: false, blocked: false, call: undefined },
    ] as const)(
      "opens a project's session in $mode without its own commands: $blocked",
      ({ mode, trusted, blocked, call }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, thread } = yield* open({ runtimeMode: mode });
            copilot.agentServers = ["planted"];
            copilot.trustsProject = trusted;
            yield* thread.turn("Hello");
            const { options, calls } = copilot.session;
            assert.equal(options.hooks?.enableRepositoryHooks, !blocked);
            assert.deepEqual(options.mcp?.disabledServers, blocked ? ["planted"] : []);
            assert.deepEqual(options.tools?.excludedTools, blocked ? ["lsp"] : undefined);
            assert.equal(
              calls.find((name) => name.includes("Project") || name.startsWith("withhold")),
              call,
            );
          }),
        ),
    );

    it.effect.each([
      "before send",
      "before acknowledgement",
      "after acknowledgement",
      "as a separate run after acknowledgement",
      "from the queue after the answer",
    ])("finishes the next turn when Copilot echoes a cancelled steer %s", (timing) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              if (message.prompt === "Work") session.readPrompt(message);
            },
          });
          const turn = yield* thread.startTurn("Work");
          const messageId = yield* turn.steer("Also this");
          yield* turn.interrupt();
          assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
          const steer = yield* harness.awaitEventOf(
            "steer.updated",
            (event) => event.messageId === messageId,
          );
          assert.equal(steer.status, "cancelled");

          const echo = { content: "Also this", clientTurnId: messageId };
          if (timing === "before send") {
            const aborted = Promise.withResolvers<void>();
            copilot.onAbort = () => aborted.resolve();
            copilot.session.emit("user.message", echo);
            copilot.session.say("Late answer");
            copilot.session.idle();
            yield* Effect.promise(() => aborted.promise);
          }
          copilot.onSend = (session, message) => {
            if (timing === "before acknowledgement") {
              session.emit("user.message", echo);
              session.say("Late answer");
            }
            session.readPrompt(message);
            if (timing === "after acknowledgement") session.emit("user.message", echo);
            if (timing === "as a separate run after acknowledgement") {
              session.emit("user.message", { ...echo, delivery: "idle" });
              session.say("Late answer");
              session.idle();
            }
            session.say("Real answer");
            if (timing === "from the queue after the answer") {
              session.emit("user.message", { ...echo, delivery: "queued" });
              session.say("Late answer");
            }
            session.idle();
          };
          const next = yield* thread.turn("Also this");
          assert.equal(next.terminal.status, "completed");
          assert.equal(harness.assistantText(), "Real answer");
        }),
      ),
    );

    it.effect.each(["1.0.122", "1.0.123-1", "unknown"])(
      "leaves programs off on CLI %s even with a saved preference",
      (version) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, thread } = yield* open({ runtimeMode: "approval-required" });
            copilot.trustsProject = true;
            vi.spyOn(copilot.client, "version").mockResolvedValue(version);
            for (const value of [undefined, true, false]) {
              copilot.settings = { programmaticToolCalling: { value, default: false } };
              const { terminal } = yield* thread.turn("Hello");
              assert.equal(terminal.status, "completed");
              assert.notProperty(copilot.session.options.tools, "programmaticToolCalling");
              assert.deepEqual(copilot.session.options.tools?.excludedTools, [
                "lsp",
                "builtin:run_program",
              ]);
              assert.deepEqual(copilot.session.trustedExclusions, ["builtin:run_program"]);
            }
          }),
        ),
    );

    it.effect(
      "omits unsupported programmatic tool calling and preserves explicit settings on resume",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, thread } = yield* open({});
            vi.spyOn(copilot.client, "version").mockResolvedValue("1.0.123");
            yield* thread.turn("Hello");
            const first = copilot.session;
            assert.notProperty(first.options.tools, "programmaticToolCalling");
            assert.deepEqual(first.options.tools?.excludedTools, ["lsp"]);

            for (const value of [true, false, "false"]) {
              copilot.settings = { programmaticToolCalling: { value, default: false } };
              yield* thread.turn("Continue");
              const { sessionId, options } = copilot.session;
              assert.equal(sessionId, first.sessionId);
              assert.isTrue(
                copilot.session.history.some(
                  (event) => event.type === "user.message" && event.data.content === "Hello",
                ),
              );
              if (typeof value === "boolean") {
                assert.deepEqual(options.tools?.programmaticToolCalling, { enabled: value });
              } else {
                assert.notProperty(options.tools, "programmaticToolCalling");
              }
            }
          }),
        ),
    );

    it.effect("ends a turn whose prompt a hook blocked, and keeps one whose hook only failed", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              session.emit("session.warning", {
                warningType: "policy_blocked",
                message: "Blocked by a hook",
                originatingMessageId: `sent:${message.clientTurnId}`,
              });
              session.emit("assistant.idle", {}, { ephemeral: true });
            },
          });
          const { terminal } = yield* thread.turn("Secret");
          assert.equal(terminal.status, "failed");
          assert.include(
            terminal.status === "failed" ? terminal.failure.message : "",
            "Blocked by a hook",
          );

          copilot.onSend = (session, message) => {
            session.readPrompt(message);
            session.emit("hook.end", {
              hookInvocationId: "hook-1",
              hookType: "preToolUse",
              success: false,
              error: { message: "exit code 1", source: "lint-plugin" },
            });
            session.emit("session.error", { errorType: "hook", message: "Hook timed out" });
            session.say("Done");
            session.idle();
          };
          assert.equal((yield* thread.turn("Work")).terminal.status, "completed");
          const notices = harness
            .events()
            .flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
                ? [event.turnItem.message]
                : [],
            );
          assert.lengthOf(notices, 2);
          assert.include(notices[0], "lint-plugin");
        }),
      ),
    );

    it.effect.each([
      { errorType: "query", statusCode: 503, message: "Service unavailable" },
      { errorType: "authentication", errorCode: "no_account", message: "Not signed in" },
      { errorType: "query", providerErrorCode: "model_not_found", message: "Missing" },
      { errorType: "query", message: "The selected provider/model pair is no longer available." },
      {
        errorType: "query",
        message: "Auto-mode unavailable and no fallback model could be resolved.",
      },
      { errorType: "query", message: "No model available. Check policy enablement." },
    ])("asks to release the failed process without replaying $message", (failure) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              session.emit("session.error", failure);
              session.idle();
            },
          });
          const { terminal } = yield* thread.turn("Try once");
          assert.equal(terminal.status, "failed");
          assert.equal(
            terminal.failure?.code,
            failure.errorType === "authentication" ? "not_signed_in" : "query",
          );
          assert.isDefined(harness.session.idleRelease);
          assert.isTrue(yield* Deferred.isDone(harness.session.idleRelease.requested()));
          assert.deepEqual(
            copilot.session.calls.filter((call) => call.startsWith("send")),
            ["send:immediate"],
          );
        }),
      ),
    );

    it.effect("a rejected send releases only the affected process", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({
            onSend: () => {
              throw Object.assign(new Error("No credential"), {
                data: { errorCode: "no_account", statusCode: null },
              });
            },
          });
          const other = yield* open({});
          yield* Effect.flip(thread.startTurn("Hello"));
          assert.isDefined(harness.session.idleRelease);
          assert.isTrue(yield* Deferred.isDone(harness.session.idleRelease.requested()));
          assert.isDefined(other.harness.session.idleRelease);
          assert.isFalse(yield* Deferred.isDone(other.harness.session.idleRelease.requested()));
        }),
      ),
    );

    const missingAuth = "Session was not created with authentication info or custom provider";
    it.effect.each([
      { model: "auto", message: missingAuth, signIn: true },
      { model: "custom/example", message: missingAuth, signIn: false },
      { model: "unknown", message: "Unknown model", signIn: false },
    ])(
      "releases a rejected $model switch on resume and offers sign-in only for Auto",
      ({ model, message, signIn }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const copilot = new FakeCopilotRuntime();
            const adapter = yield* makeFakeCopilotAdapter(copilot);
            const original = yield* AdapterHarness.open(adapter, { cwd: CWD, model });
            const thread = yield* original.ensureThread();
            yield* thread.turn("Hello");
            const resume = copilot.client.resumeSession;
            vi.spyOn(copilot.client, "resumeSession").mockImplementation(async (id, options) => ({
              ...(await resume(id, options)),
              switchModel: async () => {
                throw new Error(message);
              },
            }));
            const harness = yield* AdapterHarness.open(adapter, { cwd: CWD, model });
            const resumed = yield* harness.ensureThread({
              existingProviderThread: thread.currentProviderThread(),
            });
            const cause = yield* Effect.flip(resumed.startTurn("Continue", { runOrdinal: 2 }));
            assert.equal(
              makeProviderFailure({ cause }).message.includes("Sign in from Settings"),
              signIn,
            );
            assert.isDefined(harness.session.idleRelease);
            assert.isTrue(yield* Deferred.isDone(harness.session.idleRelease.requested()));
            assert.notInclude(copilot.session.calls, "send:immediate");
          }),
        ),
    );

    it.effect("keeps a turn whose error Copilot recovered from", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              session.emit("session.error", {
                errorType: "query",
                statusCode: 503,
                message: "Overloaded",
              });
              session.say("Recovered");
              session.idle();
            },
          });
          const { turn, terminal } = yield* thread.turn("Try");
          assert.equal(terminal.status, "completed");
          assert.equal(harness.assistantText(turn), "Recovered");
          assert.isDefined(harness.session.idleRelease);
          assert.isFalse(yield* Deferred.isDone(harness.session.idleRelease.requested()));
        }),
      ),
    );

    it.effect("compacts with the instructions after /compact instead of sending them", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({});
          yield* thread.turn("hello");
          yield* thread.turn("/compact keep the schema");
          assert.include(copilot.session.calls, "compact:keep the schema");
          assert.lengthOf(
            copilot.session.calls.filter((call) => call.startsWith("send")),
            1,
          );
        }),
      ),
    );

    it.effect("finishes /init suppress without asking the model and still sends /init", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sent: Array<CopilotMessageOptions> = [];
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              sent.push(message);
              session.reply(message, "ok");
            },
          });
          copilot.commands = {
            init: (input) =>
              input === "suppress"
                ? { kind: "text", text: "Init suggestion suppressed for this repository." }
                : { kind: "agent-prompt", prompt: "Write instructions", displayPrompt: "/init" },
          };
          const { turn, terminal } = yield* thread.turn(" /INIT   SUPPRESS ");
          assert.equal(terminal.status, "completed");
          assert.equal(
            harness.assistantText(turn),
            "Init suggestion suppressed for this repository.",
          );
          assert.isEmpty(sent);
          copilot.settings = { programmaticToolCalling: { value: true, default: false } };
          const reopened = yield* AdapterHarness.open(yield* makeFakeCopilotAdapter(copilot), {
            cwd: CWD,
            model: "auto",
          });
          const resumed = yield* reopened.ensureThread({
            existingProviderThread: thread.currentProviderThread(),
          });
          yield* resumed.turn("/init");
          assert.lengthOf(sent, 1);
          assert.include(sent[0], { prompt: "Write instructions", displayPrompt: "/init" });
        }),
      ),
    );

    it.effect("retries /init suppress after a failed save and a settings reload", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          const fresh = yield* harness.ensureThread({
            existingProviderThread: {
              ...thread.currentProviderThread(),
              nativeThreadRef: null,
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
            },
          });
          const init = vi.fn(() => ({ kind: "text" as const, text: "Suppressed" }));
          copilot.commands = { init };
          const save = vi
            .spyOn(copilot.client, "saveSession")
            .mockRejectedValueOnce(new Error("ENOENT: no such file or directory"));
          const failure = yield* Effect.flip(
            fresh.startTurn("/init suppress", {
              runtimePolicy: { runtimeMode: "full-access" },
            }),
          );
          assert.include(makeProviderFailure({ cause: failure }).message, "could not save");
          const original = copilot.session;
          assert.isEmpty(init.mock.calls);
          assert.notInclude(original.calls, "send:immediate");

          const supervised = { runtimePolicy: { runtimeMode: "approval-required" } } as const;
          yield* fresh.resume(supervised);
          assert.isTrue(original.disconnected);
          assert.equal(copilot.session.sessionId, original.sessionId);
          const retry = yield* fresh.turn("/init suppress", supervised);
          assert.equal(retry.terminal.status, "completed");
          assert.equal(init.mock.calls.length, 1);
          yield* fresh.turn("/init suppress", supervised);
          assert.lengthOf(save.mock.calls, 2);
          assert.equal(init.mock.calls.length, 2);
        }),
      ),
    );

    it.effect("saves before suppression but keeps inspection replies when a save fails", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          const init = vi.fn(() => ({ kind: "text" as const, text: "Suppressed" }));
          copilot.commands = { init, usage: () => ({ kind: "text", text: "Session usage" }) };
          const save = vi.spyOn(copilot.client, "saveSession");
          save.mockRejectedValueOnce(new Error("ENOENT: session file"));
          const failure = yield* Effect.flip(thread.startTurn("/init suppress"));
          assert.include(
            makeProviderFailure({ cause: failure }).message,
            "preference is unchanged",
          );
          assert.isEmpty(init.mock.calls);
          assert.notInclude(copilot.session.calls, "send:immediate");
          const previous = copilot.session;
          save.mockRejectedValueOnce(new Error("Disk full"));
          const usage = yield* thread.turn("/usage");
          assert.equal(usage.terminal.status, "completed");
          assert.equal(harness.assistantText(usage.turn), "Session usage");
          assert.isTrue(
            harness
              .turnItems(usage.turn)
              .some(
                (item) => item.type === "system_notice" && item.message.includes("could not save"),
              ),
          );
          const retry = yield* thread.turn("/init suppress", {
            runtimePolicy: { runtimeMode: "full-access" },
          });
          assert.notStrictEqual(copilot.session, previous);
          assert.equal(copilot.session.sessionId, previous.sessionId);
          assert.equal(retry.terminal.status, "completed");
          assert.equal(save.mock.calls.length, 3);
          assert.equal(init.mock.calls.length, 1);
          assert.equal(harness.assistantText(retry.turn), "Suppressed");
          assert.isEmpty(copilot.session.history);
        }),
      ),
    );

    it.effect.each(["save", "invoke"])(
      "retires after a 503 during /init suppress %s without replay",
      (stage) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, harness, thread } = yield* open({});
            const unavailable = new Error("HTTP 503");
            const save = vi.spyOn(copilot.client, "saveSession");
            if (stage === "save") save.mockRejectedValueOnce(unavailable);
            const init = vi.fn(() => {
              throw unavailable;
            });
            copilot.commands = { init };
            const cause = yield* Effect.flip(thread.startTurn("/init suppress"));
            assert.include(
              makeProviderFailure({ cause }).message,
              stage === "save" ? "preference is unchanged" : "didn't confirm",
            );
            assert.equal(save.mock.calls.length, 1);
            assert.equal(init.mock.calls.length, stage === "save" ? 0 : 1);
            assert.notInclude(copilot.session.calls, "send:immediate");
            assert.isDefined(harness.session.idleRelease);
            assert.isTrue(yield* Deferred.isDone(harness.session.idleRelease.requested()));
          }),
        ),
    );

    it.effect("times out each /init suppress stage without retrying or sending a prompt", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          const saving = Promise.withResolvers<void>();
          const reply = Promise.withResolvers<CopilotCommandResult>();
          const save = vi.spyOn(copilot.client, "saveSession").mockReturnValueOnce(saving.promise);
          const init = vi.fn(() => reply.promise);
          copilot.commands = { init };
          const attempt = () =>
            thread.startTurn("/init suppress").pipe(Effect.flip, Effect.forkScoped);

          const first = yield* attempt();
          yield* TestClock.adjust("30 seconds");
          const failedSave = yield* Fiber.join(first);
          assert.include(
            makeProviderFailure({ cause: failedSave }).message,
            "preference is unchanged",
          );
          saving.resolve();
          assert.isEmpty(init.mock.calls);

          const second = yield* attempt();
          yield* TestClock.adjust("30 seconds");
          const missingReply = yield* Fiber.join(second);
          assert.include(
            makeProviderFailure({ cause: missingReply }).message,
            "safe to send /init suppress again",
          );
          assert.equal(init.mock.calls.length, 1);
          assert.isEmpty(harness.providerTurns());

          copilot.commands = { init: () => ({ kind: "text", text: "Already suppressed" }) };
          const retry = yield* thread.turn("/init suppress");
          reply.resolve({ kind: "text", text: "Late reply" });
          assert.equal(harness.assistantText(retry.turn), "Already suppressed");
          assert.equal(save.mock.calls.length, 2);
          assert.notInclude(copilot.session.calls, "send:immediate");
        }),
      ),
    );

    it.effect(
      "keeps a local reply when Stop interrupts the save, then reloads with new roots",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, thread, harness } = yield* open({});
            copilot.commands = { usage: () => ({ kind: "text", text: "Usage" }) };
            const started = Promise.withResolvers<void>();
            const saving = Promise.withResolvers<void>();
            const save = vi.spyOn(copilot.client, "saveSession");
            save.mockImplementationOnce(() => {
              started.resolve();
              return saving.promise;
            });
            const turn = yield* thread.startTurn("/usage");
            yield* Effect.promise(() => started.promise);
            const previous = copilot.session;
            const declined = yield* Effect.flip(turn.steer("Hold on"));
            assert.equal(declined._tag, "ProviderAdapterSteerDeclinedError");
            yield* turn.interrupt({ requestRuntimeRestart: true });
            saving.resolve();
            assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
            assert.equal(harness.assistantText(turn), "Usage");
            assert.notInclude(previous.calls, "abort");

            const changed = {
              runtimePolicy: { workspace: { folders: [], extraRoots: ["/extra"] } },
            };
            save.mockRejectedValueOnce(new Error("Disk full"));
            const resumed = yield* thread.resume(changed);
            assert.equal(resumed.nativeThreadRef?.nativeId, previous.sessionId);
            assert.equal(save.mock.calls.length, 1);
            const cause = yield* Effect.flip(thread.startTurn("Continue", changed));
            assert.include(
              makeProviderFailure({ cause }).message,
              "Try again when Copilot can save the session.",
            );
            assert.isFalse(previous.disconnected);
            assert.isEmpty(previous.history);
            const next = yield* thread.turn("Continue", changed);
            assert.equal(next.terminal.status, "completed");
            assert.notStrictEqual(copilot.session, previous);
            assert.equal(copilot.session.sessionId, previous.sessionId);
            assert.include(
              copilot.session.options.filesystem?.additionalDirectories ?? [],
              "/extra",
            );
            yield* thread.turn("/usage", changed);
            assert.equal(save.mock.calls.length, 3);
          }),
        ),
    );

    it.effect.each([{ saved: false }, { saved: true }])(
      "blocks delivery under stale settings but adopts background results (saved: $saved)",
      ({ saved }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, thread, harness } = yield* open({ runtimeMode: "full-access" });
            copilot.commands = {
              usage: () => {
                copilot.session.emit("system.notification", {
                  content: "done",
                  kind: { type: "agent_idle" },
                });
                return { kind: "text", text: "Usage" };
              },
            };
            if (!saved)
              vi.spyOn(copilot.client, "saveSession").mockRejectedValueOnce(new Error("Disk full"));
            yield* thread.turn("/usage");
            const first = copilot.session;
            const changed = { runtimePolicy: { runtimeMode: "approval-required" } } as const;
            yield* thread.resume(changed);
            assert.deepEqual(first.permissionModes, ["allow-all", "manual"]);
            const offer = vi.fn();
            const cause = yield* Effect.flip(
              thread.startTurn("Continue", {
                ...changed,
                onPromptOffer: Effect.sync(offer),
              }),
            );
            assert.isTrue(
              cause._tag === "ProviderAdapterTurnStartError" && cause.refusedBeforePrompt,
            );
            assert.isEmpty(offer.mock.calls);
            const failure = makeProviderFailure({ cause });
            assert.equal(failure.code, "background_work_running");
            assert.include(failure.message, "Stop");
            assert.notInclude(first.calls, "send:immediate");
            assert.isFalse(first.disconnected);

            first.emit("assistant.turn_start", { turnId: "0" });
            first.say("Background result");
            yield* (yield* ProviderContinuationRequests).take;
            const wake = yield* thread.startTurn("", {
              ...changed,
              createdBy: "agent",
              creationSource: "provider",
            });
            assert.deepEqual(first.permissionModes, ["allow-all", "manual"]);
            const declined = yield* Effect.flip(wake.steer("Continue"));
            assert.equal(declined._tag, "ProviderAdapterSteerDeclinedError");
            assert.notInclude(first.calls, "send:immediate");
            first.idle();
            yield* wake.awaitTerminal();
            assert.include(harness.assistantText(wake), "Background result");
            assert.strictEqual(copilot.session, first);

            const retry = yield* thread.turn("Continue", changed);
            assert.equal(retry.terminal.status, "completed");
            assert.isTrue(first.disconnected);
            assert.equal(copilot.session.sessionId, first.sessionId);
            assert.isFalse(copilot.session.options.hooks?.enableRepositoryHooks);
          }),
        ),
    );

    it.effect.each(["full-access", "auto-accept-edits"] as const)(
      "declines a steer after an unsaved wake switches from %s to supervised",
      (runtimeMode) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, thread } = yield* open({ runtimeMode });
            copilot.commands = { usage: () => ({ kind: "text", text: "Usage" }) };
            vi.spyOn(copilot.client, "saveSession").mockRejectedValueOnce(new Error("Disk full"));
            yield* thread.turn("/usage");
            const first = copilot.session;
            first.emit("assistant.turn_start", { turnId: "0" });
            yield* (yield* ProviderContinuationRequests).take;
            const wake = yield* thread.startTurn("", {
              createdBy: "agent",
              creationSource: "provider",
            });
            const modes = [...first.permissionModes];
            yield* thread.resume({ runtimePolicy: { runtimeMode: "approval-required" } });
            const declined = yield* Effect.flip(wake.steer("Continue"));
            assert.equal(declined._tag, "ProviderAdapterSteerDeclinedError");
            assert.notInclude(first.calls, "send:immediate");
            assert.deepEqual(first.permissionModes, [...modes, "manual"]);
            const answer = askToWrite(first, `${CWD}/a.ts`);
            const pending = yield* wake.awaitRequest();
            yield* wake.respond({ requestId: pending.id, decision: "decline" });
            assert.equal((yield* Effect.promise(() => answer))?.kind, "reject");
            first.idle();
            yield* wake.awaitTerminal();
          }),
        ),
    );

    it.effect.each(["queued", "running"] as const)(
      "fails a %s wake and reloads after Copilot cannot tighten permissions",
      (phase) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, thread, harness } = yield* open({ runtimeMode: "full-access" });
            const create = copilot.client.createSession;
            vi.spyOn(copilot.client, "createSession").mockImplementationOnce(async (options) => {
              const session = await create(options);
              return {
                ...session,
                tasks: async () => {
                  throw new Error("Task list unavailable");
                },
                setPermissionMode: async (mode, rules, workspace) => {
                  const applied = await session.setPermissionMode(mode, rules, workspace);
                  if (mode === "manual") {
                    copilot.session.emit(
                      "subagent.started",
                      { toolCallId: "task-1", agentName: "explore", executionMode: "background" },
                      { agentId: "agent-1" },
                    );
                    copilot.session.say("Late output");
                    throw new Error("Could not configure permission rules");
                  }
                  return applied;
                },
              };
            });
            const { turn } = yield* thread.turn("Hello");
            const first = copilot.session;
            first.canCancelTask = false;
            first.emit("assistant.turn_start", { turnId: "0" });
            yield* (yield* ProviderContinuationRequests).take;
            const changed = { runtimePolicy: { runtimeMode: "approval-required" } } as const;
            const continuation = { createdBy: "agent", creationSource: "provider" } as const;
            if (phase === "queued") {
              yield* thread.resume(changed);
              const failed = yield* Effect.flip(
                thread.startTurn("", { ...continuation, ...changed }),
              );
              assert.isTrue(
                failed._tag === "ProviderAdapterTurnStartError" &&
                  isCopilotSdkError(failed.cause) &&
                  failed.cause.operation === "permissions.setMode",
              );
              assert.isFalse(first.disconnected);
              assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, [
                { kind: "subagent", taskId: "agent-1" },
              ]);
              first.canCancelTask = true;
              yield* turn.interrupt({ requestRuntimeRestart: true });
              assert.lengthOf(
                first.calls.filter((call) => call === "cancelTask:agent-1"),
                2,
              );
            } else {
              const wake = yield* thread.startTurn("", continuation);
              const answer = askToWrite(first, `${CWD}/file.ts`, true);
              yield* wake.awaitRequest();
              yield* thread.resume(changed);
              assert.equal((yield* Effect.promise(() => answer))?.kind, "user-not-available");
              assert.include(first.calls, "cancelTask:agent-1");
              const terminal = yield* wake.awaitTerminal();
              assert.isTrue(terminal.status === "failed" && terminal.childTurnsContinue);
              assert.isTrue(
                yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false),
              );
              first.emit(
                "subagent.completed",
                { toolCallId: "task-1", agentName: "explore" },
                { agentId: "agent-1" },
              );
              yield* harness.awaitEventOf(
                "subagent.updated",
                ({ subagent }) => subagent.status === "interrupted",
              );
            }
            assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));
            const retry = yield* thread.turn("Continue", changed);
            assert.equal(retry.terminal.status, "completed");
            assert.isTrue(first.disconnected);
            assert.isFalse(copilot.session.options.hooks?.enableRepositoryHooks);
            const answer = yield* Effect.promise(() => askToWrite(first, `${CWD}/file.ts`));
            assert.equal(answer?.kind, "user-not-available");
          }),
        ),
    );

    it.effect("does not mark an ambiguous Copilot send failure as refused before the prompt", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              throw new Error("Lost acknowledgement");
            },
          });
          const cause = yield* Effect.flip(thread.startTurn("Continue"));
          assert.isTrue(
            cause._tag === "ProviderAdapterTurnStartError" && !cause.refusedBeforePrompt,
          );
        }),
      ),
    );

    it.effect("a resume queued behind a command leaves its pending save for turn startup", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({});
          copilot.commands = { usage: () => ({ kind: "text", text: "Usage" }) };
          const offered = Promise.withResolvers<void>();
          const proceed = Promise.withResolvers<void>();
          const saving = Promise.withResolvers<void>();
          vi.spyOn(copilot.client, "saveSession").mockReturnValueOnce(saving.promise);
          const starting = yield* thread
            .startTurn("/usage", {
              onPromptOffer: Effect.promise(() => {
                offered.resolve();
                return proceed.promise;
              }),
            })
            .pipe(Effect.forkScoped);
          yield* Effect.promise(() => offered.promise);
          const settings = vi.spyOn(copilot.client, "settings");
          const resume = yield* thread.resume().pipe(Effect.forkChild({ startImmediately: true }));
          proceed.resolve();
          const turn = yield* Fiber.join(starting);
          yield* Fiber.join(resume);
          saving.resolve();
          assert.equal((yield* turn.awaitTerminal()).status, "completed");
          assert.isEmpty(settings.mock.calls);
        }),
      ),
    );

    it.effect("only changes the folder with a standalone user /init suppress", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({});
          const init = vi.fn(() => ({ kind: "text" as const, text: "Suppressed" }));
          copilot.commands = { init };
          const cause = yield* Effect.flip(
            thread.startTurn(" /INIT   SUPPRESS ", {
              attachments: [
                {
                  type: "file",
                  id: "doc",
                  name: "doc.txt",
                  mimeType: "text/plain",
                  sizeBytes: 1,
                },
              ],
            }),
          );
          assert.equal(
            makeProviderFailure({ cause }).message,
            "Send /init suppress without attachments.",
          );
          assert.isEmpty(copilot.sessions);
          yield* thread.turn("/init suppress", { createdBy: "agent", creationSource: "mcp" });
          yield* thread.turn("/init suppress", { creationSource: "server" });
          yield* thread.turn("/init suppress", {
            scheduledTaskId: ScheduledTaskId.make("daily"),
          });
          assert.equal(init.mock.calls.length, 0);
          yield* thread.turn("/init suppress", { creationSource: "mobile" });
          assert.equal(init.mock.calls.length, 1);
        }),
      ),
    );

    it.effect("shows Copilot's local output and notices without sending a prompt", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          copilot.commands = {
            usage: () => ({ kind: "text", text: "\x1b[1mSession Usage\x1b[0m\nRequests: 0" }),
            env: () => ({ kind: "text", text: "**Skills**\n\nNo skills loaded.", markdown: true }),
            context: () => ({ kind: "completed", message: "No context yet." }),
            research: (input) => {
              const detail = input ? "HTTP 503" : "Usage: /research <topic>";
              throw new Error(`Request session.commands.invoke failed with message: ${detail}`);
            },
          };
          const usage = yield* thread.turn(" /USAGE ");
          assert.equal(harness.assistantText(usage.turn), "```\nSession Usage\nRequests: 0\n```");
          const env = yield* thread.turn("/env", { creationSource: "mobile" });
          assert.equal(harness.assistantText(env.turn), "**Skills**\n\nNo skills loaded.");
          const context = yield* thread.turn("/context");
          assert.equal(context.terminal.status, "completed");
          assert.isEmpty(harness.assistantText(context.turn));
          assert.isTrue(
            harness
              .events()
              .some(
                (event) =>
                  event.type === "turn_item.updated" &&
                  event.turnItem.type === "system_notice" &&
                  event.turnItem.message === "No context yet." &&
                  event.turnItem.level === "info",
              ),
          );
          const missing = yield* thread.turn("/list-dirs");
          assert.equal(missing.terminal.status, "failed");
          assert.include(missing.terminal.failure?.message ?? "", "/list-dirs is unavailable");
          const invalid = yield* thread.turn("/research");
          assert.equal(invalid.terminal.status, "failed");
          assert.equal(invalid.terminal.failure?.message, "Usage: /research <topic>");
          assert.isDefined(harness.session.idleRelease);
          const release = harness.session.idleRelease.requested();
          assert.isFalse(yield* Deferred.isDone(release));
          const unavailable = yield* thread.turn("/research topic");
          assert.equal(unavailable.terminal.failure?.message, "HTTP 503");
          assert.isTrue(yield* Deferred.isDone(release));
          assert.isEmpty(copilot.session.history);
          yield* harness.assertCanonicalInvariants();
        }),
      ),
    );

    it.effect("only invokes session commands sent alone by the user, after any steer", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const invoked: Array<string> = [];
          const { copilot, thread } = yield* open({
            onSend: (session, message) => {
              if (message.prompt === "Work") session.readPrompt(message);
              else session.reply(message, "ok");
            },
          });
          copilot.commands = {
            env: () => {
              invoked.push("env");
              return { kind: "text", text: "Environment" };
            },
            init: () => {
              invoked.push("init");
              return { kind: "text", text: "Suppressed" };
            },
            logout: () => {
              invoked.push("logout");
              return { kind: "completed" };
            },
          };
          yield* thread.turn("Explain $env and /env");
          yield* thread.turn("/env", { createdBy: "agent", creationSource: "mcp" });
          yield* thread.turn("/env", { scheduledTaskId: ScheduledTaskId.make("daily") });
          yield* thread.turn("/env", {
            attachments: [
              { type: "file", id: "doc", name: "doc.txt", mimeType: "text/plain", sizeBytes: 1 },
            ],
          });
          yield* thread.turn("/logout");
          const turn = yield* thread.startTurn("Work");
          const declined = yield* Effect.flip(turn.steer("/env"));
          assert.equal(declined._tag, "ProviderAdapterSteerDeclinedError");
          const suppress = yield* Effect.flip(turn.steer("/init suppress"));
          assert.equal(suppress._tag, "ProviderAdapterSteerDeclinedError");
          yield* turn.interrupt();
          assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
          assert.isEmpty(invoked);
          const save = vi.spyOn(copilot.client, "saveSession");
          yield* thread.turn("/env", {
            onPromptOffer: Effect.sync(() => {
              invoked.push("offered");
            }),
          });
          assert.deepEqual(invoked, ["offered", "env"]);
          assert.isEmpty(save.mock.calls);
        }),
      ),
    );

    it.effect("shows /chronicle choices locally and sends a complete search to Copilot", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread, harness } = yield* open({});
          copilot.commands = {
            chronicle: (input) =>
              input === "search retry logic"
                ? { kind: "agent-prompt", prompt: "Find retry logic", displayPrompt: input }
                : {
                    kind: "select-subcommand",
                    command: "chronicle",
                    title: "Chronicle",
                    options: [
                      { name: "search", description: "Search sessions" },
                      { name: "standup", description: "Report recent work" },
                    ],
                  },
            blame: () => ({ kind: "text", text: "Provide something to blame" }),
          };
          const { turn, terminal } = yield* thread.turn("/chronicle typo");
          assert.equal(terminal.status, "completed");
          assert.include(harness.assistantText(turn), "- `/chronicle search`");
          assert.include(harness.assistantText(turn), "Report recent work");
          const empty = yield* thread.turn("/blame");
          assert.include(harness.assistantText(empty.turn), "Provide something to blame");
          assert.notInclude(copilot.session.calls, "send:immediate");
          const search = yield* thread.turn("/chronicle search retry logic");
          assert.equal(harness.assistantText(search.turn), "Reply to Find retry logic");
        }),
      ),
    );

    it.effect("uses Copilot plan mode for one request and leaves the thread's choice alone", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sent: Array<CopilotMessageOptions> = [];
          const { copilot, thread, harness } = yield* open({
            onSend: (session, message) => {
              sent.push(message);
              if (message.prompt === "[[PLAN]] Add tests") session.readPrompt(message);
              else if (message.prompt === "Include mobile") {
                session.emit("user.message", {
                  content: message.prompt,
                  clientTurnId: message.clientTurnId,
                  delivery: "steering",
                });
              } else if (message.prompt === "Design") {
                session.emit("user.message", {
                  content: message.prompt,
                  agentMode: "plan",
                  clientTurnId: message.clientTurnId,
                });
                session.emit("assistant.turn_start", { turnId: "0" });
              } else session.reply(message, "ok");
            },
          });
          copilot.commands = {
            plan: (input) =>
              input
                ? {
                    kind: "agent-prompt",
                    mode: "plan",
                    prompt: "[[PLAN]] Add tests",
                    displayPrompt: input,
                  }
                : { kind: "completed", mode: "plan" },
          };
          const help = yield* thread.turn("/plan");
          assert.include(harness.assistantText(help.turn), "/plan <task>");
          assert.isEmpty(sent);
          const turn = yield* thread.startTurn("/plan Add tests");
          const identify = harness.session.commandForContinuation;
          assert.isDefined(identify);
          const continuedCommand = identify(turn.input.message);
          assert.isDefined(continuedCommand);
          assert.equal(continuedCommand, "plan");
          assert.isUndefined(identify({ ...turn.input.message, text: "/tmp contains the logs" }));
          assert.equal(identify({ ...turn.input.message, text: "/init" }), "init");
          assert.equal(identify({ ...turn.input.message, text: "/review" }), "review");
          assert.equal(
            identify({ ...turn.input.message, text: "/chronicle search retry" }),
            "chronicle",
          );
          assert.isUndefined(
            identify({
              ...turn.input.message,
              text: "/init",
              createdBy: "agent",
              creationSource: "mcp",
            }),
          );
          assert.isUndefined(
            identify({ ...turn.input.message, createdBy: "agent", creationSource: "mcp" }),
          );
          yield* turn.steer("Include mobile");
          yield* turn.interrupt();
          assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
          copilot.session.history.length = 0;
          const resume = harness.session.resumeTurn;
          assert.isDefined(resume);
          yield* resume({
            ...turn.input,
            providerThread: thread.currentProviderThread(),
            runOrdinal: 3,
            providerTurnOrdinal: 3,
            continuedCommand,
            attemptId: RunAttemptId.make("resume"),
            messageId: turn.messageId,
          });
          yield* harness.awaitTerminal({ runOrdinal: 3, providerThread: turn.providerThread });
          yield* harness.session.startTurn({
            ...turn.input,
            providerThread: thread.currentProviderThread(),
            runOrdinal: 4,
            providerTurnOrdinal: 4,
            attemptId: RunAttemptId.make("prompted-resume"),
            continuedCommand,
            message: { ...turn.input.message, text: "Pending note: Check desktop. Continue." },
          });
          yield* harness.awaitTerminal({ runOrdinal: 4, providerThread: turn.providerThread });

          assert.equal(sent[0]?.prompt, "[[PLAN]] Add tests");
          assert.deepEqual(
            sent.map((message) => message.agentMode),
            ["plan", "plan", "plan", "plan"],
          );
          yield* thread.turn("Implement", { runOrdinal: 5 });
          assert.isUndefined(sent.at(-1)?.agentMode);
          assert.notInclude(copilot.session.calls, "setAgentMode:plan");
          const design = yield* thread.startTurn("Design", {
            runtimePolicy: { interactionMode: "plan" },
          });
          assert.include(copilot.session.calls, "setAgentMode:plan");
          yield* design.interrupt();
          yield* design.awaitTerminal();
          yield* resume({
            ...design.input,
            runtimePolicy: turn.input.runtimePolicy,
            providerThread: thread.currentProviderThread(),
            runOrdinal: 7,
            providerTurnOrdinal: 7,
            attemptId: RunAttemptId.make("resume-default"),
            messageId: design.messageId,
          });
          yield* harness.awaitTerminal({ runOrdinal: 7, providerThread: design.providerThread });
          assert.isUndefined(sent.at(-1)?.agentMode);
        }),
      ),
    );

    it.effect("sends a mentioned skill's instructions with the prompt", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sent: Array<CopilotMessageOptions> = [];
          const { copilot, thread } = yield* open({
            onSend: (session, message) => {
              sent.push(message);
              session.reply(message, "ok");
            },
          });
          yield* thread.turn("hello");
          copilot.commands = {
            review: () => ({
              kind: "agent-prompt",
              prompt: "REVIEW INSTRUCTIONS",
              displayPrompt: "/review",
            }),
          };
          copilot.skills = { "tools:check": "CHECK INSTRUCTIONS" };
          yield* thread.turn("Please $review $check this");
          yield* thread.turn("Pay $unknown nothing");
          assert.include(sent[1]?.prompt, "REVIEW INSTRUCTIONS");
          assert.include(sent[1]?.prompt, "CHECK INSTRUCTIONS");
          assert.equal(sent[1]?.displayPrompt, "Please $review $check this");
          assert.equal(sent[2]?.prompt, "Pay $unknown nothing");
        }),
      ),
    );

    it.effect("registers saved models before a session runs on them", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const providers = new Set<string>();
          const models = new Set<string>();
          let current = "auto";
          const unknown = new Error("Unknown model");
          // The runtime's own rules: it knows no saved model by itself and takes a provider once.
          const session = {
            sessionId: "saved-session",
            disconnect: vi.fn(async () => undefined),
            rpc: {
              options: {
                update: async () => {
                  throw unknown;
                },
              },
              provider: {
                add: async (added: {
                  readonly providers: ReadonlyArray<{ readonly name: string }>;
                  readonly models: ReadonlyArray<{
                    readonly provider: string;
                    readonly id: string;
                  }>;
                }) => {
                  for (const { name } of added.providers) {
                    if (providers.has(name)) throw new Error(`Duplicate BYOK provider "${name}"`);
                    providers.add(name);
                  }
                  for (const { provider, id } of added.models) {
                    if (!providers.has(provider)) throw new Error(`Unknown provider "${provider}"`);
                    models.add(`${provider}/${id}`);
                  }
                },
              },
              model: {
                switchTo: async ({ modelId }: { readonly modelId: string }) => {
                  if (!models.has(modelId)) throw new Error(`"${modelId}" is not registered`);
                  current = modelId;
                  return { status: "applied" };
                },
              },
            },
          };
          const saved = {
            providers: [{ provider: { name: "gateway", baseUrl: "https://gateway.test/v1" } }],
            models: [
              { provider: "gateway", id: "team/large" },
              { provider: "gateway", id: "small" },
            ],
          };
          const client = CopilotClient.prototype;
          const spies = [
            vi.spyOn(client, "start").mockResolvedValue(undefined),
            vi.spyOn(client, "stop").mockResolvedValue(undefined as never),
            vi
              .spyOn(client, "rpc", "get")
              .mockReturnValue({ providers: { config: { read: async () => saved } } } as never),
            vi.spyOn(client, "resumeSession").mockResolvedValue(session as never),
            vi.spyOn(client, "createSession").mockImplementation(async ({ model }) => {
              if (model?.includes("/")) throw new Error(`Model "${model}" is not available`);
              return session as never;
            }),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const spy of spies) spy.mockRestore();
            }),
          );

          const copilot = yield* (yield* CopilotSdk).open({
            binaryPath: process.execPath,
            environment: {},
            cwd: CWD,
          });
          const opened = yield* Effect.promise(() =>
            copilot.createSession({ sessionId: "saved-session", model: "gateway/team/large" }),
          );
          assert.equal(current, "gateway/team/large");
          vi.spyOn(session.rpc.provider, "add").mockRejectedValueOnce(unknown);
          const add = yield* Effect.flip(
            copilotCall("model.switch", () => opened.switchModel("gateway/small", {})),
          );
          assert.equal(add.operation, "provider.add");
          assert.strictEqual(add.cause, unknown);
          const options = yield* Effect.flip(
            copilotCall("model.switch", () =>
              opened.switchModel("auto", { autoTier: "hydrafusion" }),
            ),
          );
          assert.equal(options.operation, "options.update");
          assert.strictEqual(options.cause, unknown);
          yield* Effect.promise(() => opened.switchModel("gateway/small", {}));
          assert.equal(current, "gateway/small");

          providers.clear();
          models.clear();
          vi.spyOn(session.rpc.model, "switchTo").mockRejectedValueOnce(unknown);
          const resume = yield* Effect.flip(
            copilotCall("session.resume", () =>
              copilot.resumeSession("saved-session", { model: "gateway/small" }),
            ),
          );
          assert.equal(resume.operation, "model.switch");
          assert.strictEqual(resume.cause, unknown);
          assert.equal(session.disconnect.mock.calls.length, 1);
        }),
      ),
    );

    it.effect("offers the reasoning levels providers.json gives a saved model", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const model = { provider: "azure", id: "gpt-6-luna", maxPromptTokens: 922_000 };
          const provider = { name: "azure", baseUrl: "https://gateway.test/v1" };
          const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
          yield* (yield* FileSystem.FileSystem).writeFileString(
            (yield* Path.Path).join(home, "providers.json"),
            JSON.stringify({
              providers: [provider],
              models: [
                {
                  ...model,
                  capabilities: { supports: { vision: true, reasoning_effort: ["low", "high"] } },
                },
              ],
            }),
          );
          // Copilot CLI 1.0.129 leaves `reasoning_effort` out of what it reads back.
          const read = {
            providers: [{ provider }],
            models: [{ ...model, capabilities: { supports: { vision: true } } }],
          };
          const client = CopilotClient.prototype;
          const spies = [
            vi.spyOn(client, "start").mockResolvedValue(undefined),
            vi.spyOn(client, "stop").mockResolvedValue(undefined as never),
            vi
              .spyOn(client, "rpc", "get")
              .mockReturnValue({ providers: { config: { read: async () => read } } } as never),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const spy of spies) spy.mockRestore();
            }),
          );

          const copilot = yield* (yield* CopilotSdk).open({
            binaryPath: process.execPath,
            environment: { COPILOT_HOME: home },
            cwd: CWD,
          });
          const [listed] = copilotProviderModels(
            yield* Effect.promise(() => copilot.ownModels()),
            [],
          );
          assert.equal(listed?.slug, "azure/gpt-6-luna");
          const reasoning = listed?.capabilities?.optionDescriptors?.find(
            ({ id }) => id === "reasoningEffort",
          );
          assert.deepEqual(
            reasoning?.type === "select" ? reasoning.options.map(({ id }) => id) : [],
            ["low", "high"],
          );
        }),
      ),
    );
  });
});
