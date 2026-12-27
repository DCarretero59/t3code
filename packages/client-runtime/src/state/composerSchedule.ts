import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import { truncate } from "@t3tools/shared/String";
import * as DateTime from "effect/DateTime";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";

import { toServerClock } from "../clock.ts";
import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import {
  atomCommandFailureMessage,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
} from "./runtime.ts";

const command = /^\/(after|every|loop)(?=\s|$)/iu;
const units = new Map([
  ["s", 1_000],
  ["m", 60_000],
  ["h", 3_600_000],
  ["d", 86_400_000],
]);

export function isScheduleCommand(text: string, driver: string | undefined) {
  return driver === "githubCopilot" && command.test(text.trimStart());
}

export function parseScheduleCommand(text: string, now: number) {
  const source = text.trim();
  const prefix = command.exec(source);
  if (!prefix) return null;
  const args = /^(\d+)([smhd])\s+(\S[\s\S]*)$/iu.exec(source.slice(prefix[0].length).trimStart());
  if (!args) return null;
  const [, amount, unit, prompt] = args;
  const scale = units.get(unit?.toLowerCase() ?? "");
  if (!scale || !prompt || command.test(prompt)) return null;
  const delay = Number(amount) * scale;
  const at = now + delay;
  if (!Number.isSafeInteger(at) || delay <= 0 || at >= Date.UTC(10000, 0, 1)) return null;
  if (prefix[0].toLowerCase() === "/after") {
    return {
      prompt,
      schedule: { type: "once", runAt: DateTime.formatIso(DateTime.makeUnsafe(at)) },
    } as const;
  }
  if (delay < MIN_SCHEDULED_TASK_INTERVAL_MS) return null;
  return { prompt, schedule: { type: "interval", everyMs: delay } } as const;
}

type ScheduleThread = Pick<
  EnvironmentThreadShell,
  | "providerInstanceId"
  | "environmentId"
  | "projectId"
  | "id"
  | "modelSelection"
  | "runtimeMode"
  | "interactionMode"
>;

// The composer can remount while its draft is still visible and the save is in flight.
const savingThreads = new Set<string>();

export async function scheduleComposerPrompt(
  registry: AtomRegistry.AtomRegistry,
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "upsertScheduledTask" | "configValueAtom"
  >,
  draft: {
    readonly text: string;
    readonly thread: ScheduleThread | null;
    readonly holdsOnlyText: boolean;
    readonly connected: boolean;
    readonly creationSource: "web" | "mobile";
  },
  resolve: M,
) {
  const { thread } = draft;
  if (!thread || !draft.holdsOnlyText) {
    return {
      saved: false,
      message: resolve(msg("Schedule a text-only prompt in an existing thread.")),
    };
  }
  if (!draft.connected) {
    return { saved: false, message: resolve(msg("Reconnect to the environment and try again.")) };
  }
  const { environmentId } = thread;
  const now = toServerClock(environmentId, DateTime.toEpochMillis(DateTime.nowUnsafe()));
  const parsed = parseScheduleCommand(draft.text, now);
  if (!parsed) {
    return {
      saved: false,
      message: resolve(
        msg(
          "Use /after 30s prompt, /every 5m prompt or /loop 1h prompt. Repeats need at least one minute.",
        ),
      ),
    };
  }
  const config = registry.get(server.configValueAtom(environmentId));
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === thread.providerInstanceId,
  );
  if (provider?.driver !== "githubCopilot") {
    return {
      saved: false,
      message: resolve(msg`Start a ${{ provider: "GitHub Copilot" }} thread first`),
    };
  }
  if (parsed.schedule.type === "once" && !config?.environment.capabilities.oneTimeSchedules) {
    return {
      saved: false,
      message: resolve(msg("Update the server to schedule a one-time task.")),
    };
  }
  if (!registry.get(server.upsertScheduledTask.permissionAtom(environmentId))) {
    return { saved: false, message: resolve(msg("You don't have permission to schedule tasks.")) };
  }
  const input: ScheduledTaskUpsertInput = {
    ...parsed,
    title: truncate(parsed.prompt.replace(/\s+/gu, " ")),
    enabled: true,
    projectId: thread.projectId,
    threadId: thread.id,
    threadMode: "continue",
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    creationSource: draft.creationSource,
  };
  const key = scopedThreadKey(scopeThreadRef(environmentId, thread.id));
  if (savingThreads.has(key)) return { saved: false, message: resolve(msg("Saving…")) };
  savingThreads.add(key);
  const result = await runAtomCommand(
    registry,
    server.upsertScheduledTask,
    { environmentId, input },
    { reportFailure: false },
  ).finally(() => {
    savingThreads.delete(key);
  });
  if (result._tag === "Failure") {
    return {
      saved: false,
      message: isAtomCommandOutcomeUnknown(result)
        ? resolve(
            msg(
              "Check Settings → Scheduled tasks before trying again. The task may have been saved.",
            ),
          )
        : atomCommandFailureMessage(result, resolve),
    };
  }
  return {
    saved: true,
    message: resolve(msg("Task scheduled. Manage it in Settings → Scheduled tasks.")),
  };
}
