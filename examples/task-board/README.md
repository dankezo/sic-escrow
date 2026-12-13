# SIC Task Board

A read-only web page that shows SICEscrow tasks straight from Base mainnet,
so anyone can see what is open, what is in progress, and what has been
settled, without reading raw contract calls.

- Contract: `0x6a156bb17046cb941b79ac7691b242163f98a472` on Base mainnet
- Static HTML, CSS, and JavaScript. No build step, no dependencies.
- No wallet connect, no keys, no backend, no tracking, and no third-party
  scripts. The only network calls are JSON-RPC reads to a public Base RPC
  and links out to BaseScan.
- MIT licensed, same as the rest of this repository.

## What it shows

For every task: id, status name, escrow amount in USDC, deadline in UTC
plus a relative label (for example "in 3 days"), poster, worker, and
specHash. It also shows the result hash when one exists, the fee rate
snapshotted at posting, the contract address, the on-chain contract
version (`VERSION()`), and the total USDC currently in escrow
(`totalEscrowed()`).

Open tasks are visually distinct (green rail, raised card, "Open" badge).
Assigned and submitted tasks use a blue rail, disputed tasks amber, and
terminal tasks (accepted, refunded, resolved, cancelled) are muted.
Filter chips narrow the board by status with live counts, and there is a
search box (id, address, or hash) plus sorting (active first, newest,
deadline, amount).

One contract detail worth knowing: `amount` is the escrow still held for
the task. The contract zeroes it when a task settles, so accepted,
refunded, resolved, and cancelled tasks show 0 USDC remaining. That is
the live contract state, not missing data.

Each task links to the contract on BaseScan, where `getTask(id)` can be
verified under "Read Contract". Poster and worker addresses link to their
BaseScan pages, and every address and hash has a copy button.

## How it reads the chain

The ABI was verified against `src/SICEscrow.sol` in this repository:

| Call | Returns |
| --- | --- |
| `VERSION()` | string, for example `SICEscrow-0.3.0` |
| `nextTaskId()` | uint256, first task id is 1 |
| `totalEscrowed()` | uint256, raw USDC units (6 decimals) |
| `getTask(id)` | poster, worker, amount, deadline, postedAt, submittedAt, feeBpsSnapshot, status, specHash, resultHash, disputeReasonHash |

Status enum, in contract order: `None`, `Open`, `Assigned`, `Submitted`,
`Disputed`, `Accepted`, `Refunded`, `Resolved`, `Cancelled`.

Reads are batched JSON-RPC `eth_call` requests: one batch for the contract
metadata, then `getTask` batches of up to 50. There is no background
polling. The board refetches only when you press Refresh, and relative
time labels re-render from cached data once a minute. To protect public
RPCs, a single load reads at most the latest 200 tasks and says so in the
UI if older tasks were skipped.

RPC failures are handled in layers:

1. HTTP 429, 5xx, timeouts, and network errors retry on the same endpoint
   with exponential backoff, honoring `Retry-After` when present.
2. If an endpoint keeps failing, the next configured endpoint is tried.
3. If an endpoint rejects JSON-RPC batches, the board falls back to
   individual calls with bounded concurrency (4 at a time).
4. If one `getTask` call fails, the rest of the board still renders and a
   warning names the missing task ids.
5. If everything fails, a clear error panel offers a retry button. A
   previously loaded board stays on screen instead of blanking.

## Configure the RPC

Default endpoints, tried in order:

1. `https://mainnet.base.org`
2. `https://base-rpc.publicnode.com`
3. `https://base.drpc.org`

To use your own, pick any of these:

- URL parameter (repeatable, tried before the defaults):
  `index.html?rpc=https://your-rpc.example`
- Edit `DEFAULT_RPC_URLS` at the top of `app.js`.
- Set `window.SIC_TASK_BOARD_CONFIG = { rpcUrls: ["https://..."] }` in a
  script tag before `app.js` loads.

Only `https://` endpoints are accepted from the URL, plus `http://` on
localhost for local development. No API key is required by the defaults;
if you configure an endpoint that needs one, that is your own key in your
own deployment, never commit it.

Add `?demo=1` to preview the layout with clearly labelled sample data
(useful for reviewing the open-task styling when no task is open on-chain).
Demo mode makes no RPC calls.

## Run locally

Any static file server works. From the repository root:

```sh
cd examples/task-board
python3 -m http.server 8000
# open http://localhost:8000
```

Opening `index.html` directly from disk also works in most browsers, but a
local server is the reliable option because `app.js` is an ES module.

## Deploy on GitHub Pages

The folder is hostable as-is:

1. Push the repository (or a fork) to GitHub.
2. In the repository, open Settings, then Pages.
3. Under "Build and deployment", choose "Deploy from a branch", select
   your branch and the `/ (root)` folder, and save.
4. The board is then served at
   `https://<owner>.github.io/<repo>/examples/task-board/`.

No build action, secrets, or environment variables are needed. The same
folder also works unchanged on any static host (Netlify, Cloudflare Pages,
IPFS gateways, plain nginx).

## Test

Offline checks (decoding, status names, USDC formatting, deadlines,
filtering, sorting, batched RPC, 429 fallback, total-failure error) use a
mocked RPC and need no network:

```sh
node test.mjs
```

Live check against the real contract (read-only `eth_call` only):

```sh
node test.mjs --live
```

### Documented live check, 2026-12-12 UTC

Run against `0x6a156bb17046cb941b79ac7691b242163f98a472` via
`https://mainnet.base.org`:

```text
VERSION()       = SICEscrow-0.3.0
nextTaskId()    = 5
totalEscrowed() = 0 USDC
task #1: Accepted, 0 USDC remaining, deadline 2026-12-04 08:48 UTC, poster 0xbfca846b085c94c490488d036735ce903da2faaa, worker 0xbea03ee7f9fbea92b5443f3deedec2fb7e0c4615
task #2: Accepted, 0 USDC remaining, deadline 2026-12-19 15:33 UTC, poster 0xbfca846b085c94c490488d036735ce903da2faaa, worker 0x93be7f04de2fd79379f910f598d13e16e5d8e867
task #3: Accepted, 0 USDC remaining, deadline 2026-12-19 15:33 UTC, poster 0xbfca846b085c94c490488d036735ce903da2faaa, worker 0x1088eb47b6fb18160c68be204c1e628c3fd4e8f1
task #4: Accepted, 0 USDC remaining, deadline 2026-12-19 15:33 UTC, poster 0xbfca846b085c94c490488d036735ce903da2faaa, worker 0x1088eb47b6fb18160c68be204c1e628c3fd4e8f1
```

Tasks 1 to 4 exist and are all Accepted at check time, which is why the
live board currently shows completed cards and an open count of 0. The
amounts read 0 because settlement zeroes the escrow field (see above).
Use `?demo=1` to see the open and in-progress styling, or post a new task
and refresh.

Manual check: open the page, confirm the header shows version
`SICEscrow-0.3.0` and 4 tasks posted, click the Accepted filter chip,
search for `93be` to isolate task 2, and follow a BaseScan link to compare
`getTask(2)` field by field.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Page structure |
| `styles.css` | Styling, light and dark, responsive |
| `app.js` | RPC client, ABI decoding, rendering, demo fixture |
| `test.mjs` | Offline checks plus optional live check |
| `README.md` | This file |
