import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { BUILD_GOOGLE_CLIENT, EXPORT_CHOICES, EXPORT_SCRIPTS, FILTER_NAMES, googlePollStep, replyError } from "./export.js";

test("the shell loads the export library in the order export.html lists it", () => {
  const html = readFileSync(new URL("../../Kissmark/Resources/Export/export.html", import.meta.url), "utf8");
  const listed = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  assert.deepEqual(EXPORT_SCRIPTS, listed);
});

test("the dialog offers every file format and both cloud destinations, each with a save filter where it saves a file", () => {
  assert.deepEqual(EXPORT_CHOICES.map((c) => c.id), ["pdf", "docx", "pptx", "hwpx", "googleDrive", "notion"]);
  for (const id of ["docx", "pptx", "hwpx"]) assert.ok(FILTER_NAMES[id]);
  assert.ok(EXPORT_CHOICES.every((c) => typeof c.label() === "string" && c.label()));
  assert.equal(BUILD_GOOGLE_CLIENT.secret, "", "no client secret is committed");
});

test("the device sign-in poll waits, slows down, finishes or fails", () => {
  const r = (status, body) => ({ status, body: JSON.stringify(body) });
  assert.deepEqual(googlePollStep(r(428, { error: "authorization_pending" }), 5), { wait: 5 });
  assert.deepEqual(googlePollStep(r(403, { error: "slow_down" }), 5), { wait: 10 });
  assert.deepEqual(googlePollStep(r(200, { signed_in: true }), 5), { done: true });
  assert.ok(googlePollStep(r(200, {}), 5).error);
  assert.ok(googlePollStep(r(403, { error: "access_denied" }), 5).error);
  assert.ok(googlePollStep(r(400, { error: "expired_token" }), 5).error);
  assert.ok(googlePollStep({ status: 500, body: "oops" }, 5).error);
});

test("failed replies read as a reason", () => {
  assert.match(replyError({ status: 401, body: "" }), /토큰|token/i);
  assert.match(replyError({ status: 400, body: JSON.stringify({ message: "body.children should be defined" }) }), /body\.children/);
});
