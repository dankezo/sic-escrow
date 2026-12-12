// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {SICEscrowV04} from "../contracts/SICEscrowV04.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

/// @notice Deploys the SICEscrowV04 prototype to Base Sepolia (84532) or a
///         local Anvil chain. There is deliberately no mainnet path: v0.4 is
///         a draft and this script refuses every other chain id.
/// @dev Env: PRIVATE_KEY (deployer), FEE_RECIPIENT, ARBITER. Optional:
///      USDC_ADDRESS - when unset, a fresh MockUSDC is deployed and minted to
///      the deployer so the flows can run immediately. FEE_BPS (default 50),
///      REVIEW_WINDOW seconds (default 3 days).
contract DeployV04BaseSepolia is Script {
    uint256 internal constant BASE_SEPOLIA = 84532;
    uint256 internal constant ANVIL = 31337;
    address internal constant BASE_MAINNET_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    function run() external {
        if (block.chainid != BASE_SEPOLIA && block.chainid != ANVIL) {
            revert("DeployV04BaseSepolia: testnet only, requires Base Sepolia (84532) or Anvil (31337)");
        }

        address treasury = vm.envAddress("FEE_RECIPIENT");
        address arbiter = vm.envAddress("ARBITER");
        uint256 deployerKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(deployerKey);

        uint256 feeRaw = vm.envOr("FEE_BPS", uint256(50));
        if (feeRaw > type(uint16).max) revert("DeployV04BaseSepolia: FEE_BPS does not fit in uint16");
        uint16 feeBps = uint16(feeRaw);

        uint256 reviewRaw = vm.envOr("REVIEW_WINDOW", uint256(3 days));
        if (reviewRaw > type(uint64).max) revert("DeployV04BaseSepolia: REVIEW_WINDOW does not fit in uint64");
        uint64 reviewWindow = uint64(reviewRaw);

        address usdc = vm.envOr("USDC_ADDRESS", address(0));
        if (usdc == BASE_MAINNET_USDC) {
            revert("DeployV04BaseSepolia: refusing Base mainnet USDC on the testnet path");
        }

        vm.startBroadcast(deployerKey);
        if (usdc == address(0)) {
            MockUSDC mock = new MockUSDC();
            usdc = address(mock);
            mock.mint(deployer, 10_000e6);
            console2.log("MOCK_USDC", usdc);
        }
        SICEscrowV04 escrow = new SICEscrowV04(usdc, treasury, arbiter, feeBps, reviewWindow, false);
        vm.stopBroadcast();

        console2.log("ESCROW_V04", address(escrow));
        console2.log("USDC", usdc);
        console2.log("CHAIN_ID", block.chainid);
        console2.log("VERSION", escrow.VERSION());
        console2.log("FEE_BPS", uint256(feeBps));
        console2.log("REVIEW_WINDOW", uint256(reviewWindow));
        console2.log("NOT_AUDITED_TESTNET_ONLY", uint256(1));
    }
}
