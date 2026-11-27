#!/usr/bin/env node
// relay-status.mjs — append one event to a patch-relay submission's status.json.
//
//   node relay-status.mjs <submission-dir | status.json> show
//   node relay-status.mjs <submission-dir | status.json> <sender|receiver> <state> "<message>" [--by NAME]
//
// The file is append-only: events are never rewritten, and `state` mirrors the
// last event. Both machines may append; each side only writes its own states.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const STATES = {
  sender: ["packaged", "uploaded", "acknowledged", "resend_requested"],
  receiver: ["received", "verified", "tested", "repo_created", "pushed", "applied", "rejected", "needs_human"],
};
const TERMINAL = new Set(["applied", "rejected", "needs_human"]);

function fail(msg, code = 2) {
  console.error(`relay-status: ${msg}`);
  process.exit(code);
}

const argv = process.argv.slice(2);
if (!argv.length || argv[0] === "-h" || argv[0] === "--help") {
  fail(
    'usage: relay-status.mjs <dir | status.json> show\n' +
      '       relay-status.mjs <dir | status.json> <sender|receiver> <state> "<message>" [--by NAME]',
    0,
  );
}

const target = argv[0];
let by = process.env.RELAY_MACHINE || os.hostname() || "unknown";
const rest = [];
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === "--by") {
    by = argv[++i] ?? by;
    continue;
  }
  rest.push(argv[i]);
}

const isFile = target.endsWith(".json");
const file = isFile ? target : path.join(target, "status.json");
const dir = path.dirname(file);
const submissionName = isFile
  ? path.basename(target).replace(/\.status\.json$/, "")
  : path.basename(path.resolve(target));

function readDoc() {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    fail(`cannot parse ${file}: ${err.message}`, 1);
  }
}

function show(doc) {
  if (!doc) fail(`no status file at ${file}`, 1);
  console.log(`state:   ${doc.state}`);
  console.log(`updated: ${doc.updatedAt} by ${doc.updatedBy} (${doc.updatedBySide})`);
  console.log(`events:  ${doc.events.length}`);
  for (const e of doc.events.slice(-5)) {
    console.log(`  - ${e.at}  ${e.state}  [${e.side}/${e.by}]  ${e.message || ""}`);
  }
}

if (!rest.length || rest[0] === "show") {
  show(readDoc());
  process.exit(0);
}

const [side, state, ...messageParts] = rest;
if (!STATES[side]) fail(`unknown side "${side}" (sender|receiver)`);
if (!state) fail("missing <state>");
if (!STATES[side].includes(state)) {
  fail(`side "${side}" cannot write "${state}" (allowed: ${STATES[side].join(", ")})`);
}

const doc = readDoc() ?? {
  protocol: 2,
  submission: submissionName,
  state: null,
  updatedAt: null,
  updatedBy: null,
  updatedBySide: null,
  events: [],
};

const lastTerminal = [...doc.events].reverse().find((e) => TERMINAL.has(e.state))?.state ?? null;
if (lastTerminal) {
  const ack = side === "sender" && (state === "acknowledged" || state === "resend_requested");
  if (!ack) fail(`refusing: submission already ${lastTerminal}; only sender acknowledged/resend_requested may follow`, 1);
}
if (state === "acknowledged" && !lastTerminal) fail("refusing: acknowledged needs an applied/rejected outcome first", 1);
if (state === "resend_requested" && lastTerminal !== "rejected" && lastTerminal !== "needs_human") {
  fail("refusing: resend_requested only follows a rejected/needs_human submission", 1);
}

const now = new Date().toISOString();
doc.protocol = doc.protocol ?? 2;
doc.events.push({ at: now, by, side, state, message: messageParts.join(" ") });
doc.state = state;
doc.updatedAt = now;
doc.updatedBy = by;
doc.updatedBySide = side;

fs.mkdirSync(dir, { recursive: true });
const tmp = `${file}.${process.pid}.tmp`;
fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
fs.renameSync(tmp, file);
console.log(`${state} (${doc.events.length} events) -> ${file}`);
