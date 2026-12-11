import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

type Threads = BbPluginApi["sdk"]["threads"];
export type Pending = Awaited<ReturnType<Threads["interactions"]["get"]>>;
type Option = { id: string; label: string; description: string };
export type Question = {
  id: string;
  prompt: string;
  header: string;
  multiSelect: boolean;
  required: boolean;
  allowOther: boolean;
  options: Option[];
};
type DiffLine = {
  kind: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  text: string;
};
export interface IslandInteraction {
  id: string;
  rawKind: string;
  subjectKind?: string;
  kind: "approval" | "plan" | "question" | "generic";
  title: string;
  subtitle: string;
  toolName: string;
  plan: string;
  options: Option[];
  questions: Question[];
  diff: DiffLine[];
  added: number;
  removed: number;
  canCancel: boolean;
  canFeedback: boolean;
  previewTruncated: boolean;
}
export function parseDiff(source: string) {
  const diff: DiffLine[] = [];
  let previewTruncated = source.length > 512_000;
  let before = 0, after = 0, added = 0, removed = 0, inHunk = false;
  for (const line of source.slice(0, 512_000).split(/\r?\n/)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (line.startsWith("diff --git ")) inHunk = false;
    if (!inHunk || !["-", "+", " "].includes(line[0])) continue;
    const kind = line[0] === "-" ? "del" : line[0] === "+" ? "add" : "context";
    if (kind === "del") removed++;
    if (kind === "add") added++;
    const oldLine = kind === "add" ? null : before++;
    const newLine = kind === "del" ? null : after++;
    if (diff.length >= 400 || line.length > 1201) previewTruncated = true;
    if (diff.length < 400) diff.push({ kind, oldLine, newLine, text: line.slice(1, 1201) });
  }
  return { diff, added, removed, previewTruncated };
}
const questionData = z.object({
  questions: z.array(z.object({
    id: z.string(),
    prompt: z.string(),
    shortLabel: z.string().optional(),
    multiSelect: z.boolean(),
    allowFreeText: z.boolean(),
    required: z.boolean().default(true),
    options: z.array(
      z.object({ value: z.string(), label: z.string(), description: z.string().optional() }),
    ).optional(),
  })).min(1),
});
const mcpForm = z.object({
  kind: z.literal("form"),
  message: z.string(),
  fields: z.array(z.object({
    name: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    required: z.boolean(),
    kind: z.enum(["boolean", "number", "integer", "string", "enum", "multi_enum"]),
    options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
    minimum: z.number().nullable().optional(),
    maximum: z.number().nullable().optional(),
    minLength: z.number().nullable().optional(),
    maxLength: z.number().nullable().optional(),
    minItems: z.number().nullable().optional(),
    maxItems: z.number().nullable().optional(),
    format: z.string().nullable().optional(),
  })),
});
const mcpKinds = new Set([
  "provider-codex/mcp-elicitation",
  "provider-claude-code/mcp-elicitation",
]);
function mcp(row: Pending) {
  const p = row.payload;
  if (!mcpKinds.has(p.kind) || !("data" in p)) return null;
  return mcpForm.safeParse(p.data).data ?? null;
}
function askPlugin(row: Pending) {
  return row.origin?.kind === "plugin" && row.origin.pluginId === "ask-user-question" &&
    row.origin.rendererId === "ask-user-question" && row.payload.kind === "plugin";
}
const labels = { allow_once: "Allow", deny: "Deny", allow_for_session: "Allow for session" };
type FileChange = {
  diff: string | null;
  path: string;
  diffStats?: { added: number; removed: number };
};
export function normalizeInteraction(row: Pending, files: FileChange[] = []): IslandInteraction {
  const p = row.payload;
  const card: IslandInteraction = {
    id: row.id,
    rawKind: p.kind,
    kind: "generic",
    title: "title" in p ? p.title : "Open in BB",
    subtitle: "",
    toolName: "",
    plan: "",
    options: [],
    questions: [],
    diff: [],
    added: 0,
    removed: 0,
    canCancel: false,
    canFeedback: false,
    previewTruncated: false,
  };
  if (p.kind === "approval") {
    const s = p.subject, plan = s.kind === "plan";
    card.kind = plan ? "plan" : "approval";
    card.subjectKind = s.kind;
    card.title = plan ? "Plan review" : "Permission requested";
    card.canFeedback = plan;
    card.options = p.availableDecisions.map((id) => ({
      id,
      label: plan && id === "allow_once"
        ? "Approve"
        : plan && id === "deny"
        ? "Reject"
        : labels[id],
      description: "",
    }));
    switch (s.kind) {
      case "plan":
        card.previewTruncated = Buffer.byteLength(s.plan) > 32768;
        card.plan = Buffer.from(s.plan).subarray(0, 32768).toString("utf8").replace(/\uFFFD$/, "");
        card.subtitle = s.planFilePath ?? "";
        break;
      case "command":
        card.toolName = "Run command";
        card.subtitle = s.command;
        break;
      case "file_change":
        card.toolName = files.length > 1 ? "Edit files" : "Edit file";
        card.subtitle = files.map((f) => f.path).join("\n") || s.writeScope || "";
        card.previewTruncated = files.length === 0;
        for (const file of files) {
          const part = parseDiff(card.diff.length >= 400 ? "" : file.diff ?? "");
          const added = file.diffStats?.added ?? part.added,
            removed = file.diffStats?.removed ?? part.removed;
          card.added += added;
          card.removed += removed;
          if (files.length > 1 && card.diff.length < 400) {
            card.diff.push({
              kind: "context",
              oldLine: null,
              newLine: null,
              text: file.path.slice(0, 1200),
            });
          }
          const capacity = 400 - card.diff.length;
          card.previewTruncated ||= part.previewTruncated || !file.diff ||
            file.path.length > 1200 ||
            part.diff.length > capacity || part.added < added || part.removed < removed;
          card.diff.push(...part.diff.slice(0, capacity));
        }
        break;
      case "permission_grant": {
        card.toolName = s.toolName ?? "Grant permissions";
        const fs = s.permissions.fileSystem;
        card.subtitle = [
          fs?.read.length ? "Read: " + fs.read.join(", ") : "",
          fs?.write.length ? "Write: " + fs.write.join(", ") : "",
          s.permissions.network?.enabled ? "Network access" : "",
        ].filter(Boolean).join("\n");
        break;
      }
      case "tool_use":
        card.toolName = s.tool;
        card.subtitle = s.presentation.detail ?? s.presentation.title ?? "";
        break;
    }
    card.previewTruncated ||= card.subtitle.length > 16384;
    card.subtitle = (card.subtitle || p.reason || "").slice(0, 16384);
  } else if (p.kind === "user_question" || (askPlugin(row) && p.kind === "plugin")) {
    const data = questionData.safeParse(p.kind === "user_question" ? p : p.data);
    if (!data.success) return card;
    card.kind = "question";
    card.title = "Question";
    card.canCancel = askPlugin(row);
    card.questions = data.data.questions.map((q) => ({
      id: q.id,
      prompt: q.prompt,
      header: q.shortLabel ?? "",
      multiSelect: q.multiSelect,
      allowOther: q.allowFreeText,
      required: q.required,
      options: (q.options ?? []).map((o) => ({
        id: o.value,
        label: o.label,
        description: o.description ?? "",
      })),
    }));
  } else {
    const form = mcp(row);
    if (!form) return card;
    card.kind = "question";
    card.title = form.message;
    card.canCancel = true;
    card.questions = form.fields.map((f) => ({
      id: f.name,
      prompt: f.description || f.title,
      header: f.title,
      required: f.required,
      multiSelect: f.kind === "multi_enum",
      allowOther: ["integer", "string", "number"].includes(f.kind),
      options: f.kind === "boolean"
        ? [{ id: "true", label: "Yes", description: "" }, {
          id: "false",
          label: "No",
          description: "",
        }]
        : (f.options ?? []).map((o) => ({ id: o.value, label: o.label, description: "" })),
    }));
  }
  return card;
}

const answer = z.strictObject({
  selected: z.array(z.string().max(8192)).max(128),
  freeText: z.string().trim().min(1).max(16000).optional(),
});
export const responsePayload = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("decision"),
    optionId: z.enum(["allow_once", "allow_for_session", "deny"]),
  }),
  z.strictObject({ action: z.literal("answers"), answers: z.record(z.string(), answer) }),
  z.strictObject({ action: z.literal("cancel") }),
  z.strictObject({ action: z.literal("feedback"), text: z.string().trim().min(1).max(16000) }),
]);
type Answers = Record<string, z.infer<typeof answer>>;
function validate(questions: Question[], answers: Answers) {
  if (Object.keys(answers).some((id) => !questions.some((q) => q.id === id))) {
    throw Error("Unknown question.");
  }
  for (const q of questions) {
    const a = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined;
    const selected = a?.selected ?? [];
    if (q.required && !selected.length && !a?.freeText) {
      throw Error("A required question is unanswered.");
    }
    if (!q.multiSelect && selected.length + Number(Boolean(a?.freeText)) > 1) {
      throw Error("Choose one answer.");
    }
    if (
      new Set(selected).size !== selected.length ||
      selected.some((id) => !q.options.some((o) => o.id === id))
    ) {
      throw Error("Invalid answer option.");
    }
    if (a?.freeText && !q.allowOther) throw Error("This question requires an option.");
  }
}
function formValues(form: NonNullable<ReturnType<typeof mcp>>, answers: Answers) {
  const values: [string, string | string[] | number | boolean][] = [];
  function bounds(n: number, min?: number | null, max?: number | null) {
    if ((min != null && n < min) || (max != null && n > max)) {
      throw Error("Answer outside allowed range.");
    }
  }
  for (const f of form.fields) {
    const a = Object.hasOwn(answers, f.name) ? answers[f.name] : undefined;
    if (!a?.freeText && !a?.selected.length) continue;
    let v: string | number | boolean | string[] = a.freeText || a.selected[0];
    if (f.kind === "multi_enum") {
      v = a.selected;
      bounds(v.length, f.minItems, f.maxItems);
    }
    if (f.kind === "integer" || f.kind === "number") {
      v = Number(v);
      if (!Number.isFinite(v) || (f.kind === "integer" && !Number.isSafeInteger(v))) {
        throw Error("Enter a valid number.");
      }
      bounds(v, f.minimum, f.maximum);
    }
    if (f.kind === "boolean") v = v === "true";
    if (f.kind === "string" && typeof v === "string") bounds(v.length, f.minLength, f.maxLength);
    values.push([f.name, v]);
  }
  return Object.fromEntries(values);
}
export async function respondToInteraction(
  bb: BbPluginApi,
  threadId: string,
  interactionId: string,
  input: unknown,
) {
  const payload = responsePayload.parse(input);
  const api = bb.sdk.threads.interactions, target = { threadId, interactionId };
  const row = await api.get(target);
  if (row.status !== "pending" || row.threadId !== threadId || row.id !== interactionId) {
    throw Error("Interaction is no longer pending.");
  }
  const card = normalizeInteraction(row), p = row.payload;
  if (payload.action === "decision" && p.kind === "approval") {
    const decision = payload.optionId;
    if (!p.availableDecisions.includes(decision)) throw Error("Decision is unavailable.");
    const s = p.subject;
    const grantedPermissions = s.kind === "permission_grant"
      ? {
        fileSystem: s.permissions.fileSystem,
        network: s.permissions.network?.enabled ? { enabled: true } : null,
      }
      : decision === "allow_for_session" && "sessionGrant" in s
      ? s.sessionGrant
      : null;
    await api.resolve({
      ...target,
      resolution: decision === "deny" ? { decision } : { decision, grantedPermissions },
    });
  } else if (payload.action === "feedback" && card.canFeedback) {
    await bb.sdk.threads.send({
      threadId,
      mode: "queue-if-active",
      input: [{ type: "text", text: payload.text, mentions: [] }],
    });
  } else if (payload.action === "cancel" && card.canCancel) {
    if (askPlugin(row)) await api.cancel(target);
    else await api.respond({ ...target, value: { action: "cancel" } });
  } else if (payload.action === "answers" && card.kind === "question") {
    const answers = payload.answers;
    validate(card.questions, answers);
    if (p.kind === "user_question") {
      await api.resolve({ ...target, resolution: { kind: "user_answer", answers } });
    } else if (askPlugin(row)) await api.respond({ ...target, value: { answers } });
    else {
      const form = mcp(row);
      if (!form) throw Error("Open this form in BB.");
      await api.respond({
        ...target,
        value: { action: "accept", content: formValues(form, answers) },
      });
    }
  } else throw Error("Action unavailable for this interaction.");
}
