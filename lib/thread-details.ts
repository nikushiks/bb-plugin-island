import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { normalizeInteraction, type Pending } from "./interactions.ts";

type Threads = BbPluginApi["sdk"]["threads"];
export type Listed = Awaited<ReturnType<Threads["list"]>>[number];
type Timeline = Awaited<ReturnType<Threads["timeline"]>>;
type Page = Extract<Timeline, { rows: unknown[] }>;
type Row = Page["rows"][number];
export const snippet = (s: string | null | undefined, limit = 210) =>
  (s ?? "").trim().replace(/\s+/g, " ").slice(0, limit);

export type ActivityKind = "working" | "exploring" | "idle";
const exploringTool =
  /^(read|view|cat|search|grep|glob|find|list|ls|inspect|fetch|web|browse|think|thinking|reason|reasoning|plan|explore|lookup|query|todo)/i;
const exploringCommand =
  /^(rg|grep|ag|find|fd|ls|tree|cat|bat|head|tail|less|wc|stat|file|which|pwd|git (status|log|diff|show|blame|branch))\b/;
const exploringWork = new Set<string>([
  "file-read",
  "image-view",
  "plan-steps",
  "search",
  "web-fetch",
  "web-search",
]);
// Read-only tools and lookups read as exploring; edits, writes and other commands read as work.
export function activityKindOf(row: Row | undefined): ActivityKind {
  if (!row || row.kind !== "work") return "exploring";
  if (row.workKind === "file-change") return "working";
  if (row.workKind === "command") {
    return exploringCommand.test(row.command.trim().replace(/^(sudo|env|cd [^&;]+(&&|;))\s*/, ""))
      ? "exploring"
      : "working";
  }
  if (row.workKind === "tool") {
    const name = (row.toolName ?? "").replace(/^mcp__\w+__/, "").replace(/[_-]+/g, " ").trim();
    return exploringTool.test(name) ? "exploring" : "working";
  }
  return exploringWork.has(row.workKind) ? "exploring" : "working";
}
const providerNames: [RegExp, string][] = [
  [/claude/, "Claude"],
  [/codex/, "Codex"],
  [/gemini/, "Gemini"],
  [/antigravity|(^|\W)agy(\W|$)/, "Agy"],
  [/opencode/, "OpenCode"],
  [/cursor/, "Cursor"],
  [/(^|\W)acp(\W|$)/, "ACP"],
  [/^(provider-)?pi(\W|$)/, "Pi"],
];
// Short display names for provider ids such as provider-claude-code or antigravity-account-pool.
export function providerName(id: string) {
  const raw = (id ?? "").toLowerCase().trim();
  if (!raw) return "";
  for (const [pattern, name] of providerNames) if (pattern.test(raw)) return name;
  const word = raw.replace(/^provider-/, "").split(/[-_./\s]+/)[0] ?? "";
  return word ? word[0].toUpperCase() + word.slice(1, 12) : "";
}

function flatten(rows: Row[]): Row[] {
  return rows.flatMap((row) => row.kind === "turn" ? flatten(row.children ?? []) : [row]);
}
function workLine(row: Extract<Row, { kind: "work" }>) {
  if (row.workKind === "command") return snippet(row.command);
  if (row.workKind === "tool") {
    const target = row.toolArgs?.file_path ?? row.toolArgs?.path ?? row.toolArgs?.cmd ??
      row.toolArgs?.command;
    return snippet(
      [row.toolName, typeof target === "string" ? target : ""].filter(Boolean).join(" · "),
    );
  }
  if (row.workKind === "file-change") return snippet("Editing · " + row.change.path);
  return snippet(
    ("presentation" in row && (row.presentation?.title || row.presentation?.detail)) ||
      row.workKind.replaceAll("_", " "),
  );
}
export interface Detail {
  model: string;
  reasoningLevel: string;
  lastUserPrompt: string;
  activityLine: string;
  activityKind: ActivityKind;
  lastAssistantPreview: string;
  errorMessage: string;
  requestId: string | null;
  contextUsage: { usedTokens: number; limit: number; fillPercent: number } | null;
  backgroundTaskCount: number;
  backgroundTaskLabels: string[];
}
export const blankDetail = (): Detail => ({
  model: "",
  reasoningLevel: "",
  lastUserPrompt: "",
  activityLine: "",
  activityKind: "exploring",
  lastAssistantPreview: "",
  errorMessage: "",
  requestId: null,
  contextUsage: null,
  backgroundTaskCount: 0,
  backgroundTaskLabels: [],
});
export async function readDetails(
  api: Threads,
  row: Listed,
  pending: Pending[],
  context: boolean,
  signal: AbortSignal,
) {
  const args = { threadId: row.id, signal };
  // Deferred content keeps large tool outputs out of normal polls. File approvals need their diff.
  const needsDiff = pending.some((p) =>
    p.payload.kind === "approval" && p.payload.subject.kind === "file_change"
  );
  const page = await api.timeline({
    ...args,
    segmentLimit: "3",
    includeNestedRows: "true",
    deferContent: needsDiff ? "false" : "true",
  });
  const details = blankDetail();
  const rows = flatten(page.rows).sort((a, b) => b.sourceSeqEnd - a.sourceSeqEnd);
  const lastWork = rows.find((r) => r.kind === "work");
  if (lastWork?.kind === "work") details.activityLine = workLine(lastWork);
  details.activityKind = activityKindOf(lastWork);
  for (const r of rows) {
    if (r.kind === "conversation" && r.role === "assistant" && !details.lastAssistantPreview) {
      details.lastAssistantPreview = snippet(r.text);
    }
    if (r.kind === "system" && r.systemKind === "error" && !details.errorMessage) {
      details.errorMessage = snippet(r.title);
    }
  }
  const [request] = await api.events.list({
    ...args,
    types: ["client/turn/requested"],
    order: "desc",
    limit: "1",
  });
  if (request?.type === "client/turn/requested") {
    details.requestId = request.data.requestId;
    details.model = request.data.execution.model;
    details.reasoningLevel = request.data.execution.reasoningLevel;
    details.lastUserPrompt = snippet(
      request.data.input.flatMap((part) =>
        part.type === "text" && part.visibility !== "agent-only" ? [part.text] : []
      ).join(" "),
    );
  }
  if (context) {
    const usage = (await api.context(args).catch(() => null))?.usage;
    if (usage && usage.modelContextWindow > 0) {
      details.contextUsage = {
        usedTokens: usage.usedTokens,
        limit: usage.modelContextWindow,
        fillPercent: Math.min(100, Math.round(100 * usage.usedTokens / usage.modelContextWindow)),
      };
    }
  }
  if (
    row.status === "active" || row.activity.activeBackgroundAgentCount ||
    row.activity.activeBackgroundCommandCount
  ) {
    const result = await api.experimental_backgroundTasks?.list(args).catch(() => null);
    details.backgroundTaskCount = result?.backgroundTasks.length ??
      (row.activity.activeBackgroundAgentCount + row.activity.activeBackgroundCommandCount);
    details.backgroundTaskLabels = result?.backgroundTasks.slice(0, 5).map((t) =>
      snippet(t.description || t.taskType, 90)
    ) ?? [];
  }
  const interactions = pending.map((p) => {
    const s = p.payload.kind === "approval" ? p.payload.subject : undefined;
    // BB emits one timeline row per path, with the underlying itemId exposed as callId.
    const changes = s?.kind === "file_change"
      ? rows.flatMap((r) =>
        r.kind === "work" && r.workKind === "file-change" && r.callId === s.itemId &&
          r.turnId === p.turnId
          ? [r.change]
          : []
      )
      : [];
    return normalizeInteraction(p, changes);
  });
  return { details, interactions };
}
