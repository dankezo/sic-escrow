// SIC Task Board: read-only SICEscrow viewer for Base mainnet.
//
// No wallet, no keys, no backend, no tracking, no third-party scripts.
// The page talks JSON-RPC directly to a public Base endpoint and decodes
// eth_call results by hand, so it works as plain static files anywhere,
// including GitHub Pages.
//
// Configuration:
//   1. Edit DEFAULT_RPC_URLS below, or
//   2. pass ?rpc=https://your-rpc.example in the URL (repeatable, tried in
//      order before the defaults), or
//   3. set window.SIC_TASK_BOARD_CONFIG = { rpcUrls: [...] } before this
//      module loads, or
//   4. save an endpoint in the RPC settings row on the page. Custom
//      endpoints and the last endpoint that answered are kept in
//      localStorage, so a working setup survives a reload.
// Add ?demo=1 to preview the layout with sample data instead of live reads.
//
// Every refresh pins one block first (eth_getBlockByNumber "latest"), then
// reads metadata, tasks, and TaskPosted logs at that exact block, so a
// board never mixes state from two blocks. Task reads go through
// Multicall3 aggregate3 in a single eth_call per chunk, with a plain
// JSON-RPC batch fallback for endpoints where Multicall3 is unavailable.
// The original award comes from the TaskPosted log, because getTask
// amount is only the escrow still locked and is zeroed on settlement.
//
// ABI verified against src/SICEscrow.sol in this repository:
//   VERSION()     -> string, for example "SICEscrow-0.3.0"
//   nextTaskId()  -> uint256, first task id is 1
//   totalEscrowed()-> uint256, raw USDC units (6 decimals)
//   getTask(id)   -> (poster, worker, amount, deadline, postedAt,
//                     submittedAt, feeBpsSnapshot, status, specHash,
//                     resultHash, disputeReasonHash)
//   enum Status { None, Open, Assigned, Submitted, Disputed, Accepted,
//                 Refunded, Resolved, Cancelled }

export const CONTRACT_ADDRESS = "0x6a156bb17046cb941b79ac7691b242163f98a472";
export const CHAIN_NAME = "Base mainnet";
export const BASESCAN = "https://basescan.org";

export const DEFAULT_RPC_URLS = [
  "https://mainnet.base.org",
  "https://base-rpc.publicnode.com",
  "https://base.drpc.org",
];

// Function selectors: first 4 bytes of keccak256(signature).
export const SELECTORS = {
  version: "0xffa1ad74", // VERSION()
  nextTaskId: "0xfdc3d8d7", // nextTaskId()
  totalEscrowed: "0xf9168231", // totalEscrowed()
  getTask: "0x1d65e77e", // getTask(uint256)
  aggregate3: "0x82ad56cb", // Multicall3 aggregate3((address,bool,bytes)[])
};

// Canonical Multicall3 deployment, same address on Base mainnet.
export const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";

// keccak256("TaskPosted(uint256,address,uint256,uint64,bytes32,uint16)")
export const TASK_POSTED_TOPIC =
  "0x07de8ee6900cae3cc430b65d983b76e725019e9352ace666ad09cfbafe5c0c96";

export const RPC_STORAGE_KEY = "sic-task-board.rpc";

export const STATUS_NAMES = [
  "None",
  "Open",
  "Assigned",
  "Submitted",
  "Disputed",
  "Accepted",
  "Refunded",
  "Resolved",
  "Cancelled",
];

export const TERMINAL_STATUSES = new Set(["Accepted", "Refunded", "Resolved", "Cancelled"]);
export const ACTIVE_STATUSES = new Set(["Open", "Assigned", "Submitted", "Disputed"]);

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO_HASH = "0x" + "0".repeat(64);
const MAX_TASKS_PER_LOAD = 200; // protects public RPCs if the board grows
const BATCH_CHUNK = 50;
const REQUEST_TIMEOUT_MS = 12000;
// The TaskPosted log sits in the block whose timestamp is the task's
// postedAt. That block is found by binary search on block timestamps
// instead of assuming a block time (Base block time has changed before,
// and a wrong constant silently scans the wrong window). The log scan
// then covers a tiny window around the found block, far under common
// eth_getLogs range caps.
const LOG_WINDOW_BLOCKS = 16;
const LOG_CHUNK_BLOCKS = 9000;
const MAX_LOG_REQUESTS = 60;

// ---------------------------------------------------------------------------
// Pure helpers (exported for test.mjs)
// ---------------------------------------------------------------------------

export function statusName(code) {
  return STATUS_NAMES[code] ?? `Unknown (${code})`;
}

/** Format raw 6-decimal USDC units exactly, without floating point. */
export function formatUsdc(raw) {
  const value = typeof raw === "bigint" ? raw : BigInt(raw);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 1000000n;
  const fraction = (abs % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}${fraction ? "." + fraction : ""}`;
}

export function formatUtc(unixSeconds) {
  if (!unixSeconds) return "not set";
  const date = new Date(Number(unixSeconds) * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`
  );
}

/** Human relative label such as "in 3 days", "2 hours ago", "in 5 minutes". */
export function formatRelative(unixSeconds, nowMs = Date.now()) {
  if (!unixSeconds) return "";
  const diffSeconds = Math.round(Number(unixSeconds) - nowMs / 1000);
  const abs = Math.abs(diffSeconds);
  const units = [
    ["year", 365 * 24 * 3600],
    ["month", 30 * 24 * 3600],
    ["day", 24 * 3600],
    ["hour", 3600],
    ["minute", 60],
  ];
  for (let i = 0; i < units.length; i++) {
    const [name, size] = units[i];
    if (abs >= size) {
      let count = Math.round(abs / size);
      let unit = name;
      // Carry rounded values up, so 23.9 hours reads "1 day", not "24 hours".
      if (i > 0 && count * size >= units[i - 1][1]) {
        count = Math.round(abs / units[i - 1][1]);
        unit = units[i - 1][0];
      }
      const label = `${count} ${unit}${count === 1 ? "" : "s"}`;
      return diffSeconds >= 0 ? `in ${label}` : `${label} ago`;
    }
  }
  return diffSeconds >= 0 ? "in under a minute" : "under a minute ago";
}

export function shorten(value, head = 6, tail = 4) {
  if (!value || value.length <= head + tail + 1) return value ?? "";
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

function hexWords(hex) {
  if (typeof hex !== "string" || !hex.startsWith("0x")) {
    throw new Error(`Expected hex result, got ${typeof hex}`);
  }
  const body = hex.slice(2);
  if (body.length % 64 !== 0) {
    throw new Error(`Unexpected ABI result length: ${body.length / 2} bytes`);
  }
  const words = [];
  for (let i = 0; i < body.length; i += 64) words.push(body.slice(i, i + 64));
  return words;
}

export function decodeUint(hex) {
  const words = hexWords(hex);
  if (words.length !== 1) throw new Error("Expected a single uint256 word");
  return BigInt("0x" + words[0]);
}

export function decodeString(hex) {
  const words = hexWords(hex);
  if (words.length < 2) throw new Error("Expected ABI string");
  const offset = Number(BigInt("0x" + words[0])) / 32;
  const length = Number(BigInt("0x" + words[offset]));
  const dataHex = words.slice(offset + 1).join("").slice(0, length * 2);
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = parseInt(dataHex.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder().decode(bytes);
}

/** Decode one getTask(uint256) result into a plain task object. */
export function decodeTask(id, hex) {
  const words = hexWords(hex);
  if (words.length !== 11) {
    throw new Error(`getTask returned ${words.length} words, expected 11`);
  }
  const address = (word) => "0x" + word.slice(-40).toLowerCase();
  const uint = (word) => BigInt("0x" + word);
  const statusCode = Number(uint(words[7]));
  return {
    id: Number(id),
    poster: address(words[0]),
    worker: address(words[1]),
    amountRaw: uint(words[2]),
    deadline: Number(uint(words[3])),
    postedAt: Number(uint(words[4])),
    submittedAt: Number(uint(words[5])),
    feeBps: Number(uint(words[6])),
    statusCode,
    status: statusName(statusCode),
    specHash: "0x" + words[8].toLowerCase(),
    resultHash: "0x" + words[9].toLowerCase(),
    disputeReasonHash: "0x" + words[10].toLowerCase(),
    // Filled in from the TaskPosted log when it can be read. amountRaw is
    // only the escrow still locked; originalAwardRaw is the nominal award
    // the task was posted with, which survives settlement.
    originalAwardRaw: null,
    postedTxHash: null,
    postedBlock: null,
  };
}

export function encodeGetTask(id) {
  return SELECTORS.getTask + BigInt(id).toString(16).padStart(64, "0");
}

export function filterTasks(tasks, { status = "All", query = "" } = {}) {
  const needle = query.trim().toLowerCase();
  return tasks.filter((task) => {
    if (status === "Active" && !ACTIVE_STATUSES.has(task.status)) return false;
    else if (status === "Settled" && !TERMINAL_STATUSES.has(task.status)) return false;
    else if (status !== "All" && status !== "Active" && status !== "Settled" && task.status !== status) return false;
    if (!needle) return true;
    const haystack = [
      String(task.id),
      `#${task.id}`,
      task.poster,
      task.worker,
      task.specHash,
      task.resultHash,
      task.status.toLowerCase(),
    ].join(" ");
    return haystack.includes(needle);
  });
}

export function sortTasks(tasks, mode = "active") {
  const sorted = [...tasks];
  const byDeadline = (a, b) => (a.deadline || Infinity) - (b.deadline || Infinity);
  if (mode === "newest") sorted.sort((a, b) => b.id - a.id);
  else if (mode === "deadline") sorted.sort(byDeadline);
  else if (mode === "amount") {
    // Rank by the nominal award when the log was read, so a settled
    // 100 USDC task does not sink below an open 1 USDC task just because
    // its locked amount was zeroed. Fall back to the locked amount.
    const award = (task) => task.originalAwardRaw ?? task.amountRaw;
    sorted.sort((a, b) => (award(b) > award(a) ? 1 : award(b) < award(a) ? -1 : b.id - a.id));
  } else {
    // Active first: open tasks by soonest deadline, then other active work,
    // then terminal tasks newest first.
    const rank = (task) =>
      task.status === "Open" ? 0 : ACTIVE_STATUSES.has(task.status) ? 1 : 2;
    sorted.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? b.id - a.id : byDeadline(a, b)));
  }
  return sorted;
}

const padWord = (hex) => hex.padStart(64, "0");
const uintWord = (value) => padWord(BigInt(value).toString(16));

/**
 * ABI-encode Multicall3 aggregate3((address,bool,bytes)[]) calldata.
 * calls: [{ target, allowFailure, data }] with data as 0x hex.
 */
export function encodeAggregate3(calls) {
  const tuples = calls.map((call) => {
    const data = call.data.replace(/^0x/, "");
    const paddedData = data.padEnd(Math.ceil(data.length / 64) * 64, "0");
    return (
      padWord(call.target.replace(/^0x/, "").toLowerCase()) +
      uintWord(call.allowFailure ? 1 : 0) +
      uintWord(96) + // offset of the bytes payload inside the tuple
      uintWord(data.length / 2) +
      paddedData
    );
  });
  let offset = calls.length * 32;
  const offsets = tuples.map((tuple) => {
    const current = offset;
    offset += tuple.length / 2;
    return uintWord(current);
  });
  return (
    SELECTORS.aggregate3 +
    uintWord(32) +
    uintWord(calls.length) +
    offsets.join("") +
    tuples.join("")
  );
}

/** Decode aggregate3 result (bool,bytes)[] into [{ success, returnData }]. */
export function decodeAggregate3(hex) {
  const words = hexWords(hex);
  const wordAt = (byteOffset) => {
    const index = byteOffset / 32;
    if (!Number.isInteger(index) || index < 0 || index >= words.length) {
      throw new Error("aggregate3 result offset out of range");
    }
    return words[index];
  };
  const uintAt = (byteOffset) => BigInt("0x" + wordAt(byteOffset));
  const arrayStart = Number(uintAt(0));
  const length = Number(uintAt(arrayStart));
  const headsStart = arrayStart + 32;
  const results = [];
  for (let i = 0; i < length; i++) {
    const tupleStart = headsStart + Number(uintAt(headsStart + i * 32));
    const success = uintAt(tupleStart) !== 0n;
    const bytesStart = tupleStart + Number(uintAt(tupleStart + 32));
    const byteLength = Number(uintAt(bytesStart));
    const dataHex = words.join("").slice((bytesStart + 32) * 2, (bytesStart + 32 + byteLength) * 2);
    results.push({ success, returnData: "0x" + dataHex });
  }
  return results;
}

/** Decode one TaskPosted log into the nominal award and posting tx. */
export function decodeTaskPostedLog(log) {
  if (!log || !Array.isArray(log.topics) || log.topics.length < 3) {
    throw new Error("TaskPosted log is missing topics");
  }
  if (log.topics[0].toLowerCase() !== TASK_POSTED_TOPIC) {
    throw new Error("Not a TaskPosted log");
  }
  const words = hexWords(log.data);
  if (words.length !== 4) throw new Error(`TaskPosted data has ${words.length} words, expected 4`);
  const uint = (word) => BigInt("0x" + word);
  return {
    taskId: Number(uint(log.topics[1].slice(2))),
    poster: "0x" + log.topics[2].slice(-40).toLowerCase(),
    amountRaw: uint(words[0]),
    deadline: Number(uint(words[1])),
    specHash: "0x" + words[2].toLowerCase(),
    feeBps: Number(uint(words[3])),
    txHash: log.transactionHash ?? null,
    blockNumber: log.blockNumber ? Number(BigInt(log.blockNumber)) : null,
  };
}

/** Merge overlapping [from, to] block windows so each range is scanned once. */
export function mergeWindows(windows) {
  const sorted = windows.filter(Boolean).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [from, to] of sorted) {
    const last = merged.at(-1);
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

export function isUsableRpcUrl(url) {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))
    );
  } catch {
    return false;
  }
}

/** Parse the localStorage RPC record; anything malformed reads as empty. */
export function parseStoredRpcConfig(raw) {
  try {
    const parsed = JSON.parse(raw ?? "null");
    const custom = Array.isArray(parsed?.custom) ? parsed.custom.filter(isUsableRpcUrl) : [];
    const lastGood = isUsableRpcUrl(parsed?.lastGood) ? parsed.lastGood : null;
    return { custom, lastGood };
  } catch {
    return { custom: [], lastGood: null };
  }
}

/**
 * Endpoint order: explicit ?rpc= first, then endpoints saved on the page,
 * then the last endpoint that answered, then page config, then defaults.
 */
export function resolveRpcUrls({ query = [], stored = { custom: [], lastGood: null }, configured = [], defaults = DEFAULT_RPC_URLS } = {}) {
  const ordered = [
    ...query.filter(isUsableRpcUrl),
    ...stored.custom.filter(isUsableRpcUrl),
    ...(stored.lastGood ? [stored.lastGood] : []),
    ...configured.filter(isUsableRpcUrl),
    ...defaults,
  ];
  return ordered.filter((url, index) => ordered.indexOf(url) === index);
}

// ---------------------------------------------------------------------------
// JSON-RPC layer: pinned block, Multicall3, timeout, backoff, failover
// ---------------------------------------------------------------------------

export class RpcError extends Error {
  constructor(message, { retryable = false, status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = "RpcError";
    this.retryable = retryable;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function rpcRequest(url, payload, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (error) {
    const timedOut = error && error.name === "AbortError";
    throw new RpcError(
      timedOut ? `Request to ${hostOf(url)} timed out` : `Network error reaching ${hostOf(url)}`,
      { retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const retryAfter = response.headers?.get?.("retry-after");
    const retryAfterMs = retryAfter ? Math.min(Number(retryAfter) * 1000 || 0, 10000) : null;
    const retryable = response.status === 429 || response.status >= 500;
    throw new RpcError(
      response.status === 429
        ? `${hostOf(url)} rate-limited the request (HTTP 429)`
        : `${hostOf(url)} returned HTTP ${response.status}`,
      { retryable, status: response.status, retryAfterMs },
    );
  }
  try {
    return await response.json();
  } catch {
    throw new RpcError(`${hostOf(url)} returned invalid JSON`, { retryable: true });
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function ethCall(id, data, blockTag, to = CONTRACT_ADDRESS) {
  return {
    jsonrpc: "2.0",
    id,
    method: "eth_call",
    params: [{ to, data }, blockTag],
  };
}

/** One JSON-RPC call. Throws RpcError; JSON-RPC errors carry status "rpc". */
async function rpcCall(url, method, params, fetchImpl) {
  const body = await rpcRequest(url, { jsonrpc: "2.0", id: 1, method, params }, fetchImpl);
  if (body?.error) {
    throw new RpcError(`${hostOf(url)}: ${body.error.message || method + " failed"}`, {
      status: "rpc",
    });
  }
  return body?.result;
}

/**
 * Pin the current head block. eth_getBlockByNumber("latest") returns the
 * number and timestamp together, so every later read can name that exact
 * block. Falls back to eth_blockNumber (timestamp unknown) if needed.
 */
async function pinBlock(url, fetchImpl) {
  try {
    const block = await rpcCall(url, "eth_getBlockByNumber", ["latest", false], fetchImpl);
    if (block?.number) {
      // Pin a few blocks behind the head: reading the exact head block
      // races node lag and intermittently returns "block not found" for
      // the block the same endpoint just reported.
      const head = Number(BigInt(block.number));
      const pinned = Math.max(0, head - 3);
      const pinnedBlock = pinned === head
        ? block
        : await rpcCall(url, "eth_getBlockByNumber", ["0x" + pinned.toString(16), false], fetchImpl);
      return {
        blockNumber: pinned,
        blockTimestamp: pinnedBlock?.timestamp ? Number(BigInt(pinnedBlock.timestamp)) : null,
      };
    }
    throw new RpcError(`${hostOf(url)} returned no block`, { retryable: true });
  } catch (error) {
    if (error instanceof RpcError && error.retryable) throw error;
    const hex = await rpcCall(url, "eth_blockNumber", [], fetchImpl);
    return { blockNumber: Number(BigInt(hex)), blockTimestamp: null };
  }
}

/**
 * Run a batch of eth_calls at the pinned block in one HTTP request.
 * Returns a Map of id to result hex. Per-call JSON-RPC errors land in
 * `errors` instead of throwing, so one bad task cannot blank the board.
 */
export async function rpcBatch(url, calls, blockTag, fetchImpl = fetch) {
  const payload = calls.map((call) => ethCall(call.id, call.data, blockTag));
  const body = await rpcRequest(url, payload, fetchImpl);
  if (!Array.isArray(body)) {
    // Some endpoints reject JSON-RPC batches with a single error object.
    const message = body?.error?.message || "endpoint did not accept a batched request";
    throw new RpcError(`${hostOf(url)}: ${message}`, { retryable: false, status: "no-batch" });
  }
  const results = new Map();
  const errors = new Map();
  for (const item of body) {
    if (item && typeof item === "object" && "id" in item) {
      if (item.error) errors.set(item.id, item.error.message || "eth_call failed");
      else results.set(item.id, item.result);
    }
  }
  return { results, errors };
}

async function rpcSingleCalls(url, calls, blockTag, fetchImpl) {
  // Fallback for endpoints without batch support: small bounded concurrency.
  const results = new Map();
  const errors = new Map();
  let index = 0;
  async function worker() {
    while (index < calls.length) {
      const call = calls[index++];
      const body = await rpcRequest(url, ethCall(call.id, call.data, blockTag), fetchImpl);
      if (body?.error) errors.set(call.id, body.error.message || "eth_call failed");
      else results.set(call.id, body.result);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, calls.length) }, worker));
  return { results, errors };
}

/**
 * Read a group of contract calls at the pinned block. First choice is one
 * Multicall3 aggregate3 eth_call (allowFailure per call, so one reverting
 * task cannot blank the rest). If Multicall3 itself is unavailable on the
 * endpoint, fall back to a JSON-RPC batch, then to single calls. Transport
 * failures (429, 5xx, timeout) are not masked here; fetchBoard fails over
 * to the next endpoint for those.
 */
async function callGroup(url, calls, blockTag, fetchImpl) {
  try {
    const data = encodeAggregate3(
      calls.map((call) => ({ target: CONTRACT_ADDRESS, allowFailure: true, data: call.data })),
    );
    const hex = await rpcCall(
      url,
      "eth_call",
      [{ to: MULTICALL3_ADDRESS, data }, blockTag],
      fetchImpl,
    );
    const decoded = decodeAggregate3(hex);
    if (decoded.length !== calls.length) {
      throw new Error(`aggregate3 returned ${decoded.length} results for ${calls.length} calls`);
    }
    const results = new Map();
    const errors = new Map();
    decoded.forEach((entry, i) => {
      if (entry.success) results.set(calls[i].id, entry.returnData);
      else errors.set(calls[i].id, "call reverted in Multicall3 aggregate3");
    });
    return { results, errors, via: "multicall3" };
  } catch (error) {
    if (error instanceof RpcError && error.retryable) throw error;
    // Multicall3 unavailable or undecodable on this endpoint: batch next.
  }
  try {
    return { ...(await rpcBatch(url, calls, blockTag, fetchImpl)), via: "json-rpc batch" };
  } catch (error) {
    if (error instanceof RpcError && error.status === "no-batch") {
      return { ...(await rpcSingleCalls(url, calls, blockTag, fetchImpl)), via: "single calls" };
    }
    throw error;
  }
}

/**
 * Best-effort original awards from TaskPosted logs, scanned in windows
 * around each task's estimated posting block and capped at the pinned
 * block. A log failure never blanks the board: the affected tasks simply
 * keep originalAwardRaw null and the UI says the award was not read.
 * Returns true when every task got its award.
 */
async function attachOriginalAwards(urls, tasks, pinned, fetchImpl) {
  if (tasks.length === 0) return true;
  if (!pinned.blockTimestamp) return false;
  // Endpoint limits differ by method: one rate-limits eth_getLogs, another
  // refuses archive block lookups, a third caps log range. So the two
  // phases fail over independently: locate posting blocks on the first
  // endpoint that can, then scan the tiny log windows on whichever
  // endpoint answers eth_getLogs.
  let postingBlocks = new Map();
  for (const url of urls) {
    try {
      postingBlocks = await findPostingBlocks(url, tasks, pinned, fetchImpl);
    } catch {
      postingBlocks = new Map();
    }
    if (postingBlocks.size > 0) break;
  }
  if (postingBlocks.size === 0) return false;
  for (const url of urls) {
    const missing = tasks.filter((task) => task.originalAwardRaw === null);
    if (missing.length === 0) return true;
    await scanAwardsOn(url, missing, tasks, pinned, postingBlocks, fetchImpl);
  }
  return tasks.every((task) => task.originalAwardRaw !== null);
}

/**
 * Find the first block at or after each task's postedAt by binary search
 * over block timestamps. All tasks advance one step per round and each
 * round is a single batched request, so the cost stays around 27 rounds
 * for the whole board instead of a wide eth_getLogs scan. Returns a Map
 * of task id to block number; tasks that cannot be located are absent.
 */
async function findPostingBlocks(url, tasks, pinned, fetchImpl) {
  const search = tasks
    .filter((task) => task.postedAt && task.postedAt <= pinned.blockTimestamp)
    .map((task) => ({ id: task.id, postedAt: task.postedAt, lo: 0, hi: pinned.blockNumber }));
  for (let round = 0; round < 40; round++) {
    const active = search.filter((entry) => entry.hi - entry.lo > 1);
    if (active.length === 0) break;
    const mids = [...new Set(active.map((entry) => Math.floor((entry.lo + entry.hi) / 2)))];
    const timestamps = new Map();
    // Some free endpoints cap JSON-RPC batches at 3 requests.
    for (let start = 0; start < mids.length; start += 3) {
      const payload = mids.slice(start, start + 3).map((block) => ({
        jsonrpc: "2.0",
        id: block,
        method: "eth_getBlockByNumber",
        params: ["0x" + block.toString(16), false],
      }));
      const body = await rpcRequest(url, payload, fetchImpl);
      if (!Array.isArray(body)) throw new RpcError(`${hostOf(url)} rejected a batched block lookup`, { status: "no-batch" });
      for (const item of body) {
        if (item?.result?.timestamp) {
          timestamps.set(item.id, Number(BigInt(item.result.timestamp)));
        }
      }
    }
    for (const entry of active) {
      const mid = Math.floor((entry.lo + entry.hi) / 2);
      const ts = timestamps.get(mid);
      if (ts === undefined) {
        entry.lo = entry.hi; // cannot locate; drop this task from the search
        entry.failed = true;
      } else if (ts >= entry.postedAt) {
        entry.hi = mid;
      } else {
        entry.lo = mid;
      }
    }
  }
  const found = new Map();
  for (const entry of search) {
    if (!entry.failed && entry.hi - entry.lo <= 1) found.set(entry.id, entry.hi);
  }
  return found;
}

async function scanAwardsOn(url, missing, tasks, pinned, postingBlocks, fetchImpl) {
  const windows = mergeWindows(
    missing.map((task) => {
      const block = postingBlocks.get(task.id);
      if (block === undefined) return null;
      return [
        Math.max(0, block - LOG_WINDOW_BLOCKS),
        Math.min(pinned.blockNumber, block + LOG_WINDOW_BLOCKS),
      ];
    }),
  );
  const byId = new Map(tasks.map((task) => [task.id, task]));
  let requests = 0;

  async function scan(from, to) {
    if (requests >= MAX_LOG_REQUESTS) return;
    requests += 1;
    let logs;
    try {
      logs = await rpcCall(
        url,
        "eth_getLogs",
        [{
          address: CONTRACT_ADDRESS,
          topics: [TASK_POSTED_TOPIC],
          fromBlock: "0x" + from.toString(16),
          toBlock: "0x" + to.toString(16),
        }],
        fetchImpl,
      );
    } catch (error) {
      // Range caps differ per endpoint: halve and retry smaller windows,
      // but only for range-style errors. Other failures (rate limit,
      // transport) stop the log scan instead of hammering the endpoint;
      // the board still renders with awards marked unread.
      const rangeError = /range|too many|exceed|maximum|10,?000 blocks/i.test(error.message);
      if (rangeError && to - from > 1000) {
        const mid = Math.floor((from + to) / 2);
        await scan(from, mid);
        await scan(mid + 1, to);
      }
      return;
    }
    for (const log of logs ?? []) {
      try {
        const posted = decodeTaskPostedLog(log);
        const task = byId.get(posted.taskId);
        if (task && task.originalAwardRaw === null) {
          task.originalAwardRaw = posted.amountRaw;
          task.postedTxHash = posted.txHash;
          task.postedBlock = posted.blockNumber;
        }
      } catch {
        // Ignore logs that do not decode as TaskPosted.
      }
    }
  }

  for (const [from, to] of windows) {
    for (let start = from; start <= to; start += LOG_CHUNK_BLOCKS) {
      await scan(start, Math.min(to, start + LOG_CHUNK_BLOCKS - 1));
    }
  }
}

async function loadFromRpc(url, fetchImpl, logRpcUrls = [url]) {
  const pinned = await pinBlock(url, fetchImpl);
  const blockTag = "0x" + pinned.blockNumber.toString(16);

  const meta = await callGroup(
    url,
    [
      { id: "version", data: SELECTORS.version },
      { id: "nextTaskId", data: SELECTORS.nextTaskId },
      { id: "totalEscrowed", data: SELECTORS.totalEscrowed },
    ],
    blockTag,
    fetchImpl,
  );
  for (const key of ["version", "nextTaskId", "totalEscrowed"]) {
    if (meta.errors.has(key)) throw new RpcError(`${key}() failed: ${meta.errors.get(key)}`);
    if (!meta.results.has(key)) throw new RpcError(`${hostOf(url)} omitted ${key}() from its response`, { retryable: true });
  }

  const version = decodeString(meta.results.get("version"));
  const nextTaskId = Number(decodeUint(meta.results.get("nextTaskId")));
  const totalEscrowedRaw = decodeUint(meta.results.get("totalEscrowed"));

  const lastId = Math.max(0, nextTaskId - 1);
  const firstId = Math.max(1, lastId - MAX_TASKS_PER_LOAD + 1);
  const ids = [];
  for (let id = firstId; id <= lastId; id++) ids.push(id);

  const tasks = [];
  const failedIds = [];
  let readVia = meta.via;
  for (let start = 0; start < ids.length; start += BATCH_CHUNK) {
    const chunk = ids.slice(start, start + BATCH_CHUNK);
    const group = await callGroup(
      url,
      chunk.map((id) => ({ id, data: encodeGetTask(id) })),
      blockTag,
      fetchImpl,
    );
    readVia = group.via;
    for (const id of chunk) {
      if (group.errors.has(id) || !group.results.has(id)) {
        failedIds.push(id);
        continue;
      }
      try {
        tasks.push(decodeTask(id, group.results.get(id)));
      } catch {
        failedIds.push(id);
      }
    }
  }

  const awardsComplete = await attachOriginalAwards(logRpcUrls, tasks, pinned, fetchImpl);

  return {
    version,
    nextTaskId,
    totalEscrowedRaw,
    tasks,
    failedIds,
    truncated: firstId > 1,
    rpcUrl: url,
    readVia,
    blockNumber: pinned.blockNumber,
    blockTimestamp: pinned.blockTimestamp,
    awardsComplete,
    fetchedAt: Date.now(),
  };
}


/**
 * Load the board, trying each RPC in order (failover). Retryable failures
 * (429, 5xx, timeout, network) get exponential backoff on the same
 * endpoint first, then the next endpoint is tried. The result names the
 * endpoints that failed before the one that answered, so the UI can show
 * that a fallback happened instead of hiding it.
 */
export async function fetchBoard({
  rpcUrls = DEFAULT_RPC_URLS,
  fetchImpl = fetch,
  sleepImpl = sleep,
  attemptsPerRpc = 2,
} = {}) {
  const failures = [];
  const failedUrls = [];
  for (const url of rpcUrls) {
    for (let attempt = 0; attempt < attemptsPerRpc; attempt++) {
      try {
        const board = await loadFromRpc(url, fetchImpl, [url, ...rpcUrls.filter((u) => u !== url)]);
        return { ...board, failedUrls };
      } catch (error) {
        failures.push(error.message);
        if (!failedUrls.includes(url)) failedUrls.push(url);
        const retryable = error instanceof RpcError && error.retryable;
        if (!retryable) break;
        if (attempt + 1 < attemptsPerRpc) {
          const backoff = error.retryAfterMs ?? 700 * 2 ** attempt;
          await sleepImpl(Math.min(backoff, 8000));
        }
      }
    }
  }
  throw new RpcError(
    `All RPC endpoints failed. Last errors: ${[...new Set(failures)].slice(-3).join("; ")}`,
    { retryable: true },
  );
}

// ---------------------------------------------------------------------------
// Demo fixture (?demo=1): sample data only, clearly labelled in the UI.
// ---------------------------------------------------------------------------

export function demoBoard(nowMs = Date.now()) {
  const day = 24 * 3600;
  const now = Math.floor(nowMs / 1000);
  // amount = USDC still locked, award = nominal TaskPosted amount. The
  // accepted sample shows the settled case: award 15, locked 0.
  const sample = (id, status, amount, award, deadlineDays, worker) => ({
    id,
    poster: "0xbfca846b085c94c490488d036735ce903da2faaa",
    worker: worker ?? ZERO_ADDRESS,
    amountRaw: BigInt(Math.round(amount * 1e6)),
    originalAwardRaw: BigInt(Math.round(award * 1e6)),
    postedTxHash: "0x" + id.toString(16).padStart(2, "0").repeat(32),
    postedBlock: 69000000 + id * 1000,
    deadline: now + deadlineDays * day,
    postedAt: now - 2 * day,
    submittedAt: status === "Submitted" || status === "Accepted" ? now - day : 0,
    feeBps: 50,
    statusCode: STATUS_NAMES.indexOf(status),
    status,
    specHash: "0x" + id.toString(16).padStart(2, "0").repeat(32),
    resultHash: status === "Submitted" || status === "Accepted"
      ? "0x" + "ab".repeat(32)
      : ZERO_HASH,
    disputeReasonHash: ZERO_HASH,
  });
  return {
    version: "SICEscrow-0.3.0 (demo)",
    nextTaskId: 6,
    totalEscrowedRaw: 42500000n,
    tasks: [
      sample(1, "Accepted", 0, 15, -3, "0xbea03ee7f9fbea92b5443f3deedec2fb7e0c4615"),
      sample(2, "Open", 15, 15, 5),
      sample(3, "Assigned", 25, 25, 2, "0x93be7f04de2fd79379f910f598d13e16e5d8e867"),
      sample(4, "Submitted", 2.5, 2.5, 1, "0x1088eb47b6fb18160c68be204c1e628c3fd4e8f1"),
      sample(5, "Open", 10, 10, 9),
    ],
    failedIds: [],
    failedUrls: [],
    truncated: false,
    rpcUrl: "demo fixture",
    readVia: "demo fixture",
    blockNumber: 69005000,
    blockTimestamp: now,
    awardsComplete: true,
    fetchedAt: nowMs,
  };
}

// ---------------------------------------------------------------------------
// Browser UI (skipped when imported by test.mjs under Node)
// ---------------------------------------------------------------------------

function readStoredRpc() {
  try {
    return parseStoredRpcConfig(localStorage.getItem(RPC_STORAGE_KEY));
  } catch {
    return { custom: [], lastGood: null };
  }
}

function writeStoredRpc(record) {
  try {
    localStorage.setItem(RPC_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Storage can be unavailable (private mode, blocked cookies). The
    // board still works; the endpoint just will not persist.
  }
}

function configuredRpcUrls() {
  const params = new URLSearchParams(location.search);
  const fromQuery = params.getAll("rpc").filter(isUsableRpcUrl);
  const stored = readStoredRpc();
  if (fromQuery.length > 0) {
    // An explicit ?rpc= is a deliberate choice: remember it for next time.
    writeStoredRpc({ custom: fromQuery, lastGood: stored.lastGood });
    stored.custom = fromQuery;
  }
  const fromWindow = window.SIC_TASK_BOARD_CONFIG?.rpcUrls;
  const configured = Array.isArray(fromWindow) ? fromWindow : [];
  return resolveRpcUrls({ query: fromQuery, stored, configured });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function addressField(label, address) {
  if (!address || address === ZERO_ADDRESS) {
    return `<dt>${label}</dt><dd><span class="none-value">none yet</span></dd>`;
  }
  return `<dt>${label}</dt><dd>
    <a class="addr" href="${BASESCAN}/address/${address}" target="_blank" rel="noopener noreferrer"
       title="${address}">${shorten(address)}</a>
    <button class="copy-btn" type="button" data-copy="${address}" aria-label="Copy ${label} address">Copy</button>
  </dd>`;
}

function hashField(label, hash) {
  if (!hash || hash === ZERO_HASH) return "";
  return `<dt>${label}</dt><dd>
    <span class="hash" title="${hash}">${shorten(hash, 10, 6)}</span>
    <button class="copy-btn" type="button" data-copy="${hash}" aria-label="Copy ${label}">Copy</button>
  </dd>`;
}

function taskCard(task, nowMs) {
  const kind = task.status === "Open"
    ? "is-open"
    : task.status === "Disputed"
      ? "is-disputed"
      : ACTIVE_STATUSES.has(task.status)
        ? "is-active"
        : "is-terminal";
  const settled = TERMINAL_STATUSES.has(task.status);
  const deadlinePast = task.deadline && task.deadline * 1000 < nowMs;
  const deadlineNote = settled
    ? ""
    : deadlinePast
      ? ` <span class="deadline-past">(passed)</span>`
      : "";
  const awardKnown = task.originalAwardRaw !== null && task.originalAwardRaw !== undefined;
  // Headline number is the nominal award when the posting log was read;
  // the locked remainder is always shown separately underneath, so a
  // settled task never reads as a 0 USDC task.
  const headline = awardKnown ? task.originalAwardRaw : task.amountRaw;
  const headlineLabel = awardKnown ? "original award" : "still locked";
  const awardField = awardKnown
    ? `<dt>Original award</dt><dd>${formatUsdc(task.originalAwardRaw)} USDC (nominal, from the TaskPosted log)</dd>`
    : `<dt>Original award</dt><dd><span class="none-value">not read (posting log unavailable)</span></dd>`;
  const lockedNote = settled
    ? "settled, escrow released"
    : task.amountRaw === 0n
      ? "nothing locked"
      : "held by the contract";
  const txLink = task.postedTxHash
    ? `<a href="${BASESCAN}/tx/${task.postedTxHash}" target="_blank" rel="noopener noreferrer">Posting tx on BaseScan</a>`
    : "";
  return `<article class="task-card ${kind}">
    <div class="task-head">
      <h2 class="task-id"><a href="${BASESCAN}/address/${CONTRACT_ADDRESS}#readContract"
        target="_blank" rel="noopener noreferrer"
        title="Open the contract read page on BaseScan and call getTask(${task.id})">Task #${task.id}</a></h2>
      <span class="amount-wrap">
        <span class="task-amount">${formatUsdc(headline)} <small>USDC</small></span>
        <span class="amount-label">${headlineLabel}</span>
      </span>
    </div>
    <p><span class="badge badge-${task.status.toLowerCase()}">${escapeHtml(task.status)}</span></p>
    <p class="task-deadline">
      Deadline <strong>${formatUtc(task.deadline)}</strong>
      (${formatRelative(task.deadline, nowMs)})${deadlineNote}
    </p>
    <dl class="task-fields">
      ${awardField}
      <dt>Still locked</dt><dd>${formatUsdc(task.amountRaw)} USDC (${lockedNote})</dd>
      ${addressField("Poster", task.poster)}
      ${addressField("Worker", task.worker)}
      ${hashField("Spec hash", task.specHash)}
      ${hashField("Result hash", task.resultHash)}
      <dt>Fee</dt><dd>${(task.feeBps / 100).toFixed(2)}% (${task.feeBps} bps, snapshotted at posting)</dd>
      <dt>Posted</dt><dd>${formatUtc(task.postedAt)} (${formatRelative(task.postedAt, nowMs)})${task.postedBlock ? `, block ${task.postedBlock.toLocaleString("en-US")}` : ""}</dd>
    </dl>
    <div class="task-foot">
      ${txLink}
      <a href="${BASESCAN}/address/${CONTRACT_ADDRESS}#readContract" target="_blank" rel="noopener noreferrer">Verify getTask(${task.id}) on BaseScan</a>
      <a href="${BASESCAN}/address/${CONTRACT_ADDRESS}" target="_blank" rel="noopener noreferrer">Contract on BaseScan</a>
    </div>
  </article>`;
}

function formatClock(ms) {
  return new Date(ms).toISOString().slice(11, 19) + " UTC";
}

function initBoard() {
  const els = {
    version: document.getElementById("stat-version"),
    total: document.getElementById("stat-total"),
    open: document.getElementById("stat-open"),
    escrowed: document.getElementById("stat-escrowed"),
    awarded: document.getElementById("stat-awarded"),
    block: document.getElementById("stat-block"),
    rpcStatus: document.getElementById("rpc-status"),
    refreshStatus: document.getElementById("refresh-status"),
    filters: document.getElementById("filters"),
    search: document.getElementById("search"),
    sort: document.getElementById("sort"),
    refresh: document.getElementById("refresh"),
    retry: document.getElementById("retry"),
    meta: document.getElementById("board-meta"),
    errorPanel: document.getElementById("error-panel"),
    errorMessage: document.getElementById("error-message"),
    warningPanel: document.getElementById("warning-panel"),
    grid: document.getElementById("task-grid"),
    empty: document.getElementById("empty-state"),
    emptyMessage: document.getElementById("empty-message"),
    demoBanner: document.getElementById("demo-banner"),
    rpcInput: document.getElementById("rpc-input"),
    rpcSave: document.getElementById("rpc-save"),
    rpcReset: document.getElementById("rpc-reset"),
    rpcNote: document.getElementById("rpc-note"),
  };
  const demo = new URLSearchParams(location.search).get("demo") === "1";
  els.demoBanner.hidden = !demo;

  const state = { board: null, filter: "All", loading: false, lastSuccessAt: null };

  function renderRpcSettings() {
    const stored = readStoredRpc();
    els.rpcInput.value = stored.custom[0] ?? "";
    els.rpcInput.placeholder = DEFAULT_RPC_URLS[0];
    els.rpcNote.textContent = stored.custom.length > 0
      ? `Saved endpoint tried first: ${hostOf(stored.custom[0])}. Stored in this browser only.`
      : stored.lastGood
        ? `Last endpoint that answered: ${hostOf(stored.lastGood)}. It is tried before the defaults.`
        : "Using the built-in public endpoints, in order, with failover.";
  }

  function renderFilters() {
    const tasks = state.board?.tasks ?? [];
    const counts = new Map();
    for (const task of tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
    const groupCount = (set) => tasks.filter((task) => set.has(task.status)).length;
    const options = ["All", "Active", "Settled", ...STATUS_NAMES.slice(1)];
    els.filters.innerHTML = options
      .map((name) => {
        const count = name === "All"
          ? tasks.length
          : name === "Active"
            ? groupCount(ACTIVE_STATUSES)
            : name === "Settled"
              ? groupCount(TERMINAL_STATUSES)
              : counts.get(name) ?? 0;
        const pressed = state.filter === name;
        const disabled = name !== "All" && count === 0 && !pressed;
        return `<button class="chip" type="button" data-filter="${name}"
          aria-pressed="${pressed}" ${disabled ? "disabled" : ""}>${name}<span class="chip-count">${count}</span></button>`;
      })
      .join("");
  }

  function render() {
    const board = state.board;
    renderFilters();
    if (!board) return;
    const nowMs = Date.now();
    els.version.textContent = board.version;
    els.total.textContent = String(Math.max(0, board.nextTaskId - 1));
    els.open.textContent = String(board.tasks.filter((t) => t.status === "Open").length);
    els.escrowed.textContent = formatUsdc(board.totalEscrowedRaw);
    const knownAwards = board.tasks.filter((t) => t.originalAwardRaw !== null && t.originalAwardRaw !== undefined);
    const awardedTotal = knownAwards.reduce((sum, t) => sum + t.originalAwardRaw, 0n);
    els.awarded.textContent = knownAwards.length > 0
      ? formatUsdc(awardedTotal) + (board.awardsComplete ? "" : " +")
      : "-";
    els.block.innerHTML = board.blockNumber
      ? `<a href="${BASESCAN}/block/${board.blockNumber}" target="_blank" rel="noopener noreferrer">${board.blockNumber.toLocaleString("en-US")}</a>`
      : "-";

    const visible = sortTasks(
      filterTasks(board.tasks, { status: state.filter, query: els.search.value }),
      els.sort.value,
    );
    els.grid.innerHTML = visible.map((task) => taskCard(task, nowMs)).join("");
    els.empty.hidden = visible.length > 0;
    if (visible.length === 0) {
      els.emptyMessage.textContent = board.tasks.length === 0
        ? "No tasks have been posted to this contract yet."
        : "Try a different status filter or search term.";
    }
    const fallbackNote = board.failedUrls?.length > 0
      ? ` - fallback after ${board.failedUrls.map(hostOf).join(", ")} failed`
      : "";
    els.meta.textContent =
      `Showing ${visible.length} of ${board.tasks.length} tasks` +
      (board.truncated ? ` (latest ${MAX_TASKS_PER_LOAD} only)` : "") +
      (board.blockNumber ? ` - pinned at block ${board.blockNumber.toLocaleString("en-US")}` : "") +
      ` - last successful refresh ${formatClock(board.fetchedAt)}` +
      ` - source: ${demo ? "demo fixture" : hostOf(board.rpcUrl)}` +
      (demo ? "" : ` via ${board.readVia}`) +
      fallbackNote;
    const warnings = [];
    if (board.failedIds.length > 0) {
      warnings.push(
        `Some tasks could not be read and are missing below: ${board.failedIds.map((id) => "#" + id).join(", ")}. Refresh to try again.`,
      );
    }
    if (!board.awardsComplete && board.tasks.length > 0) {
      warnings.push(
        "Some original awards could not be read from TaskPosted logs; those cards show the locked amount only.",
      );
    }
    els.warningPanel.hidden = warnings.length === 0;
    els.warningPanel.textContent = warnings.join(" ");
  }

  async function load() {
    if (state.loading) return;
    state.loading = true;
    els.refresh.disabled = true;
    els.errorPanel.hidden = true;
    els.rpcStatus.classList.remove("is-error");
    if (!state.board) {
      els.grid.innerHTML = '<div class="skeleton" aria-hidden="true"></div>'.repeat(4);
      els.meta.textContent = "Loading tasks from Base...";
    }
    els.rpcStatus.textContent = demo
      ? "Demo fixture mode. No RPC calls are made."
      : "Reading SICEscrow on Base mainnet...";
    try {
      state.board = demo ? demoBoard() : await fetchBoard({ rpcUrls: configuredRpcUrls() });
      state.lastSuccessAt = state.board.fetchedAt;
      if (!demo) {
        const stored = readStoredRpc();
        writeStoredRpc({ custom: stored.custom, lastGood: state.board.rpcUrl });
        renderRpcSettings();
      }
      els.rpcStatus.textContent = demo
        ? "Demo fixture mode. No RPC calls are made."
        : `Connected via ${hostOf(state.board.rpcUrl)} (${state.board.readVia}), pinned at block ${state.board.blockNumber.toLocaleString("en-US")}. Read-only, no wallet needed.`;
      els.refreshStatus.textContent =
        `Last successful refresh: ${formatClock(state.lastSuccessAt)}` +
        (state.board.blockNumber ? ` at block ${state.board.blockNumber.toLocaleString("en-US")}` : "") +
        ".";
      els.refreshStatus.classList.remove("is-error");
      render();
    } catch (error) {
      // Keep any previously loaded board on screen; only replace it with an
      // error panel when there is nothing to show. The last successful
      // refresh time stays visible so stale data is never passed off as new.
      els.rpcStatus.textContent = "RPC read failed. See the message below.";
      els.rpcStatus.classList.add("is-error");
      els.errorMessage.textContent = error.message;
      els.errorPanel.hidden = false;
      if (!state.board) {
        els.grid.innerHTML = "";
        els.meta.textContent = "No task data loaded yet.";
        els.refreshStatus.textContent = "No successful refresh yet in this session.";
        renderFilters();
      } else {
        els.refreshStatus.textContent =
          `Refresh failed at ${formatClock(Date.now())}. Showing data from the last successful refresh, ${formatClock(state.lastSuccessAt)} at block ${state.board.blockNumber.toLocaleString("en-US")}.`;
        els.refreshStatus.classList.add("is-error");
      }
    } finally {
      state.loading = false;
      els.refresh.disabled = false;
    }
  }

  els.filters.addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button || button.disabled) return;
    state.filter = button.dataset.filter;
    render();
  });
  els.search.addEventListener("input", render);
  els.sort.addEventListener("change", render);
  els.refresh.addEventListener("click", load);
  els.retry.addEventListener("click", load);
  els.rpcSave.addEventListener("click", () => {
    const value = els.rpcInput.value.trim();
    if (!isUsableRpcUrl(value)) {
      els.rpcNote.textContent = "That is not a usable endpoint. Use an https:// URL (http:// only for localhost).";
      els.rpcNote.classList.add("is-error");
      return;
    }
    els.rpcNote.classList.remove("is-error");
    const stored = readStoredRpc();
    writeStoredRpc({ custom: [value], lastGood: stored.lastGood });
    renderRpcSettings();
    load();
  });
  els.rpcReset.addEventListener("click", () => {
    try {
      localStorage.removeItem(RPC_STORAGE_KEY);
    } catch {
      // Nothing to reset if storage is unavailable.
    }
    els.rpcNote.classList.remove("is-error");
    renderRpcSettings();
    load();
  });
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-copy]");
    if (!button) return;
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      const original = button.textContent;
      button.textContent = "Copied";
      setTimeout(() => { button.textContent = original; }, 1400);
    } catch {
      button.textContent = "Copy failed";
    }
  });
  // Relative labels stay honest without hammering the RPC: re-render the
  // cached board once a minute, refetch only on demand.
  setInterval(() => { if (state.board) render(); }, 60000);

  renderRpcSettings();
  load();
}

if (typeof document !== "undefined") {
  initBoard();
}
