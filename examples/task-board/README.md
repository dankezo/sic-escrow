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

For every task: id, status name, deadline in UTC plus a relative label
(for example "in 3 days"), poster, worker, and specHash. It also shows
the result hash when one exists, the fee rate snapshotted at posting, the
contract address, the on-chain contract version (`VERSION()`), the total
USDC still locked (`totalEscrowed()`), the nominal total awarded, the
pinned block the board was read at, and when the last successful refresh
happened. A failed refresh keeps the previous board and says so, with the
time of that last success, instead of passing stale data off as new.

Two amounts are kept apart on every card, because the contract has two
different numbers:

- **Original award**: the nominal USDC the task was posted with, decoded
  from its `TaskPosted` log, with a link to the posting transaction.
- **Still locked**: `getTask(id).amount`, the escrow the contract holds
  right now. Settlement zeroes this field, so an accepted task shows its
  real award next to "0 USDC still locked (settled, escrow released)",
  never as a 0 USDC task. If the posting log cannot be read, the card
  says the award was not read instead of guessing.

Open tasks are visually distinct (green rail, raised card, "Open" badge).
Assigned and submitted tasks use a blue rail, disputed tasks amber, and
terminal tasks (accepted, refunded, resolved, cancelled) are muted.
Filter chips narrow the board by status group (All, Active, Settled) or
by individual status, with live counts, and there is a search box (id,
address, or hash) plus sorting (active first, newest, deadline, award).

Each task links to its posting transaction and to the contract on
BaseScan, where `getTask(id)` can be verified under "Read Contract". The
pinned block links to its BaseScan block page. Poster and worker
addresses link to their BaseScan pages, and every address and hash has a
copy button.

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

Every refresh pins one block first (`eth_getBlockByNumber("latest")`,
then three blocks behind the head so reads do not race node lag on the
exact head block), and every later read names that block: metadata, tasks,
and logs all come from the same chain state, and the UI shows the pinned
block with a BaseScan link. Task reads go through Multicall3
`aggregate3` (`0xcA11bde05977b3631167028862bE2a173976CA11`) in a single
`eth_call` per chunk of up to 50, with per-call `allowFailure` so one
reverting task cannot blank the rest. If Multicall3 is unavailable on an
endpoint, the board falls back to a JSON-RPC batch at the same pinned
block, then to individual calls with bounded concurrency (4 at a time),
and the UI names which path served the read.

Original awards come from `TaskPosted` logs. The posting block of each
task is located by binary search over block timestamps (batched, about
27 rounds for the whole board), which stays correct whatever the current
Base block time is, and the log scan then covers a window of 33 blocks
around it, far under public `eth_getLogs` range caps. Endpoint limits
differ by method in practice (one public endpoint rate-limits
`eth_getLogs`, another refuses archive block lookups, a third caps log
range and batch size), so the block search and the log scan fail over
across endpoints independently. A log failure never blanks the board:
affected cards mark the award as not read.

There is no background polling. The board refetches only when you press
Refresh, and relative time labels re-render from cached data once a
minute. To protect public RPCs, a single load reads at most the latest
200 tasks and says so in the UI if older tasks were skipped.

RPC failures are handled in layers:

1. HTTP 429, 5xx, timeouts, and network errors retry on the same endpoint
   with exponential backoff, honoring `Retry-After` when present.
2. If an endpoint keeps failing, the next configured endpoint is tried
   (failover), and the UI names the endpoints that failed first.
3. Multicall3, JSON-RPC batch, and single-call fallbacks as above.
4. If one `getTask` call fails, the rest of the board still renders and a
   warning names the missing task ids.
5. If everything fails, a clear error panel offers a retry button. A
   previously loaded board stays on screen, labelled with its pinned
   block and last successful refresh time, instead of blanking.

## Configure the RPC

Default endpoints, tried in order:

1. `https://mainnet.base.org`
2. `https://base-rpc.publicnode.com`
3. `https://base.drpc.org`

To use your own, pick any of these:

- The RPC settings row on the page: save an endpoint and it is kept in
  `localStorage` in your browser and tried first on the next visit. The
  last endpoint that answered is also remembered and tried before the
  defaults. Reset clears both.
- URL parameter (repeatable, tried before the defaults, and remembered
  the same way): `index.html?rpc=https://your-rpc.example`
- Edit `DEFAULT_RPC_URLS` at the top of `app.js`.
- Set `window.SIC_TASK_BOARD_CONFIG = { rpcUrls: ["https://..."] }` in a
  script tag before `app.js` loads.

Endpoint order: `?rpc=` values, then the saved endpoint, then the last
endpoint that answered, then page config, then the defaults.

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
status-group filtering, award sorting, Multicall3 encode/decode
cross-checked against an independent test-side codec, TaskPosted log
decoding, RPC persistence order, block pinning on every call, Multicall3
read path, batch fallback, award attachment, log-failure degradation,
429 failover, total-failure error) use a mocked RPC and need no network:

```sh
node test.mjs
```

Live check against the real contract (read-only `eth_call` only):

```sh
node test.mjs --live
```

### Documented live check, 2026-12-13 UTC

Run against `0x6a156bb17046cb941b79ac7691b242163f98a472` via
`https://mainnet.base.org` (Multicall3 read path, awards via log failover):

```text
VERSION()       = SICEscrow-0.3.0
pinned block    = 69754276
read via        = multicall3 on https://mainnet.base.org
nextTaskId()    = 5
totalEscrowed() = 0 USDC still locked
awards complete = true
task #1: Accepted, award 1 USDC nominal, 0 USDC still locked, posting tx 0xa240af38d71b27f58f2142eb972a50d32545d3475e60425283f476dfb201481e
task #2: Accepted, award 5 USDC nominal, 0 USDC still locked, posting tx 0x8ea6660e0d08eda190e46a6ab3902e4b093d874dcafaf5caca50af816a106bb5
task #3: Accepted, award 5 USDC nominal, 0 USDC still locked, posting tx 0xf2904ece68f769d0bb53a7cb348664e84fb78356a2c44dd87f655c85bada3122
task #4: Accepted, award 5 USDC nominal, 0 USDC still locked, posting tx 0x661c151552a7de1215175a13ef5613e76a0a19fe801ffa4c77247318773d868f
```

Tasks 1 to 4 exist and are all Accepted at check time, which is why the
live board currently shows settled cards and an open count of 0. The
locked amounts read 0 because settlement zeroes the escrow field; the
nominal awards above come from the `TaskPosted` logs and are what the
cards headline. Use `?demo=1` to see the open and in-progress styling, or
post a new task and refresh.

Manual check: open the page, confirm the header shows version
`SICEscrow-0.3.0`, 4 tasks posted, 16 USDC awarded (nominal), 0 still
locked, and a pinned block; click the Settled filter chip, search for
`93be` to isolate task 2, and follow its posting-tx BaseScan link and the
contract Read Contract link to compare `getTask(2)` field by field.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Page structure |
| `styles.css` | Styling, light and dark, responsive |
| `app.js` | RPC client, ABI decoding, rendering, demo fixture |
| `test.mjs` | Offline checks plus optional live check |
| `README.md` | This file |
