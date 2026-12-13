// Small offline test for the task board, plus an optional live check.
//
//   node test.mjs          offline unit checks with a mocked RPC
//   node test.mjs --live   also reads the live SICEscrow contract on Base
//                          mainnet (read-only) and prints every task
//
// No dependencies. Requires Node 18+ for the live mode fetch.

import assert from "node:assert/strict";
import {
  CONTRACT_ADDRESS,
  MULTICALL3_ADDRESS,
  STATUS_NAMES,
  TASK_POSTED_TOPIC,
  decodeAggregate3,
  decodeString,
  decodeTask,
  decodeTaskPostedLog,
  demoBoard,
  encodeAggregate3,
  fetchBoard,
  filterTasks,
  formatRelative,
  formatUsdc,
  formatUtc,
  mergeWindows,
  parseStoredRpcConfig,
  resolveRpcUrls,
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
const POSTED_AT = 1796484849;
function taskHex({ status = 1, amount = 15000000n, worker = "0x0000000000000000000000000000000000000000" } = {}) {
  return "0x" + [
    addressWord("0xbfca846b085c94c490488d036735ce903da2faaa"),
    addressWord(worker),
    word(amount),
    word(1797694408), // deadline
    word(POSTED_AT), // postedAt
    word(0), // submittedAt
    word(50), // feeBpsSnapshot
    word(status),
    "7e08fd58cf857a7b1fc89d92146bd1f5c4d1fe10ea0d7c8a04ff6a91c47d661a",
    "0".repeat(64),
    "0".repeat(64),
  ].join("");
}

check("decodeTask reads all 11 getTask fields, award starts unread", () => {
  const task = decodeTask(7, taskHex({ status: 2, worker: "0x93be7f04de2fd79379f910f598d13e16e5d8e867" }));
  assert.equal(task.id, 7);
  assert.equal(task.poster, "0xbfca846b085c94c490488d036735ce903da2faaa");
  assert.equal(task.worker, "0x93be7f04de2fd79379f910f598d13e16e5d8e867");
  assert.equal(task.amountRaw, 15000000n);
  assert.equal(task.originalAwardRaw, null);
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

check("filter and sort: status groups, award ranking, open first", () => {
  const board = demoBoard();
  assert.equal(filterTasks(board.tasks, { status: "Open" }).length, 2);
  assert.equal(filterTasks(board.tasks, { status: "Active" }).length, 4);
  assert.equal(filterTasks(board.tasks, { status: "Settled" }).length, 1);
  assert.equal(filterTasks(board.tasks, { query: "93be" }).length, 1);
  const sorted = sortTasks(board.tasks, "active");
  assert.equal(sorted[0].status, "Open");
  assert.equal(sorted.at(-1).status, "Accepted");
  // Award sort uses the nominal award: settled task 1 (award 15, locked 0)
  // ranks with the other 15 USDC award, not at the bottom as a 0.
  const byAward = sortTasks(board.tasks, "amount").map((t) => t.id);
  assert.deepEqual(byAward, [3, 2, 1, 5, 4]);
  const settled = board.tasks.find((t) => t.id === 1);
  assert.equal(settled.amountRaw, 0n);
  assert.equal(settled.originalAwardRaw, 15000000n);
});

// --- Multicall3 and TaskPosted log codecs ------------------------------------
// Test-side aggregate3 result encoder, written independently of app.js so
// the decode check is a real cross-check, not a round trip of one function.
function encodeAggregate3Result(hexResults) {
  const tuples = hexResults.map((hex) => {
    const data = hex.replace(/^0x/, "");
    const padded = data.padEnd(Math.ceil(data.length / 64) * 64, "0");
    return word(1) + word(64) + word(data.length / 2) + padded;
  });
  let offset = tuples.length * 32;
  const offsets = tuples.map((tuple) => {
    const current = offset;
    offset += tuple.length / 2;
    return word(current);
  });
  return "0x" + word(32) + word(tuples.length) + offsets.join("") + tuples.join("");
}
// Test-side aggregate3 calldata decoder for the mock RPC.
function decodeAggregate3Calldata(data) {
  const body = data.slice(10); // strip 0x + selector
  const words = [];
  for (let i = 0; i < body.length; i += 64) words.push(body.slice(i, i + 64));
  const uint = (w) => Number(BigInt("0x" + w));
  const arrayStart = uint(words[0]) / 32;
  const length = uint(words[arrayStart]);
  const calls = [];
  for (let i = 0; i < length; i++) {
    const tupleStart = arrayStart + 1 + uint(words[arrayStart + 1 + i]) / 32;
    const target = "0x" + words[tupleStart].slice(-40);
    const allowFailure = uint(words[tupleStart + 1]) !== 0;
    const bytesStart = tupleStart + uint(words[tupleStart + 2]) / 32;
    const byteLength = uint(words[bytesStart]);
    const inner = words.slice(bytesStart + 1).join("").slice(0, byteLength * 2);
    calls.push({ target, allowFailure, data: "0x" + inner });
  }
  return calls;
}

check("Multicall3 aggregate3 encode and decode cross-check", () => {
  const calls = [
    { target: CONTRACT_ADDRESS, allowFailure: true, data: "0xffa1ad74" },
    { target: CONTRACT_ADDRESS, allowFailure: true, data: "0x1d65e77e" + word(7) },
  ];
  assert.equal(MULTICALL3_ADDRESS.length, 42);
  assert.equal(CONTRACT_ADDRESS.length, 42);
  const calldata = encodeAggregate3(calls);
  assert.ok(calldata.startsWith("0x82ad56cb"));
  const parsed = decodeAggregate3Calldata(calldata);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].target, CONTRACT_ADDRESS);
  assert.equal(parsed[0].allowFailure, true);
  assert.equal(parsed[1].data, calls[1].data);

  const decoded = decodeAggregate3(encodeAggregate3Result(["0x" + word(42), taskHex()]));
  assert.equal(decoded.length, 2);
  assert.equal(decoded[0].success, true);
  assert.equal(BigInt(decoded[0].returnData), 42n);
  assert.equal(decodeTask(1, decoded[1].returnData).amountRaw, 15000000n);
});

function taskPostedLog(id, amountRaw) {
  return {
    address: CONTRACT_ADDRESS,
    topics: [
      TASK_POSTED_TOPIC,
      "0x" + word(id),
      "0x" + addressWord("0xbfca846b085c94c490488d036735ce903da2faaa"),
    ],
    data: "0x" + [
      word(amountRaw),
      word(1797694408),
      "7e08fd58cf857a7b1fc89d92146bd1f5c4d1fe10ea0d7c8a04ff6a91c47d661a",
      word(50),
    ].join(""),
    transactionHash: "0x" + "aa".repeat(32),
    blockNumber: "0x" + (69000000 - 86400).toString(16),
  };
}

check("decodeTaskPostedLog reads the nominal award", () => {
  const posted = decodeTaskPostedLog(taskPostedLog(2, 20000000n));
  assert.equal(posted.taskId, 2);
  assert.equal(posted.amountRaw, 20000000n);
  assert.equal(posted.poster, "0xbfca846b085c94c490488d036735ce903da2faaa");
  assert.equal(posted.feeBps, 50);
  assert.equal(posted.txHash, "0x" + "aa".repeat(32));
  assert.throws(
    () => decodeTaskPostedLog({ ...taskPostedLog(2, 1n), topics: ["0x" + "00".repeat(32), "0x" + word(2), "0x" + word(0)] }),
    /Not a TaskPosted log/,
  );
});

check("log window merging", () => {
  assert.deepEqual(
    mergeWindows([[10, 20], [15, 30], [50, 60], null, [31, 40]]),
    [[10, 40], [50, 60]],
  );
});

check("RPC persistence: stored config parsing and endpoint order", () => {
  assert.deepEqual(parseStoredRpcConfig(null), { custom: [], lastGood: null });
  assert.deepEqual(parseStoredRpcConfig("not json"), { custom: [], lastGood: null });
  assert.deepEqual(
    parseStoredRpcConfig(JSON.stringify({
      custom: ["https://mine.example", "http://evil.example", "junk"],
      lastGood: "https://good.example",
    })),
    { custom: ["https://mine.example"], lastGood: "https://good.example" },
  );
  const ordered = resolveRpcUrls({
    query: ["https://query.example"],
    stored: { custom: ["https://mine.example"], lastGood: "https://good.example" },
    configured: ["https://page.example"],
    defaults: ["https://default.example", "https://good.example"],
  });
  assert.deepEqual(ordered, [
    "https://query.example",
    "https://mine.example",
    "https://good.example",
    "https://page.example",
    "https://default.example",
  ]);
});

// --- mocked RPC: pinning, Multicall3, awards, failover -----------------------
const PINNED_BLOCK = 69000000;
const PINNED_HEX = "0x" + PINNED_BLOCK.toString(16);
const PINNED_TS = POSTED_AT + 2 * 86400;
const VERSION_HEX = "0x" + word(32) + word(15) +
  Buffer.from("SICEscrow-0.3.0").toString("hex").padEnd(64, "0");
const RESULT_BY_SELECTOR = {
  "0xffa1ad74": VERSION_HEX, // VERSION()
  "0xfdc3d8d7": "0x" + word(3), // nextTaskId() -> tasks 1 and 2
  "0xf9168231": "0x" + word(15000000), // totalEscrowed()
  "0x1d65e77e": taskHex({ status: 1 }), // getTask(id), 15 USDC still locked
};

function mockResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, headers: { get: () => null }, json: async () => body };
}

function makeMockRpc({ multicall = true, logs = [taskPostedLog(1, 15000000n), taskPostedLog(2, 20000000n)], logsFail = false } = {}) {
  const seen = [];
  const fetchImpl = async (url, options) => {
    const payload = JSON.parse(options.body);
    if (url.includes("rate-limited")) {
      seen.push({ url, method: "rate-limited" });
      return mockResponse({}, { ok: false, status: 429 });
    }
    if (Array.isArray(payload)) {
      if (payload[0]?.method === "eth_getBlockByNumber") {
        // Binary-search rounds: mock chain runs at 2 seconds per block.
        seen.push({ url, method: "block-batch", count: payload.length });
        return mockResponse(payload.map((call) => {
          const n = Number(BigInt(call.params[0]));
          const ts = PINNED_TS - (PINNED_BLOCK - n) * 2;
          return { jsonrpc: "2.0", id: call.id, result: { number: call.params[0], timestamp: "0x" + ts.toString(16) } };
        }));
      }
      seen.push({ url, method: "batch", blockTags: payload.map((c) => c.params[1]) });
      return mockResponse(payload.map((call) => ({
        jsonrpc: "2.0",
        id: call.id,
        result: RESULT_BY_SELECTOR[call.params[0].data.slice(0, 10)],
      })));
    }
    const { method, params } = payload;
    if (method === "eth_getBlockByNumber") {
      seen.push({ url, method, blockTag: params[0] });
      // Head is 3 blocks past the pin; the board pins head minus 3.
      const n = params[0] === "latest" ? PINNED_BLOCK + 3 : Number(BigInt(params[0]));
      const ts = PINNED_TS + (n - PINNED_BLOCK) * 2;
      return mockResponse({ jsonrpc: "2.0", id: payload.id, result: { number: "0x" + n.toString(16), timestamp: "0x" + ts.toString(16) } });
    }
    if (method === "eth_getLogs") {
      seen.push({ url, method, filter: params[0] });
      if (logsFail) {
        return mockResponse({ jsonrpc: "2.0", id: payload.id, error: { code: -32000, message: "log query failed" } });
      }
      return mockResponse({ jsonrpc: "2.0", id: payload.id, result: logs });
    }
    if (method === "eth_call") {
      const [{ to, data }, blockTag] = params;
      seen.push({ url, method, to, blockTag });
      if (to.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase()) {
        if (!multicall) {
          return mockResponse({ jsonrpc: "2.0", id: payload.id, error: { code: 3, message: "execution reverted" } });
        }
        const inner = decodeAggregate3Calldata(data);
        const results = inner.map((call) => RESULT_BY_SELECTOR[call.data.slice(0, 10)]);
        return mockResponse({ jsonrpc: "2.0", id: payload.id, result: encodeAggregate3Result(results) });
      }
      return mockResponse({ jsonrpc: "2.0", id: payload.id, result: RESULT_BY_SELECTOR[data.slice(0, 10)] });
    }
    throw new Error(`unexpected method ${method}`);
  };
  return { fetchImpl, seen };
}

await checkAsync("fetchBoard pins one block, reads via Multicall3, attaches awards, fails over", async () => {
  const { fetchImpl, seen } = makeMockRpc();
  const board = await fetchBoard({
    rpcUrls: ["https://rate-limited.example", "https://good.example"],
    fetchImpl,
    sleepImpl: async () => {},
  });
  assert.equal(board.version, "SICEscrow-0.3.0");
  assert.equal(board.blockNumber, PINNED_BLOCK);
  assert.equal(board.readVia, "multicall3");
  assert.deepEqual(board.failedUrls, ["https://rate-limited.example"]);
  assert.equal(board.tasks.length, 2);
  // Award from the log is separate from the locked amount: task 2 was
  // posted at 20 USDC nominal, 15 still locked in getTask.
  assert.equal(board.tasks[0].originalAwardRaw, 15000000n);
  assert.equal(board.tasks[1].originalAwardRaw, 20000000n);
  assert.equal(board.tasks[1].amountRaw, 15000000n);
  assert.equal(board.tasks[1].postedTxHash, "0x" + "aa".repeat(32));
  assert.equal(board.awardsComplete, true);
  // Every eth_call and every log scan names the pinned block, never latest.
  for (const entry of seen.filter((e) => e.method === "eth_call")) {
    assert.equal(entry.blockTag, PINNED_HEX);
  }
  const logScans = seen.filter((e) => e.method === "eth_getLogs");
  assert.ok(logScans.length >= 1);
  for (const scan of logScans) {
    assert.equal(scan.filter.topics[0], TASK_POSTED_TOPIC);
    assert.ok(BigInt(scan.filter.toBlock) <= BigInt(PINNED_HEX));
  }
  // Binary search located the posting block (mock chain: 2s per block, so
  // postedAt sits 86400 blocks before the pin) and the log scan is a tiny
  // window around it, never past the pinned block.
  const postingBlock = PINNED_BLOCK - 86400;
  assert.ok(seen.some((e) => e.method === "block-batch"));
  assert.ok(logScans.some((s) => Number(BigInt(s.filter.fromBlock)) <= postingBlock && postingBlock <= Number(BigInt(s.filter.toBlock))));
  for (const scan of logScans) {
    assert.ok(Number(BigInt(scan.filter.toBlock)) - Number(BigInt(scan.filter.fromBlock)) <= 64);
  }
});

await checkAsync("fetchBoard falls back to JSON-RPC batch when Multicall3 is unavailable", async () => {
  const { fetchImpl, seen } = makeMockRpc({ multicall: false });
  const board = await fetchBoard({
    rpcUrls: ["https://good.example"],
    fetchImpl,
    sleepImpl: async () => {},
  });
  assert.equal(board.readVia, "json-rpc batch");
  assert.equal(board.blockNumber, PINNED_BLOCK);
  assert.equal(board.tasks.length, 2);
  for (const entry of seen.filter((e) => e.method === "batch")) {
    for (const tag of entry.blockTags) assert.equal(tag, PINNED_HEX);
  }
});

await checkAsync("log failure keeps the board, awards marked unread", async () => {
  const { fetchImpl } = makeMockRpc({ logsFail: true });
  const board = await fetchBoard({
    rpcUrls: ["https://good.example"],
    fetchImpl,
    sleepImpl: async () => {},
  });
  assert.equal(board.tasks.length, 2);
  assert.equal(board.awardsComplete, false);
  assert.equal(board.tasks[0].originalAwardRaw, null);
});

await checkAsync("fetchBoard surfaces a clear error when every RPC fails", async () => {
  const fetchImpl = async () => mockResponse({}, { ok: false, status: 503 });
  await assert.rejects(
    fetchBoard({ rpcUrls: ["https://down.example"], fetchImpl, sleepImpl: async () => {} }),
    /All RPC endpoints failed/,
  );
});

console.log(`\n${passed} offline checks passed.`);

// --- optional live check ------------------------------------------------------
if (process.argv.includes("--live")) {
  console.log(`\nLive check against ${CONTRACT_ADDRESS} on Base mainnet (read-only)...`);
  const board = await fetchBoard();
  console.log(`VERSION()       = ${board.version}`);
  console.log(`pinned block    = ${board.blockNumber}`);
  console.log(`read via        = ${board.readVia} on ${board.rpcUrl}`);
  console.log(`nextTaskId()    = ${board.nextTaskId}`);
  console.log(`totalEscrowed() = ${formatUsdc(board.totalEscrowedRaw)} USDC still locked`);
  console.log(`awards complete = ${board.awardsComplete}`);
  for (const task of board.tasks) {
    console.log(
      `task #${task.id}: ${task.status}, award ` +
      `${task.originalAwardRaw === null ? "unread" : formatUsdc(task.originalAwardRaw) + " USDC nominal"}, ` +
      `${formatUsdc(task.amountRaw)} USDC still locked, ` +
      `deadline ${formatUtc(task.deadline)} (${formatRelative(task.deadline)}), ` +
      `poster ${task.poster}, worker ${task.worker}, specHash ${task.specHash}` +
      (task.postedTxHash ? `, posting tx ${task.postedTxHash}` : ""),
    );
  }
  assert.ok(board.version.startsWith("SICEscrow-"), "unexpected version string");
  assert.ok(board.blockNumber > 0, "expected a pinned block");
  assert.ok(board.nextTaskId >= 5, "expected at least tasks 1 to 4 to exist");
  for (const id of [1, 2, 3, 4]) {
    assert.ok(board.tasks.some((task) => task.id === id), `task ${id} missing`);
  }
  console.log("Live check passed: tasks decoded at one pinned block.");
}
