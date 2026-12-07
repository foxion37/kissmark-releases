import assert from "node:assert/strict";
import test from "node:test";
import { dispatchExternalOpen } from "./ipc.js";

const request = { ticket: "42", path: "C:\\notes\\incoming.md" };

test("a cancelled document transition declines the pending external open", async () => {
  const replies = [];
  await dispatchExternalOpen(async () => {}, assert.fail, {
    take: async () => request,
    finish: async (ticket, accept) => replies.push({ ticket, accept }),
  });
  assert.deepEqual(replies, [{ ticket: "42", accept: false }]);
});

test("an approved external open uses only the native ticket and returns its Document", async () => {
  const pending = new Map([[request.ticket, { path: request.path, text: "# Incoming" }]]);
  const ipc = {
    take: async () => request,
    finish: async (ticket, accept) => {
      const file = pending.get(ticket);
      pending.delete(ticket);
      return accept ? file : null;
    },
  };
  let shown;
  await dispatchExternalOpen(async (path, load) => {
    assert.equal(path, request.path);
    shown = await load("C:\\notes\\unauthorized.md");
  }, assert.fail, ipc);
  assert.deepEqual(shown, { path: request.path, text: "# Incoming" });
});

test("a wake event without a pending ticket never opens a file", async () => {
  await dispatchExternalOpen(assert.fail, assert.fail, { take: async () => null, finish: assert.fail });
});

test("external review attaches only after the requested document is shown", async () => {
  const events = [];
  const file = { path: request.path, text: "# Incoming" };
  await dispatchExternalOpen(async (path, load) => {
    assert.equal(path, request.path);
    assert.equal(await load(), file);
    events.push("shown");
  }, async (path, commit) => { events.push(path); await commit(2, file.text); }, {
    take: async () => ({ ...request, open: true, hasPoints: true }),
    finish: async (_ticket, accept) => {
      events.push(accept ? "granted" : "cleanup");
      return accept ? file : null;
    },
    commit: async (...args) => events.push(args),
  });
  assert.deepEqual(events, ["granted", "shown", request.path, ["42", 2, file.text], "cleanup"]);
});

test("external review never attaches on a cancelled open and adding never opens a document", async () => {
  const dispatch = (open, attach, options) => dispatchExternalOpen(open, attach, {
    take: async () => ({ ...request, hasPoints: true, ...options }),
    finish: async (_ticket, accept) => assert.equal(accept, false),
  });
  await dispatch(async () => {}, assert.fail, { open: true });
  await dispatch(assert.fail, async (path) => assert.equal(path, request.path), { open: false });
});
