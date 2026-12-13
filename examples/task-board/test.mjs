// Small offline test for the task board, plus an optional live check.
//
//   node test.mjs          offline unit checks with a mocked RPC
//   node test.mjs --live   also reads the live SICEscrow contract on Base
//                          mainnet (read-only) and prints tasks 1 to 4
//
// No dependencies. Requires Node 18+ for the live mode fetch.

import assert from "node:assert/strict";
import {
  CONTRACT_ADDRESS,
  STATUS_NAMES,
  decodeString,
  decodeTask,
  demoBoard,
  fetchBoard,
  filterTasks,
  formatRelative,
  formatUsdc,
  formatUtc,
  sortTasks,
  statusName,
} from "./app.js";

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}
async function checkAsync(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// --- formatting ------------------------------------------------------------
check("formatUsdc is exact at 6 decimals", () => {
  assert.equal(formatUsdc(0n), "0");
  assert.equal(formatUsdc(15000000n), "15");
  assert.equal(formatUsdc(14925000n), "14.925");
  assert.equal(formatUsdc(1n), "0.000001");
  assert.equal(formatUsdc(1234567890n), "1,234.56789");
});

check("status names match the contract enum order", () => {
  assert.deepEqual(STATUS_NAMES, [
    "None", "Open", "Assigned", "Submitted", "Disputed",
    "Accepted", "Refunded", "Resolved", "Cancelled",
  ]);
  assert.equal(statusName(1), "Open");
  assert.equal(statusName(5), "Accepted");
  assert.equal(statusName(99), "Unknown (99)");
});

check("deadline UTC and relative labels", () => {
  const ts = Date.UTC(2026, 11, 19, 15, 33, 28) / 1000;
  assert.equal(formatUtc(ts), "2026-12-19 15:33 UTC");
  assert.equal(formatRelative(ts, (ts - 3 * 86400) * 1000), "in 3 days");
  assert.equal(formatRelative(ts, (ts + 2 * 3600) * 1000), "2 hours ago");
  assert.equal(formatRelative(ts, (ts - 90) * 1000), "in 2 minutes");
});

// --- ABI decoding ------------------------------------------------------------
function word(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}
function addressWord(address) {
  return "0".repeat(24) + address.slice(2);
}
function taskHex({ status = 1, amount = 15000000n, worker = "0x0000000000000000000000000000000000000000" } = {}) {
  return "0x" + [
    addressWord("0xbfca846b085c94c490488d036735ce903da2faaa"),
    addressWord(worker),
    word(amount),
    word(1797694408), // deadline
    word(1796484849), // postedAt
    word(0), // submittedAt
    word(50), // feeBpsSnapshot
    word(status),
    "7e08fd58cf857a7b1fc89d92146bd1f5c4d1fe10ea0d7c8a04ff6a91c47d661a",
    "0".repeat(64),
    "0".repeat(64),
  ].join("");
}

check("decodeTask reads all 11 getTask fields", () => {
  const task = decodeTask(7, taskHex({ status: 2, worker: "0x93be7f04de2fd79379f910f598d13e16e5d8e867" }));
  assert.equal(task.id, 7);
  assert.equal(task.poster, "0xbfca846b085c94c490488d036735ce903da2faaa");
  assert.equal(task.worker, "0x93be7f04de2fd79379f910f598d13e16e5d8e867");
  assert.equal(task.amountRaw, 15000000n);
  assert.equal(formatUsdc(task.amountRaw), "15");
  assert.equal(task.deadline, 1797694408);
  assert.equal(task.feeBps, 50);
  assert.equal(task.status, "Assigned");
  assert.equal(task.specHash, "0x7e08fd58cf857a7b1fc89d92146bd1f5c4d1fe10ea0d7c8a04ff6a91c47d661a");
});

check("decodeString reads VERSION()", () => {
  const hex = "0x" + word(32) + word(15) +
    Buffer.from("SICEscrow-0.3.0").toString("hex").padEnd(64, "0");
  assert.equal(decodeString(hex), "SICEscrow-0.3.0");
});

check("filter and sort keep open tasks first and visible", () => {
  const board = demoBoard();
  assert.equal(filterTasks(board.tasks, { status: "Open" }).length, 2);
  assert.equal(filterTasks(board.tasks, { query: "93be" }).length, 1);
  const sorted = sortTasks(board.tasks, "active");
  assert.equal(sorted[0].status, "Open");
  assert.equal(sorted.at(-1).status, "Accepted");
});

// --- mocked RPC: batching, 429 backoff, endpoint fallback -------------------
function mockResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}
function batchReply(payload, resultsBySelector) {
  return payload.map((call) => {
    const selector = call.params[0].data.slice(0, 10);
    const result = resultsBySelector[selector];
    return { jsonrpc: "2.0", id: call.id, result };
  });
}
const VERSION_HEX = "0x" + word(32) + word(15) +
  Buffer.from("SICEscrow-0.3.0").toString("hex").padEnd(64, "0");

await checkAsync("fetchBoard batches calls and falls back after a 429", async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    const payload = JSON.parse(options.body);
    seen.push({ url, batchSize: Array.isArray(payload) ? payload.length : 1 });
    if (url.includes("rate-limited")) {
      return mockResponse({}, { ok: false, status: 429 });
    }
    const results = batchReply(payload, {
      "0xffa1ad74": VERSION_HEX, // VERSION()
      "0xfdc3d8d7": "0x" + word(3), // nextTaskId() -> tasks 1 and 2
      "0xf9168231": "0x" + word(15000000), // totalEscrowed()
      "0x1d65e77e": taskHex({ status: 1 }), // getTask(id)
    });
    return mockResponse(results);
  };
  const board = await fetchBoard({
    rpcUrls: ["https://rate-limited.example", "https://good.example"],
    fetchImpl,
    sleepImpl: async () => {},
  });
  assert.equal(board.version, "SICEscrow-0.3.0");
  assert.equal(board.nextTaskId, 3);
  assert.equal(board.tasks.length, 2);
  assert.equal(board.tasks[0].status, "Open");
  assert.equal(formatUsdc(board.totalEscrowedRaw), "15");
  // One batched meta request (3 calls) plus one batched getTask request (2).
  const goodCalls = seen.filter((entry) => entry.url.includes("good"));
  assert.deepEqual(goodCalls.map((entry) => entry.batchSize), [3, 2]);
});

await checkAsync("fetchBoard surfaces a clear error when every RPC fails", async () => {
  const fetchImpl = async () => mockResponse({}, { ok: false, status: 503 });
  await assert.rejects(
    fetchBoard({
      rpcUrls: ["https://down.example"],
      fetchImpl,
      sleepImpl: async () => {},
    }),
    /All RPC endpoints failed/,
  );
});

console.log(`\n${passed} offline checks passed.`);

// --- optional live check ------------------------------------------------------
if (process.argv.includes("--live")) {
  console.log(`\nLive check against ${CONTRACT_ADDRESS} on Base mainnet (read-only)...`);
  const board = await fetchBoard();
  console.log(`VERSION()       = ${board.version}`);
  console.log(`nextTaskId()    = ${board.nextTaskId}`);
  console.log(`totalEscrowed() = ${formatUsdc(board.totalEscrowedRaw)} USDC`);
  console.log(`RPC used        = ${board.rpcUrl}`);
  for (const task of board.tasks) {
    console.log(
      `task #${task.id}: ${task.status}, ${formatUsdc(task.amountRaw)} USDC remaining, ` +
      `deadline ${formatUtc(task.deadline)} (${formatRelative(task.deadline)}), ` +
      `poster ${task.poster}, worker ${task.worker}, specHash ${task.specHash}`,
    );
  }
  assert.ok(board.version.startsWith("SICEscrow-"), "unexpected version string");
  assert.ok(board.nextTaskId >= 5, "expected at least tasks 1 to 4 to exist");
  for (const id of [1, 2, 3, 4]) {
    assert.ok(board.tasks.some((task) => task.id === id), `task ${id} missing`);
  }
  console.log("Live check passed: tasks 1 to 4 decoded from the live contract.");
}
