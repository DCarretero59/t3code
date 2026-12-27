import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ScheduledTaskError,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";

import { recordServerClock } from "../clock.ts";
import { parseScheduleCommand, scheduleComposerPrompt } from "./composerSchedule.ts";
import {
  canStartFreshSession,
  compactionBlocksSteering,
  composerRunsDraftLocally,
  resolveFreshSessionCommand,
} from "./composerDispatch.ts";

it("blocks steering for explicit compaction, and for automatic compaction unless the provider takes steers then", () => {
  const during = (
    text: string | undefined,
    attachments: ReadonlyArray<unknown> = [],
    steersDuringCompaction = true,
  ) =>
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: true,
      steersDuringCompaction,
      run: { userMessageId: "user" },
      messages: [
        ...(text === undefined ? [] : [{ id: "user", text, attachments }]),
        { id: "later", text: "/compact" },
      ],
    });

  for (const text of ["/compact", "  /COMPACT  ", "/compact keep the debugging notes"]) {
    expect(during(text)).toBe(true);
  }
  for (const text of ["Read the code", "/compactify", "please /compact", undefined]) {
    expect(during(text)).toBe(false);
  }
  expect(during("/compact", [{}])).toBe(false);
  expect(during("Read the code", [], false)).toBe(true);

  expect(
    compactionBlocksSteering({
      compactCommandIsActive: true,
      compactionRunning: false,
      steersDuringCompaction: true,
      run: undefined,
      messages: undefined,
    }),
  ).toBe(true);
  expect(
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: false,
      steersDuringCompaction: false,
      run: { userMessageId: "user" },
      messages: [{ id: "user", text: "/compact" }],
    }),
  ).toBe(false);
});

it("can start fresh before a fork sends its first message", () => {
  const fork = {
    latestRun: null,
    forkedFrom: { type: "run", threadId: ThreadId.make("parent"), runId: RunId.make("first") },
  } as const;
  expect(canStartFreshSession(fork, true)).toBe(true);
  expect(canStartFreshSession(fork, false)).toBe(false);
  expect(canStartFreshSession({ latestRun: null, forkedFrom: null }, true)).toBe(false);
});

it("treats only the commands the composer runs itself as local", () => {
  const none = {
    driver: undefined,
    requestPending: false,
    scheduling: false,
    holdsOnlyText: true,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
    fork: false,
  };
  const all = {
    ...none,
    scheduling: true,
    sideChat: true,
    usageLimits: true,
    codexFeedback: true,
    freshSession: true,
    fork: true,
  };
  for (const text of ["/btw why?", "/usage-limits", "/feedback slow", "/clear", "/fork"]) {
    expect(composerRunsDraftLocally({ ...all, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...none, text })).toBe(false);
  }
  const restart = {
    ...all,
    driver: ProviderDriverKind.make("githubCopilot"),
    text: "/restart fresh",
  };
  expect(composerRunsDraftLocally(restart)).toBe(true);
  const interrupted = { ...restart, requestPending: true };
  expect(composerRunsDraftLocally(interrupted)).toBe(true);
  expect(resolveFreshSessionCommand(interrupted)).toBe("blocked");
  expect(resolveFreshSessionCommand({ ...interrupted, freshSession: false })).toBeNull();
  expect(resolveFreshSessionCommand({ ...interrupted, text: "/clear" })).toBeNull();
  expect(resolveFreshSessionCommand({ ...interrupted, text: "deny" })).toBeNull();
  expect(resolveFreshSessionCommand(restart)).toBe("arm");
  expect(
    resolveFreshSessionCommand(restart, () => ({
      approvals: [
        {
          requestId: RuntimeRequestId.make("late"),
          requestKind: "command",
          createdAt: "2026-09-05T00:00:00.000Z",
          responseCapability: "live",
        },
      ],
      userInputs: [],
    })),
  ).toBe("blocked");
  expect(composerRunsDraftLocally({ ...restart, text: " /Restart  FRESH " })).toBe(true);
  expect(
    composerRunsDraftLocally({ ...restart, driver: ProviderDriverKind.make("acpRegistry") }),
  ).toBe(false);
  expect(composerRunsDraftLocally({ ...restart, holdsOnlyText: false })).toBe(false);
  expect(composerRunsDraftLocally({ ...restart, freshSession: false })).toBe(false);
  for (const text of [
    "/restart",
    "\n/restart fresh",
    "/restart fresh\r\n",
    "/restart\nfresh",
    "/restart fresh and explain",
    "Explain /restart fresh",
  ]) {
    expect(composerRunsDraftLocally({ ...restart, text, commandText: text.trim() })).toBe(false);
  }
  expect(composerRunsDraftLocally({ ...all, text: "fix the bug" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/clear" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/side why?" })).toBe(true);
});

it("reserves Copilot scheduling drafts locally even when malformed or carrying attachments", () => {
  const draft = {
    requestPending: false,
    scheduling: true,
    driver: ProviderDriverKind.make("githubCopilot"),
    holdsOnlyText: false,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
    fork: false,
  };
  for (const text of ["/after", "/every now", " /LOOP 5m status"]) {
    expect(composerRunsDraftLocally({ ...draft, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...draft, text, scheduling: false })).toBe(false);
    expect(
      composerRunsDraftLocally({ ...draft, text, driver: ProviderDriverKind.make("claudeAgent") }),
    ).toBe(false);
  }
  for (const text of ["please /after 5m check", "/afterwards", "/loop.md", "/skill:every"]) {
    expect(composerRunsDraftLocally({ ...draft, text })).toBe(false);
  }
});

it("converts whole durations to T3 schedules without parsing the prompt as time", () => {
  const now = Date.parse("2026-12-31T23:59:30Z");
  expect(parseScheduleCommand(" /after 45s report\nin 5m ", now)).toEqual({
    prompt: "report\nin 5m",
    schedule: { type: "once", runAt: "2027-01-01T00:00:15.000Z" },
  });
  for (const [duration, everyMs] of [
    ["60s", 60_000],
    ["1m", 60_000],
    ["2h", 7_200_000],
    ["1D", 86_400_000],
  ]) {
    for (const command of ["every", "loop"]) {
      expect(parseScheduleCommand(`/${command} ${duration} check`, now)).toEqual({
        prompt: "check",
        schedule: { type: "interval", everyMs },
      });
    }
  }
  for (const text of [
    "/after",
    "/after 1m  ",
    "/after 0s check",
    "/after -2h check",
    "/after 1.5m check",
    "/every 59s check",
    "/loop 1s check",
    "/after 1y check",
    "/after 4000000d check",
    "/loop 88888888888888888888888888888888d check",
    "/every 5m /after 1h recurse",
  ])
    expect(parseScheduleCommand(text, now), text).toBeNull();
});

it("uses the host clock for /after and rejects duplicate saves across composer mounts", async () => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("slow-phone");
  const instanceId = ProviderInstanceId.make("work-copilot");
  const config = Atom.make({
    providers: [{ instanceId, driver: "githubCopilot" }],
    environment: { capabilities: { oneTimeSchedules: true } },
  } as unknown as ServerConfig);
  const received: ScheduledTaskUpsertInput[] = [];
  const release = Promise.withResolvers<void>();
  const server: Parameters<typeof scheduleComposerPrompt>[1] = {
    configValueAtom: () => config,
    upsertScheduledTask: {
      label: "save task",
      permissionAtom: () => Atom.make(true),
      requiredScopes: () => [],
      run: (_, { input }) => {
        received.push(input);
        return Effect.promise(() => release.promise).pipe(
          Effect.andThen(Effect.fail(new ScheduledTaskError({ message: "Save rejected" }))),
        );
      },
    },
  };
  const submit = (connected = true) =>
    scheduleComposerPrompt(
      registry,
      server,
      {
        text: "/after 30s test",
        connected,
        holdsOnlyText: true,
        creationSource: "mobile",
        thread: {
          environmentId,
          id: ThreadId.make("existing"),
          projectId: ProjectId.make("project"),
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "approval-required",
          interactionMode: "default",
        },
      },
      mSource,
    );
  vi.useFakeTimers({ toFake: ["Date"], now: 0 });
  recordServerClock(environmentId, { serverTimeMs: 60_000, requestedAtMs: 0, receivedAtMs: 0 });
  try {
    expect((await submit(false)).saved).toBe(false);
    expect(received).toHaveLength(0);
    const first = submit();
    const second = submit();
    release.resolve();
    await Promise.all([first, second]);
    expect(received).toHaveLength(1);
    expect(received[0]?.schedule).toEqual({ type: "once", runAt: "1970-01-01T00:01:30.000Z" });
    await submit();
    expect(received).toHaveLength(2);
  } finally {
    recordServerClock(environmentId, {
      serverTimeMs: undefined,
      requestedAtMs: 0,
      receivedAtMs: 0,
    });
    vi.useRealTimers();
    registry.dispose();
  }
});
