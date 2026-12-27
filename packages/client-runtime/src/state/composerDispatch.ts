import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { isForkComposerCommand, parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import { msg } from "gt-i18n";

import { providerClients } from "../providerClients.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isScheduleCommand } from "./composerSchedule.ts";
import type { PendingThreadRequests } from "./threadRequests.ts";
import { parseCodexFeedbackCommand } from "./threadFeedback.ts";

export { isScheduleCommand, scheduleComposerPrompt } from "./composerSchedule.ts";

export const FORK_UNAVAILABLE = msg("Cannot fork from the last response.");

/** History can load after navigation or another edit. Only consume the original command. */
export type ForkLatest = (consumeCommand: () => boolean) => Promise<void>;

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;

export function resolveComposerDispatchMode(input: {
  readonly running: boolean;
  readonly alternateModifier: boolean;
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  /** False while the active turn cannot take steering input, such as an explicit /compact. */
  readonly canSteer?: boolean;
}): ComposerDispatchMode {
  if (!input.running) return "auto";
  if (input.canSteer === false) return "queue";
  const defaultAction = input.activeTurnDefault ?? "steer";
  if (input.alternateModifier) return defaultAction === "queue" ? "steer" : "queue";
  return defaultAction;
}

// Automatic compaction takes steers only where the provider says a steer leaves it running.
export function compactionBlocksSteering(input: {
  readonly compactCommandIsActive: boolean;
  readonly compactionRunning: boolean;
  readonly steersDuringCompaction: boolean;
  readonly run: { readonly userMessageId: string } | undefined;
  readonly messages:
    | ReadonlyArray<{
        readonly id: string;
        readonly text: string;
        readonly attachments?: ReadonlyArray<unknown>;
      }>
    | undefined;
}): boolean {
  if (input.compactCommandIsActive) return true;
  if (!input.compactionRunning) return false;
  if (!input.steersDuringCompaction) return true;
  if (input.run === undefined) return false;
  const message = input.messages?.find((message) => message.id === input.run?.userMessageId);
  return (
    (message?.attachments?.length ?? 0) === 0 &&
    /^\/compact(?:\s|$)/i.test(message?.text.trim() ?? "")
  );
}

export function alternateComposerDispatchAction(
  activeTurnDefault?: ActiveTurnComposerAction,
): ActiveTurnComposerAction {
  return resolveComposerDispatchMode({
    running: true,
    alternateModifier: true,
    ...(activeTurnDefault === undefined ? {} : { activeTurnDefault }),
  }) as ActiveTurnComposerAction;
}

export function canStartFreshSession(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "forkedFrom"> | null,
  supported: boolean | undefined,
  hasHistory = thread?.latestRun != null,
): boolean {
  return supported === true && (hasHistory || thread?.forkedFrom != null);
}

interface FreshSessionDraft {
  readonly text: string;
  /** The text a send reads commands from, when it strips more than `text`. */
  readonly commandText?: string;
  readonly driver: ProviderDriverKind | undefined;
  readonly holdsOnlyText: boolean;
  readonly freshSession: boolean;
  readonly requestPending: boolean;
}

export function resolveFreshSessionCommand(
  input: FreshSessionDraft,
  readPendingRequests?: () => PendingThreadRequests | null,
): "arm" | "blocked" | null {
  if (!input.holdsOnlyText || !input.freshSession) return null;
  if (providerClients.get(input.driver)?.isFreshSessionCommand?.(input.text)) {
    // A request can arrive between rendering the composer and sending a held draft.
    const pending = readPendingRequests?.();
    return input.requestPending || pending?.approvals.length || pending?.userInputs.length
      ? "blocked"
      : "arm";
  }
  return !input.requestPending && /^\/clear$/i.test((input.commandText ?? input.text).trim())
    ? "arm"
    : null;
}

/** The composer runs these drafts itself, so they never queue for or steer a running turn. */
export function composerRunsDraftLocally(
  input: FreshSessionDraft & {
    readonly sideChat: boolean;
    readonly usageLimits: boolean;
    readonly codexFeedback: boolean;
    readonly scheduling: boolean;
    readonly fork: boolean;
  },
): boolean {
  if (input.sideChat && parseSideChatCommand(input.text) !== null) return true;
  if (input.scheduling && isScheduleCommand(input.text, input.driver)) return true;
  if (!input.holdsOnlyText) return false;
  const commandText = input.commandText ?? input.text;
  return (
    (input.usageLimits && isUsageLimitsCommand(input.text)) ||
    (input.codexFeedback && parseCodexFeedbackCommand(commandText) !== null) ||
    (input.fork && isForkComposerCommand(commandText)) ||
    resolveFreshSessionCommand(input) !== null
  );
}
