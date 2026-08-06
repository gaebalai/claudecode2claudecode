#!/usr/bin/env node
/**
 * End-to-end test: two real MCP client<->server pairs, exactly the way Claude
 * Code launches this server, talking to each other through the mailbox.
 *
 * Run:  node test/e2e.mjs
 * Uses an isolated C2C_DIR under the OS temp dir; touches nothing in $HOME.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "dist", "index.js");
const C2C_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-e2e-"));

let pass = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function openSession(id, role) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, C2C_DIR, C2C_ID: id, C2C_ROLE: role, C2C_DESC: `test session ${id}` },
    stderr: "pipe",
  });
  const client = new Client({ name: `test-${id}`, version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

const call = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return r.content.map((c) => c.text ?? "").join("\n");
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rawPost(port, payload, token) {
  return new Promise((resolve) => {
    const headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) };
    if (token) headers["x-c2c-token"] = token;
    const req = http.request(
      { hostname: "127.0.0.1", port, path: "/notify", method: "POST", headers, timeout: 2000 },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    req.on("error", () => resolve(0));
    req.on("timeout", () => { req.destroy(); resolve(0); });
    req.end(payload);
  });
}

const registry = () => JSON.parse(fs.readFileSync(path.join(C2C_DIR, "registry.json"), "utf-8"));

async function main() {
  console.log(`C2C_DIR = ${C2C_DIR}\n`);

  // ---- 1. auto-register from env ------------------------------------------
  console.log("1. auto-register + discovery");
  const alpha = await openSession("alpha", "master");
  const beta = await openSession("beta", "analyst");
  await sleep(300);

  const peersA = await call(alpha, "list_peers");
  check("both sessions registered", peersA.includes("alpha") && peersA.includes("beta"), peersA);
  check("both report ONLINE (live health check)", (peersA.match(/ONLINE/g) || []).length === 2, peersA);
  check("self identified", peersA.includes("You are: alpha"), peersA.split("\n")[0]);

  const reg = registry();
  check("registry carries per-session token", typeof reg.beta.token === "string" && reg.beta.token.length >= 32);
  check("registry carries distinct ports", reg.alpha.webhookPort !== reg.beta.webhookPort);

  // ---- 2. permissions on a shared box -------------------------------------
  console.log("\n2. filesystem permissions (multi-user box)");
  const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8);
  check("base dir 700", mode(C2C_DIR) === "700", mode(C2C_DIR));
  check("registry 600", mode(path.join(C2C_DIR, "registry.json")) === "600", mode(path.join(C2C_DIR, "registry.json")));
  check("inbox/new 700", mode(path.join(C2C_DIR, "projects", "beta", "inbox", "new")) === "700");

  // ---- 3. webhook auth ------------------------------------------------------
  console.log("\n3. webhook authentication");
  const fake = JSON.stringify({ messageId: "x", from: "attacker", subject: "spoofed", timestamp: "now" });
  check("unauthenticated /notify rejected", (await rawPost(reg.beta.webhookPort, fake)) === 401);
  check("wrong token rejected", (await rawPost(reg.beta.webhookPort, fake, "deadbeef".repeat(6))) === 401);
  check("correct token accepted", (await rawPost(reg.beta.webhookPort, fake, reg.beta.token)) === 200);

  // ---- 4. real-time push: watch is already blocked when send lands ---------
  console.log("\n4. push wakes a blocked watch");
  const watching = call(beta, "watch", { timeoutSeconds: 30 });
  await sleep(500);
  const t0 = Date.now();
  const sendOut = await call(alpha, "send", {
    to: "beta",
    subject: "AOI count check",
    body: "How many AOIs survived QC in the v16 rerun?",
  });
  check("send reports live delivery", sendOut.includes("delivered + woke their watch"), sendOut);

  const got = await watching;
  const elapsed = Date.now() - t0;
  check("watch returned the message", got.includes("AOI count check") && got.includes("v16 rerun"));
  check("watch returned fast (<3s)", elapsed < 3000, `${elapsed}ms`);
  check("message fenced as untrusted", got.includes("BEGIN UNTRUSTED PEER CONTENT"));
  check("watch marked it read", got.includes("(marked read)"));
  const threadId = /Thread:\s+(\S+)/.exec(got)?.[1];
  check("threadId exposed for replies", Boolean(threadId), got.slice(0, 200));

  // ---- 5. reply on the same thread ----------------------------------------
  console.log("\n5. threaded reply + non-destructive inbox");
  await call(beta, "send", { to: "alpha", subject: "re: AOI count", body: "114 AOIs, unchanged.", threadId });
  await sleep(300);
  const peek1 = await call(alpha, "inbox");
  check("inbox shows the reply", peek1.includes("114 AOIs"));
  const peek2 = await call(alpha, "inbox");
  check("inbox is non-destructive (peek twice)", peek2.includes("114 AOIs"));

  const msgId = /--- message (\S+)/.exec(peek1)?.[1];
  await call(alpha, "ack", { messageId: msgId });
  const peek3 = await call(alpha, "inbox");
  check("ack clears it from unread", peek3.includes("Inbox empty"), peek3);
  const hist = await call(alpha, "history", { threadId });
  check("history recovers it by thread", hist.includes("114 AOIs"));

  // ---- 6. broadcast --------------------------------------------------------
  console.log("\n6. broadcast");
  const gamma = await openSession("gamma", "figure_editor");
  await sleep(300);
  const bc = await call(alpha, "send", { to: "*", subject: "ANNOUNCE", body: "v16 palette rule changed." });
  check("broadcast hit both peers", bc.includes("beta:") && bc.includes("gamma:"), bc);
  check("broadcast excluded sender", !/^- alpha:/m.test(bc), bc);
  check("gamma received it", (await call(gamma, "inbox")).includes("palette rule changed"));

  // ---- 7. offline delivery + filesystem fallback (the upstream defect) -----
  console.log("\n7. offline recipient, then recovery without any push");
  await gamma.close();
  await sleep(600);
  const regAfterClose = registry();
  check("dead session marked offline in registry", !regAfterClose.gamma.webhookPort, JSON.stringify(regAfterClose.gamma));

  const offlineSend = await call(alpha, "send", {
    to: "gamma",
    subject: "while you were out",
    body: "Rerun fig4 panel B when you are back.",
  });
  check("send to offline peer queues instead of failing", offlineSend.includes("queued"), offlineSend);

  const gamma2 = await openSession("gamma", "figure_editor");
  await sleep(300);
  // No push can possibly reach this process: the message predates it. Upstream
  // watch would block for the full timeout here.
  const t1 = Date.now();
  const recovered = await call(gamma2, "watch", { timeoutSeconds: 20 });
  const elapsed2 = Date.now() - t1;
  check("restarted session finds queued mail", recovered.includes("Rerun fig4 panel B"), recovered.slice(0, 300));
  check("...without waiting out the timeout", elapsed2 < 4000, `${elapsed2}ms`);

  // ---- 8. guards -----------------------------------------------------------
  console.log("\n8. guards");
  const unknown = await call(alpha, "send", { to: "nobody-here", subject: "x", body: "y" });
  check("unknown recipient reported, not silently dropped", unknown.includes("NOT REGISTERED"), unknown);
  const huge = await call(alpha, "send", { to: "beta", subject: "big", body: "x".repeat(70000) });
  check("oversized body refused", huge.includes("Refused"), huge.slice(0, 120));
  await call(beta, "watch", { timeoutSeconds: 1 }); // drain the step-6 broadcast first
  const t2 = Date.now();
  const timedOut = await call(beta, "watch", { timeoutSeconds: 3 });
  check("empty watch times out cleanly", timedOut.includes("No messages"), timedOut.slice(0, 120));
  check("...after actually waiting the full timeout", Date.now() - t2 >= 2900, `${Date.now() - t2}ms`);

  const pruned = await call(alpha, "list_peers", { pruneOffline: true });
  check("list_peers runs with prune", pruned.includes("You are: alpha"));

  // ---- 9. mail for a session that has never existed -----------------------
  console.log("\n9. leaving mail for a session that is not up yet");
  const noBox = await call(alpha, "send", { to: "future-session", subject: "welcome", body: "read 4_docs/x.md" });
  check("unregistered id refused by default", noBox.includes("NOT REGISTERED"), noBox);

  const madeBox = await call(alpha, "send", {
    to: "future-session",
    subject: "welcome",
    body: "read 4_docs/x.md",
    createMailbox: true,
  });
  check("createMailbox queues it", madeBox.includes("NEW mailbox"), madeBox);

  const roster = await call(alpha, "list_peers");
  check("orphan mailbox is visible in list_peers", roster.includes("future-session") && roster.includes("never registered"), roster);

  const future = await openSession("future-session", "late");
  await sleep(300);
  const delivered = await call(future, "watch", { timeoutSeconds: 10 });
  check("mail is delivered on first registration", delivered.includes("read 4_docs/x.md"), delivered.slice(0, 200));
  await future.close();

  await alpha.close();
  await beta.close();
  await gamma2.close();

  console.log(`\n${pass} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log("FAILURES:\n" + failures.map((f) => "  - " + f).join("\n"));
    process.exitCode = 1;
  } else {
    fs.rmSync(C2C_DIR, { recursive: true, force: true });
  }
}

main().then(
  () => setTimeout(() => process.exit(process.exitCode ?? 0), 200),
  (err) => {
    console.error("test harness error:", err);
    process.exit(2);
  }
);
