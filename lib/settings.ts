import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const shape = {
  nativeEnabled: z.boolean(),
  hideWhenIdle: z.boolean(),
  showMenuBarIcon: z.boolean(),
  showPixelPet: z.boolean(),
  autoExpandAttention: z.boolean(),
  hoverToExpand: z.boolean(),
  hoverToOpenDone: z.boolean(),
  showSubtasks: z.boolean(),
  showContextUsage: z.boolean(),
  muteWhenBBFocused: z.boolean(),
  soundOnApproval: z.boolean(),
  soundOnQuestion: z.boolean(),
  soundOnPlan: z.boolean(),
  soundOnCompleted: z.boolean(),
  soundOnError: z.boolean(),
  glassOpacity: z.number().min(0.25).max(0.95),
  hoverDelayMs: z.number().int().min(80).max(600),
  toastSeconds: z.number().min(0).max(15),
  maxIdleThreads: z.number().int().min(0).max(20),
  soundVolume: z.number().min(0).max(1),
  panelLook: z.enum(["black", "liquidGlass"]),
  screenMode: z.enum(["external", "notch", "cursor", "primary"]),
  soundMode: z.enum(["soft", "retro8bit", "system", "custom", "off"]),
  customSoundDir: z.string().max(4096),
};
// Writes from the helper must name known keys only.
export const remoteApprovalModes = ["off", "away", "always"] as const;
const remoteApproval = z.enum(remoteApprovalModes);
// Reads strip keys left behind by older versions. remoteApproval is deliberately outside `shape`:
// the native helper's settings route (settingsPatch) can never switch the password card on.
export const settingsSchema = z.object({
  ...shape,
  hoverToOpenDone: z.boolean().default(true),
  remoteApproval: remoteApproval.default("off"),
});
export type IslandSettings = z.infer<typeof settingsSchema>;
export const settingsPatch = z.strictObject(shape).partial().refine((v) => Object.keys(v).length > 0);

export function defineSettings(bb: BbPluginApi) {
  return bb.settings.define({
    nativeEnabled: {
      type: "boolean",
      label: "Native enabled",
      default: true,
      experimental_schema: settingsSchema.shape.nativeEnabled,
    },
    hideWhenIdle: {
      type: "boolean",
      label: "Hide when idle",
      default: false,
      experimental_schema: settingsSchema.shape.hideWhenIdle,
    },
    showMenuBarIcon: {
      type: "boolean",
      label: "Show menu bar icon",
      default: true,
      experimental_schema: settingsSchema.shape.showMenuBarIcon,
    },
    showPixelPet: {
      type: "boolean",
      label: "Show pixel companion",
      default: true,
      experimental_schema: settingsSchema.shape.showPixelPet,
    },
    autoExpandAttention: {
      type: "boolean",
      label: "Auto expand attention",
      default: true,
      experimental_schema: settingsSchema.shape.autoExpandAttention,
    },
    hoverToExpand: {
      type: "boolean",
      label: "Hover to expand",
      default: true,
      experimental_schema: settingsSchema.shape.hoverToExpand,
    },
    hoverToOpenDone: {
      type: "boolean",
      label: "Open done on hover",
      default: true,
      experimental_schema: z.boolean(),
    },
    showSubtasks: {
      type: "boolean",
      label: "Show subtasks",
      default: true,
      experimental_schema: settingsSchema.shape.showSubtasks,
    },
    showContextUsage: {
      type: "boolean",
      label: "Show context usage",
      default: true,
      experimental_schema: settingsSchema.shape.showContextUsage,
    },
    muteWhenBBFocused: {
      type: "boolean",
      label: "Mute when BB focused",
      default: false,
      experimental_schema: settingsSchema.shape.muteWhenBBFocused,
    },
    soundOnApproval: {
      type: "boolean",
      label: "Sound on approval",
      default: true,
      experimental_schema: settingsSchema.shape.soundOnApproval,
    },
    soundOnQuestion: {
      type: "boolean",
      label: "Sound on question",
      default: true,
      experimental_schema: settingsSchema.shape.soundOnQuestion,
    },
    soundOnPlan: {
      type: "boolean",
      label: "Sound on plan",
      default: true,
      experimental_schema: settingsSchema.shape.soundOnPlan,
    },
    soundOnCompleted: {
      type: "boolean",
      label: "Sound on completed",
      default: true,
      experimental_schema: settingsSchema.shape.soundOnCompleted,
    },
    soundOnError: {
      type: "boolean",
      label: "Sound on error",
      default: true,
      experimental_schema: settingsSchema.shape.soundOnError,
    },
    glassOpacity: {
      type: "number",
      label: "Glass opacity",
      default: 0.68,
      experimental_schema: settingsSchema.shape.glassOpacity,
    },
    hoverDelayMs: {
      type: "number",
      label: "Hover delay ms",
      default: 180,
      experimental_schema: settingsSchema.shape.hoverDelayMs,
    },
    toastSeconds: {
      type: "number",
      label: "Toast seconds",
      default: 4.5,
      experimental_schema: settingsSchema.shape.toastSeconds,
    },
    maxIdleThreads: {
      type: "number",
      label: "Max idle threads",
      default: 6,
      experimental_schema: settingsSchema.shape.maxIdleThreads,
    },
    soundVolume: {
      type: "number",
      label: "Sound volume",
      default: 0.18,
      experimental_schema: settingsSchema.shape.soundVolume,
    },
    panelLook: {
      type: "select",
      label: "Panel look",
      default: "black",
      options: [...settingsSchema.shape.panelLook.options],
      experimental_schema: settingsSchema.shape.panelLook,
    },
    screenMode: {
      type: "select",
      label: "Screen mode",
      default: "external",
      options: [...settingsSchema.shape.screenMode.options],
      experimental_schema: settingsSchema.shape.screenMode,
    },
    soundMode: {
      type: "select",
      label: "Sound mode",
      default: "soft",
      options: [...settingsSchema.shape.soundMode.options],
      experimental_schema: settingsSchema.shape.soundMode,
    },
    remoteApproval: {
      type: "select",
      label: "Remote Harness Lock approval (password card on the phone)",
      description: "off: notch Touch ID only. away: open a password card in BB web when the screen is locked or the notch card waited 2 minutes. always: open it at once.",
      default: "off",
      options: [...remoteApprovalModes],
      experimental_schema: remoteApproval,
    },
    customSoundDir: {
      type: "string",
      label: "Custom sound dir",
      default: "",
      experimental_schema: settingsSchema.shape.customSoundDir,
    },
  });
}
