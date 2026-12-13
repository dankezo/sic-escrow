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
//      module loads.
// Add ?demo=1 to preview the layout with sample data instead of live reads.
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
};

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
  };
}

export function encodeGetTask(id) {
  return SELECTORS.getTask + BigInt(id).toString(16).padStart(64, "0");
}

export function filterTasks(tasks, { status = "All", query = "" } = {}) {
  const needle = query.trim().toLowerCase();
  return tasks.filter((task) => {
    if (status !== "All" && task.status !== status) return false;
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
    sorted.sort((a, b) => (b.amountRaw > a.amountRaw ? 1 : b.amountRaw < a.amountRaw ? -1 : b.id - a.id));
  } else {
    // Active first: open tasks by soonest deadline, then other active work,
    // then terminal tasks newest first.
    const rank = (task) =>
      task.status === "Open" ? 0 : ACTIVE_STATUSES.has(task.status) ? 1 : 2;
    sorted.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? b.id - a.id : byDeadline(a, b)));
  }
  return sorted;
}

// ---------------------------------------------------------------------------
// JSON-RPC layer: batched eth_call, timeout, backoff, endpoint fallback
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

function ethCall(id, data) {
  return {
    jsonrpc: "2.0",
    id,
    method: "eth_call",
    params: [{ to: CONTRACT_ADDRESS, data }, "latest"],
  };
}

/**
 * Run a batch of eth_calls in one HTTP request. Returns a Map of id to
 * result hex. Per-call JSON-RPC errors land in `errors` instead of throwing,
 * so one bad task cannot blank the whole board. Throws RpcError only for
 * transport-level failure or when the endpoint rejects batching outright.
 */
export async function rpcBatch(url, calls, fetchImpl = fetch) {
  const payload = calls.map((call) => ethCall(call.id, call.data));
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

async function rpcSingleCalls(url, calls, fetchImpl) {
  // Fallback for endpoints without batch support: small bounded concurrency.
  const results = new Map();
  const errors = new Map();
  let index = 0;
  async function worker() {
    while (index < calls.length) {
      const call = calls[index++];
      const body = await rpcRequest(url, ethCall(call.id, call.data), fetchImpl);
      if (body?.error) errors.set(call.id, body.error.message || "eth_call failed");
      else results.set(call.id, body.result);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, calls.length) }, worker));
  return { results, errors };
}

async function callGroup(url, calls, fetchImpl) {
  try {
    return await rpcBatch(url, calls, fetchImpl);
  } catch (error) {
    if (error instanceof RpcError && error.status === "no-batch") {
      return rpcSingleCalls(url, calls, fetchImpl);
    }
    throw error;
  }
}

async function loadFromRpc(url, fetchImpl) {
  const meta = await callGroup(
    url,
    [
      { id: "version", data: SELECTORS.version },
      { id: "nextTaskId", data: SELECTORS.nextTaskId },
      { id: "totalEscrowed", data: SELECTORS.totalEscrowed },
    ],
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
  for (let start = 0; start < ids.length; start += BATCH_CHUNK) {
    const chunk = ids.slice(start, start + BATCH_CHUNK);
    const { results, errors } = await callGroup(
      url,
      chunk.map((id) => ({ id, data: encodeGetTask(id) })),
      fetchImpl,
    );
    for (const id of chunk) {
      if (errors.has(id) || !results.has(id)) {
        failedIds.push(id);
        continue;
      }
      try {
        tasks.push(decodeTask(id, results.get(id)));
      } catch {
        failedIds.push(id);
      }
    }
  }

  return {
    version,
    nextTaskId,
    totalEscrowedRaw,
    tasks,
    failedIds,
    truncated: firstId > 1,
    rpcUrl: url,
    fetchedAt: Date.now(),
  };
}

/**
 * Load the board, trying each RPC in order. Retryable failures (429, 5xx,
 * timeout, network) get exponential backoff on the same endpoint first,
 * then the next endpoint is tried.
 */
export async function fetchBoard({
  rpcUrls = DEFAULT_RPC_URLS,
  fetchImpl = fetch,
  sleepImpl = sleep,
  attemptsPerRpc = 2,
} = {}) {
  const failures = [];
  for (const url of rpcUrls) {
    for (let attempt = 0; attempt < attemptsPerRpc; attempt++) {
      try {
        return await loadFromRpc(url, fetchImpl);
      } catch (error) {
        failures.push(error.message);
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
  const sample = (id, status, amount, deadlineDays, worker) => ({
    id,
    poster: "0xbfca846b085c94c490488d036735ce903da2faaa",
    worker: worker ?? ZERO_ADDRESS,
    amountRaw: BigInt(Math.round(amount * 1e6)),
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
      sample(1, "Accepted", 0, -3, "0xbea03ee7f9fbea92b5443f3deedec2fb7e0c4615"),
      sample(2, "Open", 15, 5),
      sample(3, "Assigned", 25, 2, "0x93be7f04de2fd79379f910f598d13e16e5d8e867"),
      sample(4, "Submitted", 2.5, 1, "0x1088eb47b6fb18160c68be204c1e628c3fd4e8f1"),
      sample(5, "Open", 10, 9),
    ],
    failedIds: [],
    truncated: false,
    rpcUrl: "demo fixture",
    fetchedAt: nowMs,
  };
}

// ---------------------------------------------------------------------------
// Browser UI (skipped when imported by test.mjs under Node)
// ---------------------------------------------------------------------------

function configuredRpcUrls() {
  const params = new URLSearchParams(location.search);
  const fromQuery = params.getAll("rpc").filter(isUsableRpcUrl);
  const fromWindow = window.SIC_TASK_BOARD_CONFIG?.rpcUrls;
  const configured = Array.isArray(fromWindow) ? fromWindow.filter(isUsableRpcUrl) : [];
  return [...fromQuery, ...configured, ...DEFAULT_RPC_URLS].filter(
    (url, index, all) => all.indexOf(url) === index,
  );
}

function isUsableRpcUrl(url) {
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
  const deadlinePast = task.deadline && task.deadline * 1000 < nowMs;
  const deadlineNote = TERMINAL_STATUSES.has(task.status)
    ? ""
    : deadlinePast
      ? ` <span class="deadline-past">(passed)</span>`
      : "";
  return `<article class="task-card ${kind}">
    <div class="task-head">
      <h2 class="task-id"><a href="${BASESCAN}/address/${CONTRACT_ADDRESS}#readContract"
        target="_blank" rel="noopener noreferrer"
        title="Open the contract read page on BaseScan and call getTask(${task.id})">Task #${task.id}</a></h2>
      <span class="task-amount">${formatUsdc(task.amountRaw)} <small>USDC</small></span>
    </div>
    <p><span class="badge badge-${task.status.toLowerCase()}">${escapeHtml(task.status)}</span></p>
    <p class="task-deadline">
      Deadline <strong>${formatUtc(task.deadline)}</strong>
      (${formatRelative(task.deadline, nowMs)})${deadlineNote}
    </p>
    <dl class="task-fields">
      ${addressField("Poster", task.poster)}
      ${addressField("Worker", task.worker)}
      ${hashField("Spec hash", task.specHash)}
      ${hashField("Result hash", task.resultHash)}
      <dt>Fee</dt><dd>${(task.feeBps / 100).toFixed(2)}% (${task.feeBps} bps, snapshotted at posting)</dd>
      <dt>Posted</dt><dd>${formatUtc(task.postedAt)} (${formatRelative(task.postedAt, nowMs)})</dd>
    </dl>
    <div class="task-foot">
      <a href="${BASESCAN}/address/${CONTRACT_ADDRESS}#readContract" target="_blank" rel="noopener noreferrer">Verify getTask(${task.id}) on BaseScan</a>
      <a href="${BASESCAN}/address/${CONTRACT_ADDRESS}" target="_blank" rel="noopener noreferrer">Contract on BaseScan</a>
    </div>
  </article>`;
}

function initBoard() {
  const els = {
    version: document.getElementById("stat-version"),
    total: document.getElementById("stat-total"),
    open: document.getElementById("stat-open"),
    escrowed: document.getElementById("stat-escrowed"),
    rpcStatus: document.getElementById("rpc-status"),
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
  };
  const demo = new URLSearchParams(location.search).get("demo") === "1";
  els.demoBanner.hidden = !demo;

  const state = { board: null, filter: "All", loading: false };

  function renderFilters() {
    const tasks = state.board?.tasks ?? [];
    const counts = new Map();
    for (const task of tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
    const options = ["All", ...STATUS_NAMES.slice(1)];
    els.filters.innerHTML = options
      .map((name) => {
        const count = name === "All" ? tasks.length : counts.get(name) ?? 0;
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
    const updated = new Date(board.fetchedAt).toISOString().slice(11, 19);
    els.meta.textContent =
      `Showing ${visible.length} of ${board.tasks.length} tasks` +
      (board.truncated ? ` (latest ${MAX_TASKS_PER_LOAD} only)` : "") +
      ` - updated ${updated} UTC - source: ${demo ? "demo fixture" : hostOf(board.rpcUrl)}`;
    if (board.failedIds.length > 0) {
      els.warningPanel.hidden = false;
      els.warningPanel.textContent =
        `Some tasks could not be read and are missing below: ${board.failedIds.map((id) => "#" + id).join(", ")}. Refresh to try again.`;
    } else {
      els.warningPanel.hidden = true;
    }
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
      els.rpcStatus.textContent = demo
        ? "Demo fixture mode. No RPC calls are made."
        : `Connected via ${hostOf(state.board.rpcUrl)} - batched read-only eth_call, no wallet needed.`;
      render();
    } catch (error) {
      // Keep any previously loaded board on screen; only replace it with an
      // error panel when there is nothing to show.
      els.rpcStatus.textContent = "RPC read failed. See the message below.";
      els.rpcStatus.classList.add("is-error");
      els.errorMessage.textContent = error.message;
      els.errorPanel.hidden = false;
      if (!state.board) {
        els.grid.innerHTML = "";
        els.meta.textContent = "No task data loaded yet.";
        renderFilters();
      } else {
        els.meta.textContent += " Refresh failed, showing the last loaded data.";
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

  load();
}

if (typeof document !== "undefined") {
  initBoard();
}
