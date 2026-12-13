import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { IslandSnapshot } from "./contract.ts";
import { type IslandSettings, settingsPatch } from "./settings.ts";
import { respondToInteraction } from "./interactions.ts";
import {
  ACTION_GATE_REQUEST_PREFIX,
  HARNESS_REQUEST_PREFIX,
  type HarnessDeps,
  respondToActionGate,
  respondToHarnessLock,
} from "./harness-lock.ts";
import type { Revisions } from "./revisions.ts";

const id = z.string().trim().min(1).max(256);
const exactId = z.string().min(1).max(256).refine((value) => value === value.trim());
const target = z.strictObject({ threadId: id });
const query = z.strictObject({
  afterRevision: z.coerce.number().int().nonnegative().default(0),
  timeoutMs: z.coerce.number().int().min(0).max(30000).default(20000),
});
type Handler = Parameters<BbPluginApi["http"]["route"]>[2];
interface Services {
  snapshot: () => IslandSnapshot;
  seen: (transport: string, revision: number | null) => void;
  revision: Revisions;
  save: (change: Partial<IslandSettings>) => Promise<unknown>;
  reconcile: () => void;
  harnessLock?: HarnessDeps;
}

async function readBody(request: Request) {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    throw new Error("JSON required");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Body required");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "", bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 128 * 1024) {
        await reader.cancel();
        throw new Error("Request too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    reader.releaseLock();
  }
}

export function registerHttp(bb: BbPluginApi, s: Services) {
  const route = (method: string, path: string, handler: Handler) =>
    bb.http.route(method, path, (c) => {
      const url = new URL(c.req.url);
      const peer = c.env?.incoming?.socket?.remoteAddress;
      if (
        url.hostname !== "127.0.0.1" ||
        (peer && !["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(peer)) ||
        c.req.header("forwarded") || c.req.header("x-forwarded-for") ||
        url.searchParams.has("token") || !c.req.header("x-bb-plugin-token")
      ) return c.json({ error: "Local authenticated client required" }, 403);
      return handler(c);
    }, { auth: "token" });
  const seen = (transport: string, raw: string | undefined) => {
    const applied = Number(raw);
    s.seen(transport, Number.isSafeInteger(applied) && applied > 0 ? applied : null);
  };
  route("GET", "/snapshot", (c) => {
    seen("snapshot", c.req.header("x-island-applied-revision"));
    return Response.json(s.snapshot(), { headers: { "Cache-Control": "no-store" } });
  });
  route("GET", "/events", (c) => {
    seen("events", c.req.header("x-island-applied-revision"));
    return s.revision.stream(c.req.raw.signal);
  });
  route("GET", "/wait", async (c) => {
    const q = query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "Invalid wait parameters" }, 400);
    seen("wait", c.req.header("x-island-applied-revision"));
    const revision = await s.revision.wait(
      q.data.afterRevision,
      q.data.timeoutMs,
      c.req.raw.signal,
    );
    return Response.json({ revision }, { headers: { "Cache-Control": "no-store" } });
  });
  function action<T>(
    name: string,
    schema: z.ZodType<T>,
    run: (value: T) => Promise<unknown>,
    refresh = false,
  ) {
    route("POST", "/actions/" + name, async (c) => {
      let raw: unknown;
      try {
        raw = await readBody(c.req.raw);
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const result = schema.safeParse(raw);
      if (!result.success) return c.json({ error: "Invalid " + name + " parameters" }, 400);
      try {
        await run(result.data);
      } catch (error) {
        if (error instanceof z.ZodError) {
          return c.json({ error: "Invalid interaction response" }, 400);
        }
        return c.json({
          error: "BB could not complete " + name + ". Check the current thread or try again.",
        }, 409);
      }
      if (refresh) s.reconcile();
      return c.json({ ok: true });
    });
  }
  action("open", target, (args) => bb.sdk.threads.open({ ...args, file: null }));
  action("stop", target, (args) => bb.sdk.threads.stop(args), true);
  action("archive", target, (args) => bb.sdk.threads.archive(args), true);
  action("mark-read", target, (args) => bb.sdk.threads.markRead(args), true);
  action(
    "retry",
    target.extend({ turnRequestId: id.optional() }),
    (args) => bb.sdk.threads.retry(args),
    true,
  );
  action(
    "reply",
    target.extend({ text: z.string().min(1).max(16000).trim().min(1) }),
    ({ threadId, text }) =>
      bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", text, mentions: [] }],
      }),
    true,
  );
  action(
    "respond",
    z.strictObject({ threadId: exactId, interactionId: exactId, payload: z.json() }),
    ({ threadId, interactionId, payload }) =>
      interactionId.startsWith(HARNESS_REQUEST_PREFIX)
        ? respondToHarnessLock(threadId, interactionId, payload, s.harnessLock)
        : interactionId.startsWith(ACTION_GATE_REQUEST_PREFIX)
        ? respondToActionGate(threadId, interactionId, payload, s.harnessLock)
        : respondToInteraction(bb, threadId, interactionId, payload),
    true,
  );
  action("settings", settingsPatch, s.save);
}
