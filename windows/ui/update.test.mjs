import { test } from "node:test";
import assert from "node:assert/strict";
import { checkForUpdate, compareVersions } from "./update.js";

const latest = (tagName) => new Response(JSON.stringify({ tag_name: tagName, html_url: "https://example.org/ignored" }));

test("orders versions like the Mac numeric comparator", () => {
  for (const [candidate, current, expected] of [
    ["v2.10.0", "2.9.99", 1],
    ["V2.03", "2.3.0", 0],
    ["2..3", "2.3", 0],
    ["2.3beta.4", "2.3.3", 1],
    ["2.3.9", "2.3.10", -1],
    ["2.beta", "2.0", 0],
    ["2.3١", "2.0", 0],
    ["2.9007199254740993", "2.9007199254740992", 1],
    ["2.9223372036854775808", "2.0", 0],
  ]) {
    assert.equal(compareVersions(candidate, current), expected, `${candidate} vs ${current}`);
  }
});

test("a disabled check makes no request", async () => {
  let requested = false;
  const result = await checkForUpdate("2.3.32", false, () => { requested = true; });
  assert.equal(requested, false);
  assert.equal(result, null);
});

test("the public request uses the GitHub Accept header and reports a newer tag", async () => {
  const result = await checkForUpdate("2.3.32", true, async (url, options) => {
    assert.equal(url, "https://api.github.com/repos/foxion37/kissmark-releases/releases/latest");
    assert.deepEqual(options.headers, { Accept: "application/vnd.github+json" });
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(options.body, undefined);
    return latest("V2.4.0");
  });
  assert.deepEqual(result, { latest: "2.4.0" });
  assert.deepEqual(await checkForUpdate("2.4", true, async () => latest("v2.4.0")), {});
  assert.deepEqual(await checkForUpdate("2.4", true, async () => latest("v2.3.9")), {});
});

test("an unpublished release and failed requests produce quiet status text", async () => {
  assert.deepEqual(await checkForUpdate("2.4", true, async () => new Response(null, { status: 404 })),
    { message: "게시된 버전이 없습니다." });
  for (const request of [
    async () => new Response(null, { status: 403 }),
    async () => { throw new TypeError("network failure"); },
    async () => new Response("not JSON"),
    async () => latest(null),
  ]) {
    assert.deepEqual(await checkForUpdate("2.4", true, request), { message: "업데이트를 확인하지 못했습니다." });
  }
});
