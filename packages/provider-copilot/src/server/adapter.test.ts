import { CopilotClient } from "@microsoft/copilot-sdk";
import { assert, describe, it, vi } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import { ProviderContinuationRequests } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  COPILOT_TEST_LAYER,
  FakeCopilotRuntime,
  makeFakeCopilotAdapter,
  type FakeCopilotSession,
} from "./fakeCopilotSdk.ts";
import { copilotProviderModels } from "./models.ts";
import {
  CopilotSdk,
  copilotEnvironmentProvider,
  copilotInstanceEnvironment,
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
          yield* thread.turn("Run the tests");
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
          assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));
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
          const wake = yield* thread.turn("", {
            createdBy: "agent",
            creationSource: "provider",
            runtimePolicy: { runtimeMode: "full-access" },
          });
          assert.include(harness.assistantText(wake.turn), "two files");
          assert.lengthOf(copilot.sessions, 1);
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

    it.effect("keeps a turn whose error Copilot recovered from", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              session.emit("session.error", { errorType: "query", message: "Overloaded" });
              session.say("Recovered");
              session.idle();
            },
          });
          const { turn, terminal } = yield* thread.turn("Try");
          assert.equal(terminal.status, "completed");
          assert.equal(harness.assistantText(turn), "Recovered");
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
          copilot.session.skills = { review: "REVIEW INSTRUCTIONS" };
          yield* thread.turn("Please $review this");
          yield* thread.turn("Pay $unknown nothing");
          assert.include(sent[1]?.prompt, "REVIEW INSTRUCTIONS");
          assert.equal(sent[1]?.displayPrompt, "Please $review this");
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
          // The runtime's own rules: it knows no saved model by itself and takes a provider once.
          const session = {
            sessionId: "saved-session",
            rpc: {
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
          yield* Effect.promise(() => opened.switchModel("gateway/small", {}));
          assert.equal(current, "gateway/small");
        }),
      ),
    );
  });
});
