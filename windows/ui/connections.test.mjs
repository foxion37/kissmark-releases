import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applySelection, connectionText, installCommand, instanceClient, instanceState, recordProbe, selectionState,
} from "./connections.js";

const claude = { client: "claude-code" };
const codex = { client: "codex" };
const omp = { client: "omp", profile: "work" };

const instance = { id: "instance-a", clientName: "Claude Code", state: "connected" };
const proof = (result = { instance, reason: null }) => {
  const proofs = new Map();
  recordProbe(proofs, instance.id, result, 1000);
  return proofs;
};

test("explicit add and remove keep only client/profile keys across serialization", () => {
  const source = { ...omp, instance: "discovered-session", state: "connected" };
  let entries = applySelection([], source, true);
  entries = applySelection(entries, claude, true);
  assert.deepEqual(applySelection(entries, source, true), entries);
  entries = JSON.parse(JSON.stringify(entries));
  assert.deepEqual(entries, [claude, omp]);
  assert.deepEqual(applySelection(entries, omp, false), [claude]);
  assert.deepEqual(applySelection(entries, codex, false), entries);
  assert.deepEqual(applySelection(entries, { client: "omp" }, true), [claude, { client: "omp" }, omp]);
});

test("MCP instance matching uses client names only", () => {
  assert.equal(instanceClient(instance.clientName), "claude-code");
  assert.equal(instanceClient("claude-code"), "claude-code");
  assert.equal(instanceClient("codex-cli"), "codex");
  assert.equal(instanceClient("oh-my-pi"), "omp");
  assert.equal(instanceClient("codex-mcp-client"), "codex");
  assert.equal(instanceClient("omp-coding-agent"), "omp");
  assert.equal(instanceClient("Claude Code stand-in"), undefined);
  assert.equal(instanceClient("toString"), undefined);
});

test("only a fresh matching successful probe can make an instance connected", () => {
  assert.equal(instanceState(instance, new Map(), 1000), "needsProbe");
  assert.equal(instanceState(instance, proof({ instance: { ...instance, id: "other" }, reason: null }), 1000), "needsProbe");
  assert.equal(instanceState(instance, proof({ instance, reason: "busy" }), 1000), "needsProbe");
  assert.equal(instanceState(instance, proof(), 15_999), "connected");
  assert.equal(instanceState(instance, proof(), 16_000), "needsProbe");
  assert.equal(instanceState({ ...instance, state: "disconnected" }, proof(), 1001), "disconnected");
  assert.equal(instanceState({ ...instance, state: "needsProbe" }, proof(), 1001), "needsProbe");
  const proofs = proof();
  recordProbe(proofs, instance.id, { instance, reason: "timedOut" }, 1500);
  assert.equal(instanceState(instance, proofs, 1500), "needsProbe");
});

test("discovered sessions and installed clients never make a managed row connected", () => {
  assert.equal(selectionState([], { status: "available", sessions: [] }, true, false), "needsSessionCheck");
  assert.equal(selectionState([], { status: "available", sessions: [{ instance: instance.id }] }, true, false), "running");
  assert.equal(selectionState([], { status: "available", sessions: [{ instance: instance.id }] }, false, false), "needsSessionCheck");
  assert.equal(selectionState([], { status: "unsupported", installed: true }, true, false), "unavailable");
  assert.equal(selectionState(["disconnected", "needsProbe"], null, false, true), "needsProbe");
  assert.equal(selectionState(["disconnected"], null, false, false), "disconnected");
  assert.equal(selectionState([], null, false, true), "disconnected");
  assert.equal(selectionState(["needsProbe", "connected"], null, false, false), "connected");
});

test("PowerShell command uses the absolute helper and quotes project paths", () => {
  const helper = String.raw`C:\Program Files\Kissmark\kissmark-mcp.exe`;
  const project = String.raw`C:\팀\O'Brien & $(echo nope) ‘작업’ ‚공유‛`;
  const quotedProject = String.raw`'C:\팀\O''Brien & $(echo nope) ‘‘작업’’ ‚‚공유‛‛'`;
  for (const client of [claude, codex, { client: "omp" }]) {
    const prefix = `& '${helper}' install --client ${client.client} --scope `;
    assert.equal(installCommand(helper, client, "user"), `${prefix}user`);
    assert.equal(installCommand(helper, client, "project", project), `${prefix}project --project ${quotedProject}`);
    assert.equal(installCommand(helper, client, "project"), null);
  }
  assert.equal(installCommand(helper, omp, "user"), `& '${helper}' install --client omp --scope user --profile 'work'`);
  assert.equal(installCommand(helper, omp, "project", project), `& '${helper}' install --client omp --scope project --project ${quotedProject}`);
  assert.equal(installCommand(helper, { client: "omp", profile: "../work" }, "user"), null);
  assert.equal(installCommand("kissmark-mcp.exe", claude, "user"), null);
  assert.equal(installCommand(helper, { client: "toString" }, "user"), null);
  assert.equal(installCommand(helper, claude, "project", String.raw`C:relative`), null);
  const unc = String.raw`\\server\share\Project Folder`;
  assert.equal(installCommand(helper, claude, "project", unc), `& '${helper}' install --client claude-code --scope project --project '${unc}'`);
});

test("names and paths containing markup are inserted through textContent", () => {
  const pieces = ['<img src=x onerror="alert(1)">', String.raw`C:\team\A&B`];
  const element = { set innerHTML(_) { assert.fail("data must be literal text"); } };
  assert.equal(connectionText(element, ...pieces), element);
  assert.equal(element.textContent, pieces.join(" "));
});
