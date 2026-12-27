import type { CopilotEvent, CopilotEventOf } from "./sdk.ts";

export function isCopilotDraft(event: CopilotEvent) {
  const fusion = "fusion" in event.data ? event.data.fusion : undefined;
  if (!fusion || fusion.commitId) return false;
  // Phase-free Single streams ordinary output and never has a commit to replay.
  return (
    fusion.pattern !== "single" || fusion.phaseId !== undefined || fusion.phaseKind !== undefined
  );
}

function concreteModel(id: string | null | undefined) {
  const model = id?.trim();
  return model && !/^(auto|fusion|hydrafusion(-max)?)$/iu.test(model) ? model : undefined;
}

export function makeCopilotRouting() {
  let choice: string | undefined;
  let answer: CopilotEventOf<"assistant.message">["data"] | undefined;
  let completion: CopilotEventOf<"session.fusion_completed">["data"] | undefined;
  const reviewers = new Map<string, Set<string>>();
  const calls = new Map<string, string>();

  function observe(event: CopilotEvent) {
    switch (event.type) {
      case "session.auto_mode_resolved":
        choice = concreteModel(event.data.chosenModel);
        break;
      case "assistant.message":
        if (event.data.content.trim() && !isCopilotDraft(event)) answer = event.data;
        break;
      case "assistant.usage": {
        const { apiCallId, model, fusion } = event.data;
        if (apiCallId && !fusion) calls.set(apiCallId, model);
        break;
      }
      case "assistant.fusion_phase_completed": {
        const { fusionId, phaseKind, status, model } = event.data;
        if (status !== "succeeded" || (phaseKind !== "judge" && phaseKind !== "critic")) break;
        const id = concreteModel(model);
        if (id) reviewers.set(fusionId, (reviewers.get(fusionId) ?? new Set<string>()).add(id));
        break;
      }
      case "session.fusion_completed":
        if (event.data.outcome === "completed" || event.data.outcome === "degraded") {
          completion = event.data;
        }
        break;
    }
  }

  function resolve(name: (id: string) => string) {
    if (!answer) return;
    const { fusion, apiCallId } = answer;
    const completed = fusion?.commitId
      ? completion?.fusionId === fusion.fusionId && completion.commitId === fusion.commitId
      : completion?.pattern === "single" &&
        completion.finalSourcePhaseId === null &&
        (!fusion || completion.fusionId === fusion.fusionId);
    const matched = completed ? completion : undefined;
    const fusionId = fusion?.fusionId ?? matched?.fusionId;
    const isConcrete = (id: string | undefined) =>
      id !== undefined &&
      id !== fusion?.syntheticModel?.trim() &&
      id !== matched?.syntheticModel?.trim();
    const model = [
      matched?.finalSourceModel,
      fusion?.sourceModel,
      answer.model,
      !fusion && apiCallId ? calls.get(apiCallId) : undefined,
      fusionId === undefined ? choice : undefined,
    ]
      .map(concreteModel)
      .find(isConcrete);
    if (!model) return;
    const reviewedBy = fusionId
      ? [...(reviewers.get(fusionId) ?? [])].filter(isConcrete).map(name)
      : [];
    const source = fusionId ? "Copilot Fusion" : "Copilot";
    const review = reviewedBy.length ? ` Reviewed by ${reviewedBy.join(", ")}.` : "";
    return { id: answer.messageId, model, message: `${source} selected ${name(model)}.${review}` };
  }

  return { observe, resolve };
}
