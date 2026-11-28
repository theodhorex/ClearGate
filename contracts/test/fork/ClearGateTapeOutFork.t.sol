// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ClearGateVault} from "../../src/ClearGateVault.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {ITapeOutProcessor, IContainerOpener} from "../../src/interfaces/ITapeOut.sol";

/// @notice Integration fork test verifying ClearGateVault against live X Layer Mainnet (196) TapeOut contracts.
contract ClearGateTapeOutForkTest is Test {
    address internal constant XLAYER_PROCESSOR_0 = 0x839bdD6fa7A66416A609A735e11DE5411B98574e;
    address internal constant XLAYER_CONTAINER_OPENER = 0x536adD8F30f03b69f6fbF29d425A816A0dC50106;
    uint256 internal constant LIVE_CIRCUIT_ID = 1;

    ClearGateVault internal vault;
    MockERC20 internal usdt;

    uint256 internal ownerPk = 0xA11CE;
    uint256 internal guardianPk = 0xB0B;
    uint256 internal agentPk = 0xA6E17;

    address internal owner;
    address internal guardian;
    address internal agentSigner;
    address internal treasury = makeAddr("treasury");
    address internal merchant = makeAddr("merchant");

    function testFork_liveTapeOutContainerAndProcessorStep() public {
        string memory rpc = vm.envOr("XLAYER_RPC_URL", string("https://rpc.xlayer.tech"));
        vm.createSelectFork(rpc);

        owner = ITapeOutProcessor(XLAYER_PROCESSOR_0).ownerOf(LIVE_CIRCUIT_ID);
        address liveContainer = IContainerOpener(XLAYER_CONTAINER_OPENER).accountOf(XLAYER_PROCESSOR_0, LIVE_CIRCUIT_ID);
        bool opened = IContainerOpener(XLAYER_CONTAINER_OPENER).isOpened(XLAYER_PROCESSOR_0, LIVE_CIRCUIT_ID);
        assertTrue(opened);
        assertTrue(liveContainer != address(0));

        guardian = vm.addr(guardianPk);
        agentSigner = vm.addr(agentPk);

        vault = new ClearGateVault(XLAYER_CONTAINER_OPENER, treasury);
        usdt = new MockERC20("USD0 Fork Mock", "USDT0", 6);
        usdt.mint(owner, 100e6);

        address[] memory allow = new address[](1);
        allow[0] = merchant;

        ClearGateVault.CardConfig memory cfg = ClearGateVault.CardConfig({
            owner: owner,
            guardian: guardian,
            agentSigner: agentSigner,
            circuitContainer: liveContainer,
            processorAddress: XLAYER_PROCESSOR_0,
            circuitId: LIVE_CIRCUIT_ID,
            token: address(usdt),
            perPaymentCap: 5e6,
            dailyCap: 10e6,
            totalBudget: 50e6,
            approvalThreshold: 2e6,
            expiry: uint64(block.timestamp + 7 days),
            gracePeriod: 300,
            feeBps: 20,
            enforceCircuitGate: true,
            sandboxEnabled: true
        });

        vm.startPrank(owner);
        uint256 cardId = vault.createCard(cfg, allow);
        usdt.approve(address(vault), 50e6);
        vault.depositCollateral(cardId, 50e6);
        vm.stopPrank();

        // Circuit #1 on cpu0 returns 0x00 for input 0x00, so card stays active and settles voucher!
        ClearGateVault.SpendingVoucher memory v = ClearGateVault.SpendingVoucher({
            cardId: cardId,
            merchant: merchant,
            cumulativeAmount: 1e6,
            nonce: 1,
            validUntil: uint64(block.timestamp + 1 days),
            signature: ""
        });
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(agentPk, vault.hashVoucher(v));
        v.signature = abi.encodePacked(r, s, vv);

        (bool ok, string memory code) = vault.trySimulateAndRecord(cardId, v);
        assertTrue(ok);
        assertEq(code, "SETTLED");
        assertEq(usdt.balanceOf(merchant), 998_000);
        assertEq(usdt.balanceOf(treasury), 2_000);
    }
}
