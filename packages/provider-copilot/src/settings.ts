// Shared with the client settings form; keep schema code browser-safe.
import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const CopilotSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("copilot").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        providerSettingsForm: { placeholder: "copilot", clearWhenEmpty: "omit" },
      }),
    ),
    systemPromptOverride: Schema.optionalKey(TrimmedString).pipe(
      Schema.annotateKey({
        title: "System prompt",
        description: "Set instructions for this instance and override Copilot's default style.",
        providerSettingsForm: { control: "textarea", placeholder: "Optional" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "systemPromptOverride"],
  },
);
export type CopilotSettings = typeof CopilotSettings.Type;
