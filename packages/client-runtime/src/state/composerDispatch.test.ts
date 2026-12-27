import { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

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
    holdsOnlyText: true,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
    fork: false,
  };
  const all = {
    ...none,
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
