import type { CopilotEvent } from "./sdk.ts";

export function isCopilotDraft(event: CopilotEvent) {
  const fusion = "fusion" in event.data ? event.data.fusion : undefined;
  if (!fusion || fusion.commitId) return false;
  // Phase-free Single streams ordinary output and never has a commit to replay.
  return (
    fusion.pattern !== "single" || fusion.phaseId !== undefined || fusion.phaseKind !== undefined
  );
}
