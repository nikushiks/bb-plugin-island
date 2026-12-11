import test from "node:test";
import assert from "node:assert/strict";
import { normalizeInteraction, parseDiff, respondToInteraction } from "../lib/interactions.ts";

function harness(payload, origin) {
  const calls = [];
  const row = { id: "approval", threadId: "sample", status: "pending", origin, payload };
  const target = { threadId: row.threadId, interactionId: row.id };
  const actions = { get: async () => row };
  for (const method of ["respond", "resolve", "cancel"]) {
    actions[method] = async (args) => calls.push({ method, ...args });
  }
  const bb = {
    sdk: {
      threads: {
        interactions: actions,
        send: async (args) => calls.push({ method: "send", ...args }),
      },
    },
  };
  return {
    row,
    calls,
    submit: (payload) => respondToInteraction(bb, target.threadId, target.interactionId, payload),
  };
}
test("approval contains only the requested grants and offered decisions", async () => {
  const permissions = { network: null, fileSystem: { read: ["README.md"], write: [] } };
  const h = harness({
    kind: "approval",
    subject: { kind: "permission_grant", toolName: "Read", permissions },
    availableDecisions: ["deny", "allow_once"],
  });
  assert.deepEqual(normalizeInteraction(h.row).options.map((o) => o.id), ["deny", "allow_once"]);
  await assert.rejects(h.submit({ action: "decision", optionId: "allow_for_session" }));
  await h.submit({ action: "decision", optionId: "allow_once" });
  assert.deepEqual(h.calls.map((c) => c.resolution), [{
    decision: "allow_once",
    grantedPermissions: permissions,
  }]);
  h.row.status = "resolved";
  await assert.rejects(h.submit({ action: "decision", optionId: "allow_once" }));
  assert.equal(h.calls.length, 1);
});
test("plan feedback queues without approving, then rejection uses native deny", async () => {
  const h = harness({
    kind: "approval",
    subject: { kind: "plan", plan: "## Plan", planFilePath: null },
    availableDecisions: ["allow_once", "deny"],
  });
  assert.equal(normalizeInteraction(h.row).kind, "plan");
  await h.submit({ action: "feedback", text: "Please explain this step." });
  assert.equal(h.calls[0].mode, "queue-if-active");
  await h.submit({ action: "decision", optionId: "deny" });
  assert.deepEqual(h.calls[1].resolution, { decision: "deny" });
});
test("provider questions and the AskUserQuestion plugin retain native option ids", async () => {
  const questions = [{
    id: "x",
    prompt: "Which one?",
    shortLabel: "Choice",
    multiSelect: false,
    allowFreeText: true,
    options: [{ label: "One", value: "choice-1" }],
  }];
  const answers = { x: { selected: ["choice-1"] } };
  for (const kind of ["user_question", "plugin"]) {
    const h = kind === "plugin"
      ? harness({ kind, data: { questions } }, {
        kind: "plugin",
        pluginId: "ask-user-question",
        rendererId: "ask-user-question",
      })
      : harness({ kind, questions });
    assert.equal(normalizeInteraction(h.row).questions[0].options[0].id, "choice-1");
    await assert.rejects(h.submit({ action: "answers", answers: { x: { selected: ["One"] } } }));
    await h.submit({ action: "answers", answers });
    const [{ method, value, resolution }] = h.calls;
    assert.equal(method, kind === "plugin" ? "respond" : "resolve");
    assert.deepEqual(
      value ?? resolution,
      kind === "plugin" ? { answers } : { kind: "user_answer", answers },
    );
  }
});
test("MCP forms preserve numeric values and unknown renderers remain in BB", async () => {
  const h = harness({
    kind: "provider-codex/mcp-elicitation",
    title: "Form",
    data: {
      kind: "form",
      message: "Count",
      fields: [
        {
          name: "count",
          kind: "integer",
          title: "Count",
          description: null,
          required: true,
          minimum: 1,
          maximum: 4,
        },
      ],
    },
  });
  const answer = (freeText) => ({
    action: "answers",
    answers: { count: { selected: [], freeText } },
  });
  await assert.rejects(h.submit(answer("1.5")));
  await h.submit(answer("3"));
  assert.deepEqual(h.calls[0].value, { action: "accept", content: { count: 3 } });
  h.row.payload.kind = "unknown/custom";
  assert.equal(normalizeInteraction(h.row).kind, "generic");
  await assert.rejects(h.submit(answer("1")));
  assert.equal(h.calls.length, 1);
});
test("unified diff excludes headers and tracks separate hunk offsets", () => {
  const d = parseDiff(
    "--- a/example\n+++ b/example\n@@ -2,2 +3,2 @@\n unchanged\n-old\n+new\n@@ -9 +12 @@\n-last\n+final",
  );
  assert.deepEqual(d.diff.map(({ kind, oldLine, newLine }) => [kind, oldLine, newLine]), [
    ["context", 2, 3],
    ["del", 3, null],
    ["add", null, 4],
    ["del", 9, null],
    ["add", null, 12],
  ]);
  assert.deepEqual([d.added, d.removed], [2, 2]);
});
