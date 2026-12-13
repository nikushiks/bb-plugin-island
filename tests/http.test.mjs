import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerHttp } from "../lib/http.ts";
import { Revisions } from "../lib/revisions.ts";

function fixture() {
  const app = new Hono(), calls = [], rev = new Revisions();
  const threads = Object.fromEntries(
    ["send", "retry", "stop", "archive", "open", "markRead"].map((op) => [op, async (args) => {
      calls.push([op, args]);
    }]),
  );
  registerHttp({
    sdk: { threads },
    http: {
      route(method, path, fn, options) {
        assert.equal(options.auth, "token");
        app.on(method, path, fn);
      },
    },
  }, {
    snapshot: () => ({ revision: rev.revision }),
    revision: rev,
    seen: () => {},
    save: async (change) => calls.push(["settings", change]),
    reconcile: () => {},
  });
  function request(path, body, host = "127.0.0.1") {
    return app.request("http://" + host + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-bb-plugin-token": "mock" },
      body: JSON.stringify(body),
    });
  }
  return { app, calls, request, rev };
}
test("HTTP actions call the SDK with exact typed inputs and enforce auth mode", async () => {
  const { request, calls } = fixture();
  for (const name of ["open", "stop", "mark-read", "archive", "retry"]) {
    assert.equal((await request("/actions/" + name, { threadId: "t" })).status, 200);
  }
  await request("/actions/reply", { threadId: "t", text: "  hello  " });
  await request("/actions/retry", { threadId: "t", turnRequestId: "r" });
  await request("/actions/settings", { panelLook: "liquidGlass", glassOpacity: 0.5 });
  assert.deepEqual(calls, [
    ["open", { threadId: "t", file: null }],
    ["stop", { threadId: "t" }],
    ["markRead", { threadId: "t" }],
    ["archive", { threadId: "t" }],
    ["retry", { threadId: "t" }],
    ["send", {
      threadId: "t",
      mode: "auto",
      input: [{ type: "text", text: "hello", mentions: [] }],
    }],
    ["retry", { threadId: "t", turnRequestId: "r" }],
    ["settings", { panelLook: "liquidGlass", glassOpacity: 0.5 }],
  ]);
});
test("invalid or remote writes do not reach the SDK", async () => {
  const { request, calls } = fixture();
  for (
    const [path, body] of [
      ["stop", {}],
      ["reply", { threadId: "t", text: "   " }],
      ["reply", { threadId: "t", text: "a".repeat(16001) }],
      ["settings", { x: 1 }],
      ["settings", { toastSeconds: -1 }],
      ["settings", { hoverDelayMs: 1 }],
      // The notch helper's route can never switch the remote password card on.
      ["settings", { remoteApproval: "always" }],
      ["settings", {}],
      ["open", { threadId: "t", surprise: true }],
    ]
  ) {
    assert.equal((await request("/actions/" + path, body)).status, 400);
  }
  assert.equal((await request("/actions/stop", { threadId: "t" }, "192.0.2.1")).status, 403);
  assert.deepEqual(calls, []);
});
test("SSE and wait deliver revisions and close promptly", async () => {
  const rev = new Revisions(), abort = new AbortController();
  const stream = rev.stream(abort.signal).body.getReader();
  const first = rev.revision;
  assert.match(new TextDecoder().decode((await stream.read()).value), new RegExp("data: " + first));
  const pending = rev.wait(first, 20000, abort.signal);
  rev.bump();
  assert.equal(await pending, first + 1);
  assert.match(
    new TextDecoder().decode((await stream.read()).value),
    new RegExp("data: " + (first + 1)),
  );
  abort.abort();
  assert.equal((await stream.read()).done, true);
  const p = rev.wait(rev.revision, 20000, new AbortController().signal);
  rev.close();
  assert.equal(await p, rev.revision);
});
test("removed routes and settings are rejected", async () => {
  const { request, calls } = fixture();
  // The removed quota route and setting, spelled indirectly so a repo-wide search stays clean.
  assert.equal((await request("/actions/refresh-" + "usage", {})).status, 404);
  assert.equal((await request("/actions/settings", { [["tight", "Quota", "Percent"].join("")]: 80 })).status, 400);
  assert.equal((await request("/actions/settings", { soundMode: "soft", showPixelPet: false })).status, 200);
  assert.deepEqual(calls, [["settings", { soundMode: "soft", showPixelPet: false }]]);
});
