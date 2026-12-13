// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SICEscrowV04} from "../contracts/SICEscrowV04.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

/// @notice USDC stand-in with a Circle-style blocklist: transfers to or from a
///         blocked address revert. Used for the blocklisted-worker and
///         blocklisted-fee-recipient recovery paths in docs/design/v0.4.md.
contract BlocklistUSDC is ERC20 {
    mapping(address => bool) public blocked;

    constructor() ERC20("Blocklist USDC (test)", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setBlocked(address account, bool value) external {
        blocked[account] = value;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[from] && !blocked[to], "BlocklistUSDC: blocked");
        super._update(from, to, value);
    }
}

/// @notice Minimal EIP-1271 contract wallet: an owner key signs, the wallet
///         contract is the account that holds balances and claimable credit.
contract ContractWallet1271 {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4) {
        return ECDSA.recover(hash, signature) == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function submit(SICEscrowV04 escrow, uint256 taskId, bytes32 resultHash) external {
        escrow.submitResult(taskId, resultHash);
    }

    function pull(SICEscrowV04 escrow, address to, uint256 amount) external {
        escrow.claim(to, amount);
    }
}

/// @notice Covers the test plan in docs/design/v0.4.md plus the reproducing
///         tests for the findings in docs/reviews/v0.4-test-report.md.
///         Finding tests assert the CURRENT behavior so they stay green and
///         flip red the day the behavior is fixed.
contract SICEscrowV04Test is Test {
    uint256 internal constant ONE = 1e6;
    uint64 internal constant REVIEW = 3 days;

    BlocklistUSDC internal usdc;
    SICEscrowV04 internal escrow;

    address internal poster = makeAddr("poster");
    address internal worker = makeAddr("worker");
    address internal worker2 = makeAddr("worker2");
    address internal treasury = makeAddr("treasury");
    address internal arbiter = makeAddr("arbiter");
    address internal taskArbiter = makeAddr("taskArbiter");
    address internal alternate = makeAddr("alternate");
    address internal stranger = makeAddr("stranger");

    uint256 internal workerKey = 0xA11CE;
    address internal signingWorker;

    function setUp() public {
        signingWorker = vm.addr(workerKey);
        usdc = new BlocklistUSDC();
        escrow = new SICEscrowV04(address(usdc), treasury, arbiter, 50, REVIEW, false);
        usdc.mint(poster, 10_000 * ONE);
        vm.prank(poster);
        usdc.approve(address(escrow), type(uint256).max);
    }

    function _deadline() internal view returns (uint64) {
        return uint64(block.timestamp + 7 days);
    }

    function _postAndSubmit(uint256 amount, address worker_) internal returns (uint256 taskId) {
        vm.prank(poster);
        taskId = escrow.postAndAssign(amount, _deadline(), keccak256("spec"), worker_, address(0));
        vm.prank(worker_);
        escrow.submitResult(taskId, keccak256("result"));
    }

    // --- Design test plan: pull-based settlement ---------------------------

    function test_accept_creditsPullBalances_claimPays() public {
        uint256 taskId = _postAndSubmit(ONE, worker);
        vm.prank(poster);
        escrow.acceptTask(taskId);

        assertEq(escrow.claimable(worker), 995_000);
        assertEq(escrow.claimable(treasury), 5_000);
        assertEq(escrow.totalEscrowed(), 0);
        assertEq(escrow.claimableTotal(), ONE);
        assertEq(usdc.balanceOf(worker), 0, "no USDC moves at accept time");

        vm.prank(worker);
        escrow.claim(worker, 995_000);
        vm.prank(treasury);
        escrow.claim(treasury, 5_000);
        assertEq(usdc.balanceOf(worker), 995_000);
        assertEq(usdc.balanceOf(treasury), 5_000);
        assertEq(escrow.claimableTotal(), 0);
    }

    function test_blocklistedFeeRecipient_doesNotStopAcceptOrWorkerClaim() public {
        usdc.setBlocked(treasury, true);
        uint256 taskId = _postAndSubmit(ONE, worker);
        vm.prank(poster);
        escrow.acceptTask(taskId);

        vm.prank(worker);
        escrow.claim(worker, 995_000);
        assertEq(usdc.balanceOf(worker), 995_000);

        // Treasury cannot receive at its own address but can name another.
        vm.prank(treasury);
        vm.expectRevert();
        escrow.claim(treasury, 5_000);
        vm.prank(treasury);
        escrow.claim(alternate, 5_000);
        assertEq(usdc.balanceOf(alternate), 5_000);
    }

    function test_blocklistedWorker_finalizeCredits_claimForAlternatePays() public {
        uint256 taskId = _postAndSubmit(100 * ONE, signingWorker);
        vm.warp(block.timestamp + REVIEW);
        usdc.setBlocked(signingWorker, true);

        escrow.finalizeTask(taskId);
        assertEq(escrow.claimable(signingWorker), 99_500_000);
        assertEq(escrow.claimable(treasury), 500_000);

        vm.prank(signingWorker);
        vm.expectRevert();
        escrow.claim(signingWorker, 99_500_000);

        uint64 expiry = uint64(block.timestamp + 1 days);
        bytes32 digest = escrow.claimDigest(signingWorker, alternate, 99_500_000, expiry);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(workerKey, digest);
        escrow.claimFor(signingWorker, alternate, 99_500_000, expiry, abi.encodePacked(r, s, v));
        assertEq(usdc.balanceOf(alternate), 99_500_000);

        vm.prank(treasury);
        escrow.claim(treasury, 500_000);
        assertEq(usdc.balanceOf(treasury), 500_000);
    }

    function test_claimFor_expiredSignatureReverts_nonceNotConsumed() public {
        uint256 taskId = _postAndSubmit(ONE, signingWorker);
        vm.prank(poster);
        escrow.acceptTask(taskId);

        uint64 expiry = uint64(block.timestamp + 1 hours);
        bytes32 digest = escrow.claimDigest(signingWorker, alternate, 995_000, expiry);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(workerKey, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(SICEscrowV04.ClaimExpired.selector);
        escrow.claimFor(signingWorker, alternate, 995_000, expiry, sig);
        assertEq(escrow.claimNonce(signingWorker), 0);
        assertEq(escrow.claimable(signingWorker), 995_000);
    }

    function test_claimFor_usedSignatureCannotReplayOrRedirect() public {
        uint256 taskId = _postAndSubmit(ONE, signingWorker);
        vm.prank(poster);
        escrow.acceptTask(taskId);

        uint64 expiry = uint64(block.timestamp + 1 days);
        bytes32 digest = escrow.claimDigest(signingWorker, alternate, 400_000, expiry);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(workerKey, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        escrow.claimFor(signingWorker, alternate, 400_000, expiry, sig);
        assertEq(usdc.balanceOf(alternate), 400_000);

        vm.expectRevert(SICEscrowV04.BadClaimSignature.selector);
        escrow.claimFor(signingWorker, alternate, 400_000, expiry, sig);

        vm.expectRevert(SICEscrowV04.BadClaimSignature.selector);
        escrow.claimFor(signingWorker, stranger, 400_000, expiry, sig);
    }

    // --- Design test plan: per-task arbiter --------------------------------

    function test_perTaskArbiter_onlyThatAddressResolves_zeroShareNoFee() public {
        vm.prank(poster);
        uint256 taskId = escrow.postAndAssign(ONE, _deadline(), keccak256("spec"), worker, taskArbiter);
        vm.prank(worker);
        escrow.submitResult(taskId, keccak256("result"));
        vm.prank(poster);
        escrow.disputeTask(taskId, keccak256("reason"));

        vm.prank(arbiter);
        vm.expectRevert(SICEscrowV04.NotArbiter.selector);
        escrow.resolveDispute(taskId, 0);

        vm.prank(taskArbiter);
        escrow.resolveDispute(taskId, 0);
        assertEq(escrow.claimable(poster), ONE);
        assertEq(escrow.claimable(worker), 0);
        assertEq(escrow.claimable(treasury), 0, "zero worker share charges no fee");
    }

    function test_disputeResolve_partialShare_creditsAllThree() public {
        uint256 taskId = _postAndSubmit(100 * ONE, worker);
        vm.prank(worker);
        escrow.disputeTask(taskId, keccak256("reason"));
        vm.prank(arbiter);
        escrow.resolveDispute(taskId, 6000); // 60% worker gross
        // workerGross 60, fee 0.5% of 60 = 0.3, net 59.7, poster refund 40
        assertEq(escrow.claimable(worker), 59_700_000);
        assertEq(escrow.claimable(treasury), 300_000);
        assertEq(escrow.claimable(poster), 40 * ONE);
        assertEq(escrow.totalEscrowed() + escrow.claimableTotal(), usdc.balanceOf(address(escrow)));
    }

    // --- Design test plan: assign-after-review bounties --------------------

    function test_bounty_rejectsClaimTask_selectSecond_finalizePaysOnlySelected() public {
        vm.prank(poster);
        uint256 taskId = escrow.postBounty(10 * ONE, _deadline(), keccak256("spec"), address(0));

        vm.prank(worker);
        vm.expectRevert(SICEscrowV04.BountyMode.selector);
        escrow.claimTask(taskId);

        vm.prank(worker);
        escrow.submitProposal(taskId, keccak256("first"));
        vm.prank(worker2);
        escrow.submitProposal(taskId, keccak256("second"));
        assertEq(escrow.proposalCount(taskId), 2);

        SICEscrowV04.Challenge memory c = escrow.paymentChallenge(taskId);
        assertTrue(c.bounty);
        assertEq(c.amount, 10 * ONE);
        assertEq(c.worker, address(0));

        vm.prank(poster);
        escrow.selectSubmission(taskId, worker2);
        vm.warp(block.timestamp + REVIEW);
        escrow.finalizeTask(taskId);

        assertEq(escrow.claimable(worker2), 9_950_000);
        assertEq(escrow.claimable(worker), 0, "unselected proposer is not paid");
    }

    function test_bounty_proposalReplacement_doesNotDoubleCount() public {
        vm.prank(poster);
        uint256 taskId = escrow.postBounty(ONE, _deadline(), keccak256("spec"), address(0));
        vm.prank(worker);
        escrow.submitProposal(taskId, keccak256("v1"));
        vm.prank(worker);
        escrow.submitProposal(taskId, keccak256("v2"));
        assertEq(escrow.proposalCount(taskId), 1);
        assertEq(escrow.proposals(taskId, worker), keccak256("v2"));
    }

    function test_bountyWithProposal_cannotCancel_deadlineRefundFullNoFee() public {
        vm.prank(poster);
        uint256 taskId = escrow.postBounty(10 * ONE, _deadline(), keccak256("spec"), address(0));
        vm.prank(worker);
        escrow.submitProposal(taskId, keccak256("work"));

        vm.prank(poster);
        vm.expectRevert(SICEscrowV04.ProposalsPending.selector);
        escrow.cancelTask(taskId);

        vm.warp(block.timestamp + 7 days + 1);
        escrow.refundTask(taskId);
        assertEq(escrow.claimable(poster), 10 * ONE);
        assertEq(escrow.claimable(treasury), 0);
    }

    // --- Design test plan: caps, pause, deadline refund --------------------

    function test_capsAndPause_hold() public {
        vm.expectRevert(abi.encodeWithSelector(SICEscrowV04.FeeExceedsCap.selector, 100, 99));
        escrow.setFeeBps(100);

        vm.prank(poster);
        vm.expectRevert();
        escrow.postTask(101 * ONE, _deadline(), keccak256("spec"), address(0));

        escrow.setNewTasksPaused(true);
        vm.prank(poster);
        vm.expectRevert(SICEscrowV04.NewTasksPaused.selector);
        escrow.postTask(ONE, _deadline(), keccak256("spec"), address(0));
    }

    function test_deadlineRefund_directTask_noFee() public {
        vm.prank(poster);
        uint256 taskId = escrow.postAndAssign(5 * ONE, _deadline(), keccak256("spec"), worker, address(0));
        vm.warp(block.timestamp + 7 days + 1);
        escrow.refundTask(taskId);
        assertEq(escrow.claimable(poster), 5 * ONE);
        assertEq(escrow.claimable(treasury), 0);
    }

    function testFuzz_settleSplit_matchesRoundingAndLiability(uint256 amount, uint16 shareBps, uint16 feeBps) public {
        amount = bound(amount, 1, 100 * ONE);
        shareBps = uint16(bound(shareBps, 0, 10_000));
        feeBps = uint16(bound(feeBps, 0, 99));
        escrow.setFeeBps(feeBps);

        uint256 taskId = _postAndSubmit(amount, worker);
        vm.prank(poster);
        escrow.disputeTask(taskId, keccak256("reason"));
        vm.prank(arbiter);
        escrow.resolveDispute(taskId, shareBps);

        uint256 workerGross = (amount * shareBps) / 10_000;
        uint256 fee = (workerGross * feeBps) / 10_000;
        assertEq(escrow.claimable(worker), workerGross - fee);
        assertEq(escrow.claimable(treasury), fee);
        assertEq(escrow.claimable(poster), amount - workerGross);
        assertEq(escrow.totalEscrowed() + escrow.claimableTotal(), usdc.balanceOf(address(escrow)));
    }

    // --- Finding F1: TVL cap counts escrowed only, not claimable ----------
    // Design says liability is totalEscrowed + claimableTotal and the TVL cap
    // is a hard ceiling. The cap check in _open only looks at totalEscrowed,
    // so settled-but-unclaimed balances stack on top of a fresh full TVL.

    function test_finding_tvlCapIgnoresClaimable_liabilityExceedsCeiling() public {
        // Fill TVL: 10 tasks of 100 USDC = 1,000 escrowed.
        uint256[] memory ids = new uint256[](10);
        for (uint256 i = 0; i < 10; i++) {
            ids[i] = _postAndSubmit(100 * ONE, worker);
        }
        assertEq(escrow.totalEscrowed(), 1_000 * ONE);

        // Settle all: escrowed drops to 0, claimable holds the full 1,000.
        for (uint256 i = 0; i < 10; i++) {
            vm.prank(poster);
            escrow.acceptTask(ids[i]);
        }
        assertEq(escrow.totalEscrowed(), 0);
        assertEq(escrow.claimableTotal(), 1_000 * ONE);

        // A fresh full TVL can be posted on top. Contract now holds 2,000
        // against a stated 1,000 USDC hard ceiling.
        for (uint256 i = 0; i < 10; i++) {
            vm.prank(poster);
            escrow.postTask(100 * ONE, _deadline(), keccak256("spec"), address(0));
        }
        assertEq(usdc.balanceOf(address(escrow)), 2_000 * ONE);
        assertGt(escrow.totalEscrowed() + escrow.claimableTotal(), escrow.ABSOLUTE_MAX_TVL());
    }

    function test_finding_setMaxTotalEscrowed_belowClaimableLiability() public {
        uint256 taskId = _postAndSubmit(100 * ONE, worker);
        vm.prank(poster);
        escrow.acceptTask(taskId);
        assertEq(escrow.claimableTotal(), 100 * ONE);
        // Owner can lower the TVL cap to 50 USDC while liability is already
        // 100 claimable: the guard compares against totalEscrowed (0) only,
        // so the cap ends up below the outstanding liability it claims to bound.
        escrow.setMaxTaskAmount(10 * ONE);
        escrow.setMaxTotalEscrowed(50 * ONE);
        assertLt(escrow.maxTotalEscrowed(), escrow.claimableTotal());
    }

    // --- Finding F2: one junk proposal locks poster funds until deadline ---
    // submitProposal is free and permissionless. A single junk hash from any
    // address makes cancelTask revert until the deadline, even seconds after
    // posting. The design notes the poster can ignore proposals, but the
    // cancel lockout is griefable at zero cost.

    function test_finding_junkProposal_locksCancelUntilDeadline() public {
        vm.prank(poster);
        uint256 taskId = escrow.postBounty(100 * ONE, _deadline(), keccak256("spec"), address(0));
        vm.prank(stranger);
        escrow.submitProposal(taskId, keccak256("junk"));

        vm.prank(poster);
        vm.expectRevert(SICEscrowV04.ProposalsPending.selector);
        escrow.cancelTask(taskId);

        // Funds stay locked for the whole 7-day window; only deadline refund frees them.
        vm.warp(block.timestamp + 7 days + 1);
        escrow.refundTask(taskId);
        assertEq(escrow.claimable(poster), 100 * ONE);
    }

    // --- Finding F3: paymentChallenge arbiter never returns zero -----------
    // Design example says arbiter zero means the deployment arbiter. The code
    // returns the effective arbiter, so an integrator following the doc and
    // checking for zero will never see it.

    function test_finding_paymentChallenge_returnsEffectiveArbiterNotZero() public {
        vm.prank(poster);
        uint256 taskId = escrow.postBounty(ONE, _deadline(), keccak256("spec"), address(0));
        SICEscrowV04.Challenge memory c = escrow.paymentChallenge(taskId);
        assertEq(c.arbiter, arbiter);
        assertEq(escrow.effectiveArbiter(taskId), arbiter);
    }

    // --- Finding F4: selectSubmission is impossible after the deadline -----
    // A proposal submitted just before the deadline leaves the poster no
    // selection window: selectSubmission reverts DeadlinePassed, so the only
    // exit is refund. The bounty deadline doubles as the selection deadline,
    // which the design does not state.

    function test_finding_selectAfterDeadline_reverts() public {
        vm.prank(poster);
        uint256 taskId = escrow.postBounty(ONE, _deadline(), keccak256("spec"), address(0));
        vm.prank(worker);
        escrow.submitProposal(taskId, keccak256("work"));
        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(poster);
        vm.expectRevert(SICEscrowV04.DeadlinePassed.selector);
        escrow.selectSubmission(taskId, worker);
    }

    // --- Finding F7: selection does not pin the hash the poster reviewed ---
    // selectSubmission takes only (taskId, worker) and reads whatever hash is
    // stored at execution time. submitProposal lets the worker replace that
    // hash at any point while the bounty is Open. A worker who sees the
    // poster's selection transaction can swap in a different hash first, so
    // the task binds to work the poster never reviewed. The poster then has
    // to catch it and dispute inside the review window, or finalize pays.

    function test_findingF7_proposalSwappedBeforeSelection_bindsUnreviewedHash() public {
        vm.prank(poster);
        uint256 taskId = escrow.postBounty(10 * ONE, _deadline(), keccak256("spec"), address(0));

        bytes32 reviewed = keccak256("deliverable the poster inspected");
        bytes32 swapped = keccak256("something else entirely");
        vm.prank(worker);
        escrow.submitProposal(taskId, reviewed);
        assertEq(escrow.proposals(taskId, worker), reviewed);

        // Ordering the poster cannot prevent: replacement lands first, then
        // the poster's selection executes against the new stored hash.
        vm.prank(worker);
        escrow.submitProposal(taskId, swapped);
        vm.prank(poster);
        escrow.selectSubmission(taskId, worker);

        SICEscrowV04.Task memory task = escrow.getTask(taskId);
        assertEq(task.resultHash, swapped);
        assertTrue(task.resultHash != reviewed);
        assertEq(uint256(task.status), uint256(SICEscrowV04.Status.Submitted));

        // If the poster does not dispute in time, anyone finalizes and the
        // swapped submission is paid in full.
        vm.warp(block.timestamp + REVIEW);
        escrow.finalizeTask(taskId);
        assertEq(escrow.claimable(worker), 9_950_000);
    }

    // --- Finding F8: claimFor cannot serve a contract-wallet creditor ------
    // claimFor checks ECDSA.recover(digest, sig) == creditor. A smart wallet
    // creditor has no private key, so no signature ever recovers to its
    // address, even one its EIP-1271 isValidSignature accepts. The relayer
    // path is unusable for exactly the agent wallets this design targets.
    // Direct claim from the wallet still works, which bounds the impact.

    function test_findingF8_contractWalletCreditor_relayerClaimRejected() public {
        ContractWallet1271 wallet = new ContractWallet1271(signingWorker);

        vm.prank(poster);
        uint256 taskId = escrow.postAndAssign(ONE, _deadline(), keccak256("spec"), address(wallet), address(0));
        wallet.submit(escrow, taskId, keccak256("result"));
        vm.prank(poster);
        escrow.acceptTask(taskId);
        assertEq(escrow.claimable(address(wallet)), 995_000);

        uint64 expiry = uint64(block.timestamp + 1 days);
        bytes32 digest = escrow.claimDigest(address(wallet), alternate, 995_000, expiry);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(workerKey, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        // The wallet itself accepts this signature under EIP-1271...
        assertEq(wallet.isValidSignature(digest, sig), bytes4(0x1626ba7e));
        // ...but claimFor recovers the owner EOA, not the wallet, and rejects.
        vm.expectRevert(SICEscrowV04.BadClaimSignature.selector);
        escrow.claimFor(address(wallet), alternate, 995_000, expiry, sig);
        assertEq(escrow.claimable(address(wallet)), 995_000);

        // Funds are not trapped: the wallet can still pull directly.
        wallet.pull(escrow, alternate, 995_000);
        assertEq(usdc.balanceOf(alternate), 995_000);
    }

    // --- Finding F9: paymentChallenge amount reads zero after settlement ---
    // _close, refundTask and cancelTask zero task.amount, and
    // paymentChallenge reports task.amount verbatim. An agent or indexer
    // quoting a settled task therefore sees amount 0 with a terminal
    // status, and the original amount survives only in event logs.

    function test_findingF9_challengeAmountZeroedOnceTaskSettles() public {
        uint256 taskId = _postAndSubmit(10 * ONE, worker);
        assertEq(escrow.paymentChallenge(taskId).amount, 10 * ONE);

        vm.prank(poster);
        escrow.acceptTask(taskId);

        SICEscrowV04.Challenge memory c = escrow.paymentChallenge(taskId);
        assertEq(c.amount, 0);
        assertEq(uint256(c.status), uint256(SICEscrowV04.Status.Accepted));
        assertEq(escrow.getTask(taskId).amount, 0);
        // The money is real and credited; only the quoted amount vanished.
        assertEq(escrow.claimable(worker), 9_950_000);
    }

    // --- MockUSDC sanity for the Sepolia script path -----------------------

    function test_mockUsdc_deploysOnLocalChain() public {
        MockUSDC mock = new MockUSDC();
        assertEq(mock.decimals(), 6);
    }
}
