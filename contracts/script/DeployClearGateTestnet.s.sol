// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {ClearGateVault} from "../src/ClearGateVault.sol";
import {ClearGateNaive} from "../src/ClearGateNaive.sol";
import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockTapeOutProcessor, MockContainerOpener} from "../test/mocks/MockTapeOut.sol";

/// @notice Full Testnet (X Layer 1952) / local staging deployer for ClearGate.
/// @dev Official TapeOut contracts are mainnet-only (196), so 1952 uses interface-compatible
///      TapeOut and USDT0 harnesses alongside the real ClearGateVault and ClearGateNaive contracts.
contract DeployClearGateTestnet is Script {
    // Public sandbox agentSigner matching web/src/lib/chain.ts DEMO_AGENT_ADDRESS (mandate-locked demo key only)
    address internal constant DEFAULT_DEMO_AGENT = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    address internal constant DEFAULT_MERCHANT_A = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC;

    function run()
        external
        returns (
            ClearGateVault vault,
            ClearGateNaive naive,
            MockERC20 usdt0,
            MockTapeOutProcessor processor,
            MockContainerOpener opener,
            uint256 cardId
        )
    {
        require(block.chainid != 196, "USE_MAINNET_SCRIPT");

        address deployer = msg.sender;
        address guardian = vm.envOr("CLEARGATE_GUARDIAN", deployer);
        address treasury = vm.envOr("CLEARGATE_TREASURY", deployer);
        address demoAgent = vm.envOr("CLEARGATE_DEMO_AGENT", DEFAULT_DEMO_AGENT);
        address merchantA = vm.envOr("CLEARGATE_MERCHANT_A", DEFAULT_MERCHANT_A);

        require(guardian != demoAgent, "GUARDIAN_EQUALS_AGENT");

        vm.startBroadcast();
        usdt0 = new MockERC20("Tether USD0 (Testnet)", "USDT0", 6);
        processor = new MockTapeOutProcessor();
        opener = new MockContainerOpener();
        vault = new ClearGateVault(address(opener), treasury);
        naive = new ClearGateNaive(demoAgent, address(usdt0));

        // Bind simulated TapeOut Circuit #1 & Container to deployer
        processor.setCircuit(1, deployer, false);
        opener.setContainer(address(processor), 1, deployer, true);

        // Fund deployer & Naive comparator, approve and fund Card #1 with 100 USDT0
        usdt0.mint(deployer, 1_000_000_000); // 1,000 USDT0
        usdt0.mint(address(naive), 100_000_000); // 100 USDT0
        usdt0.approve(address(vault), 100_000_000);

        ClearGateVault.CardConfig memory cfg = ClearGateVault.CardConfig({
            owner: deployer,
            guardian: guardian,
            agentSigner: demoAgent,
            circuitContainer: deployer,
            processorAddress: address(processor),
            circuitId: 1,
            token: address(usdt0),
            perPaymentCap: 5_000_000, // 5 USDT0
            dailyCap: 15_000_000, // 15 USDT0
            totalBudget: 100_000_000, // 100 USDT0
            approvalThreshold: 2_000_000, // 2 USDT0
            expiry: uint64(block.timestamp + 30 days),
            gracePeriod: 300,
            feeBps: 20, // 0.20%
            enforceCircuitGate: true,
            sandboxEnabled: true
        });

        address[] memory allowlist = new address[](1);
        allowlist[0] = merchantA;

        cardId = vault.createCard(cfg, allowlist);
        vault.depositCollateral(cardId, 100_000_000);
        vm.stopBroadcast();

        console2.log("ChainId:", block.chainid);
        console2.log("USDT0:", address(usdt0));
        console2.log("MockTapeOutProcessor:", address(processor));
        console2.log("MockContainerOpener:", address(opener));
        console2.log("ClearGateVault:", address(vault));
        console2.log("ClearGateNaive:", address(naive));
        console2.log("DemoCardId:", cardId);
    }
}
