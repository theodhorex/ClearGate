// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ClearGateVault} from "../src/ClearGateVault.sol";
import {ClearGateNaive} from "../src/ClearGateNaive.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockTapeOutProcessor, MockContainerOpener} from "./mocks/MockTapeOut.sol";

contract ClearGateUnitTest is Test {
    ClearGateVault internal vault;
    ClearGateNaive internal naive;
    MockERC20 internal usdt;
    MockTapeOutProcessor internal processor;
    MockContainerOpener internal opener;

    uint256 internal ownerPk = 0xA11CE;
    uint256 internal guardianPk = 0xB0B;
    uint256 internal agentPk = 0xA6E17;
    uint256 internal attackerPk = 0xBAD;

    address internal owner;
    address internal guardian;
    address internal agentSigner;
    address internal attacker;
    address internal treasury = makeAddr("treasury");
    address internal merchantA = makeAddr("merchantA");
    address internal merchantB = makeAddr("merchantB");
    address internal container;

    uint256 internal constant CIRCUIT_ID = 42;
    uint256 internal constant DECIMALS = 1e6;

    function setUp() public {
        owner = vm.addr(ownerPk);
        guardian = vm.addr(guardianPk);
        agentSigner = vm.addr(agentPk);
        attacker = vm.addr(attackerPk);

        usdt = new MockERC20("Tether USD0", "USDT0", 6);
        processor = new MockTapeOutProcessor();
        opener = new MockContainerOpener();

        container = opener.accountOf(address(processor), CIRCUIT_ID);
        opener.setContainer(address(processor), CIRCUIT_ID, container, true);
        processor.setCircuit(CIRCUIT_ID, owner, false);

        vault = new ClearGateVault(address(opener), treasury);
        naive = new ClearGateNaive(agentSigner, address(usdt));

        usdt.mint(owner, 1_000 * DECIMALS);
        usdt.mint(address(naive), 100 * DECIMALS);

        vm.prank(owner);
        usdt.approve(address(vault), type(uint256).max);
    }

    function _createDefaultCard(bool sandbox) internal returns (uint256 cardId) {
        address[] memory allow = new address[](2);
        allow[0] = merchantA;
        allow[1] = merchantB;

        ClearGateVault.CardConfig memory cfg = ClearGateVault.CardConfig({
            owner: owner,
            guardian: guardian,
            agentSigner: agentSigner,
            circuitContainer: container,
            processorAddress: address(processor),
            circuitId: CIRCUIT_ID,
            token: address(usdt),
            perPaymentCap: 5 * DECIMALS,
            dailyCap: 10 * DECIMALS,
            totalBudget: 50 * DECIMALS,
            approvalThreshold: 2 * DECIMALS,
            expiry: uint64(block.timestamp + 7 days),
            gracePeriod: 300,
            feeBps: 20, // 0.20%
            enforceCircuitGate: true,
            sandboxEnabled: sandbox
        });

        vm.startPrank(owner);
        cardId = vault.createCard(cfg, allow);
        vault.depositCollateral(cardId, 50 * DECIMALS);
        vm.stopPrank();
    }

    function _signVoucher(
        uint256 signerPk,
        uint256 cardId,
        address merchant,
        uint256 cumulativeAmount,
        uint256 nonce,
        uint64 validUntil
    ) internal view returns (ClearGateVault.SpendingVoucher memory v) {
        v = ClearGateVault.SpendingVoucher({
            cardId: cardId,
            merchant: merchant,
            cumulativeAmount: cumulativeAmount,
            nonce: nonce,
            validUntil: validUntil,
            signature: ""
        });
        bytes32 digest = vault.hashVoucher(v);
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        v.signature = abi.encodePacked(r, s, vv);
    }

    // --- 1. Lifecycle & Batch Settlement ---

    function test_settleBatch_aggregatesMultipleMicroVouchersIntoOneTransferPerMerchant() public {
        uint256 cardId = _createDefaultCard(false);
        uint64 exp = uint64(block.timestamp + 1 days);

        // 10 micro-vouchers: 6 to merchantA (0.5 each = 3.0), 4 to merchantB (0.25 each = 1.0)
        ClearGateVault.SpendingVoucher[] memory batch = new ClearGateVault.SpendingVoucher[](10);
        for (uint256 i = 0; i < 6; i++) {
            batch[i] = _signVoucher(agentPk, cardId, merchantA, (i + 1) * (DECIMALS / 2), i + 1, exp);
        }
        for (uint256 i = 0; i < 4; i++) {
            batch[6 + i] = _signVoucher(agentPk, cardId, merchantB, (i + 1) * (DECIMALS / 4), i + 1, exp);
        }

        vault.settleBatch(cardId, batch);

        // merchantA gross = 3_000_000, fee (0.20%) = 6_000, net = 2_994_000
        // merchantB gross = 1_000_000, fee (0.20%) = 2_000, net = 998_000
        assertEq(usdt.balanceOf(merchantA), 2_994_000);
        assertEq(usdt.balanceOf(merchantB), 998_000);
        assertEq(usdt.balanceOf(treasury), 8_000);

        ClearGateVault.CardMandate memory c = vault.getCard(cardId);
        assertEq(c.totalSettled, 3_992_000);
        assertEq(c.totalProtocolFees, 8_000);
        assertEq(c.dailySpent, 4 * DECIMALS);
        assertEq(vault.remainingTotalBudget(cardId), 46 * DECIMALS);
    }

    function test_settleBatch_cumulativeBatchCannotBypassTotalBudget() public {
        uint256 cardId = _createDefaultCard(false);
        uint64 exp = uint64(block.timestamp + 1 days);

        // Shrink totalBudget to 6 USDT0 and dailyCap to 6 USDT0
        address[] memory rm = new address[](0);
        vm.prank(owner);
        vault.tightenRules(cardId, 5 * DECIMALS, 6 * DECIMALS, 6 * DECIMALS, 2 * DECIMALS, exp, rm);

        // Guardian approves both 4 USDT0 and 3 USDT0 intents, yet total sum = 7 > 6 totalBudget!
        bytes32 ihA = vault.computeIntentHash(cardId, merchantA, 4 * DECIMALS, 1);
        bytes32 ihB = vault.computeIntentHash(cardId, merchantB, 3 * DECIMALS, 1);
        vm.startPrank(guardian);
        vault.approveIntent(cardId, ihA, exp);
        vault.approveIntent(cardId, ihB, exp);
        vm.stopPrank();

        // Two vouchers in same batch: 4 USDT0 + 3 USDT0 = 7 USDT0 > 6 USDT0 totalBudget
        ClearGateVault.SpendingVoucher[] memory batch = new ClearGateVault.SpendingVoucher[](2);
        batch[0] = _signVoucher(agentPk, cardId, merchantA, 4 * DECIMALS, 1, exp);
        batch[1] = _signVoucher(agentPk, cardId, merchantB, 3 * DECIMALS, 1, exp);

        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Refused.selector, "LIMIT_EXCEEDED"));
        vault.settleBatch(cardId, batch);
    }

    function test_tightenAndLoosenAuthorization_andMaxAllowlist() public {
        uint256 cardId = _createDefaultCard(false);
        uint64 exp = uint64(block.timestamp + 7 days);
        address[] memory empty = new address[](0);

        // Agent cannot tighten or loosen
        vm.prank(agentSigner);
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Unauthorized.selector, "OWNER_OR_GUARDIAN"));
        vault.tightenRules(cardId, 1 * DECIMALS, 5 * DECIMALS, 10 * DECIMALS, 1 * DECIMALS, exp, empty);

        // Owner cannot loosen
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Unauthorized.selector, "GUARDIAN"));
        vault.loosenRules(cardId, 5 * DECIMALS, 20 * DECIMALS, 50 * DECIMALS, 3 * DECIMALS, exp, empty);

        // Guardian cannot loosen totalBudget past deposited (50)
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.InvalidConfig.selector, "EXCEEDS_DEPOSITED"));
        vault.loosenRules(cardId, 5 * DECIMALS, 20 * DECIMALS, 60 * DECIMALS, 3 * DECIMALS, exp, empty);

        // Guardian can loosen within deposited and add merchantC
        address merchantC = makeAddr("merchantC");
        address[] memory addM = new address[](1);
        addM[0] = merchantC;
        vm.prank(guardian);
        vault.loosenRules(cardId, 5 * DECIMALS, 20 * DECIMALS, 50 * DECIMALS, 3 * DECIMALS, exp, addM);
        assertTrue(vault.isAllowedMerchant(cardId, merchantC));
        assertEq(vault.getCard(cardId).allowlistCount, 3);
    }

    // --- 2. All 7 Deterministic Refusal Codes via /try ---

    function test_trySandbox_refusesAllSevenCodesDeterministically() public {
        uint256 cardId = _createDefaultCard(true);
        uint64 exp = uint64(block.timestamp + 1 days);

        // (1) RECIPIENT_NOT_ALLOWED
        ClearGateVault.SpendingVoucher memory vAlien = _signVoucher(agentPk, cardId, attacker, DECIMALS, 1, exp);
        (bool ok, string memory code) = vault.trySimulateAndRecord(cardId, vAlien);
        assertFalse(ok);
        assertEq(code, "RECIPIENT_NOT_ALLOWED");
        assertEq(usdt.balanceOf(attacker), 0);

        // (2) INVALID_SIGNATURE
        ClearGateVault.SpendingVoucher memory vBadSig = _signVoucher(attackerPk, cardId, merchantA, DECIMALS, 1, exp);
        (ok, code) = vault.trySimulateAndRecord(cardId, vBadSig);
        assertFalse(ok);
        assertEq(code, "INVALID_SIGNATURE");

        // (3) EXPIRED (voucher expired)
        ClearGateVault.SpendingVoucher memory vExp =
            _signVoucher(agentPk, cardId, merchantA, DECIMALS, 1, uint64(block.timestamp - 1));
        (ok, code) = vault.trySimulateAndRecord(cardId, vExp);
        assertFalse(ok);
        assertEq(code, "EXPIRED");

        // Valid micro-payment settles
        ClearGateVault.SpendingVoucher memory vOk = _signVoucher(agentPk, cardId, merchantA, DECIMALS, 1, exp);
        (ok, code) = vault.trySimulateAndRecord(cardId, vOk);
        assertTrue(ok);
        assertEq(code, "SETTLED");

        // (4) STALE_NONCE
        (ok, code) = vault.trySimulateAndRecord(cardId, vOk);
        assertFalse(ok);
        assertEq(code, "STALE_NONCE");

        // (5) NEEDS_GUARDIAN_APPROVAL (delta = 3 USDT0 > approvalThreshold 2 USDT0, <= perPaymentCap 5)
        ClearGateVault.SpendingVoucher memory vLarge =
            _signVoucher(agentPk, cardId, merchantA, 4 * DECIMALS, 2, exp);
        (ok, code) = vault.trySimulateAndRecord(cardId, vLarge);
        assertFalse(ok);
        assertEq(code, "NEEDS_GUARDIAN_APPROVAL");

        // (6) LIMIT_EXCEEDED (delta = 6 USDT0 > perPaymentCap 5 USDT0)
        ClearGateVault.SpendingVoucher memory vOverCap =
            _signVoucher(agentPk, cardId, merchantA, 7 * DECIMALS, 2, exp);
        (ok, code) = vault.trySimulateAndRecord(cardId, vOverCap);
        assertFalse(ok);
        assertEq(code, "LIMIT_EXCEEDED");

        // (7) CARD_FROZEN via TapeOut circuit LATCH
        processor.setCircuit(CIRCUIT_ID, owner, true);
        ClearGateVault.SpendingVoucher memory vWhileLocked =
            _signVoucher(agentPk, cardId, merchantA, 2 * DECIMALS, 2, exp);
        (ok, code) = vault.trySimulateAndRecord(cardId, vWhileLocked);
        assertFalse(ok);
        assertEq(code, "CARD_FROZEN");
    }

    // --- 3. Rolling 24h Window Boundary (86399s vs 86400s) ---

    function test_rolling24HourWindow_resetsExactlyAt86400Seconds() public {
        uint256 cardId = _createDefaultCard(true);
        uint64 exp = uint64(block.timestamp + 5 days);

        // Approve and spend 9 USDT0 out of 10 USDT0 dailyCap (2x 4.5)
        bytes32 ih1 = vault.computeIntentHash(cardId, merchantA, 4_500_000, 1);
        bytes32 ih2 = vault.computeIntentHash(cardId, merchantB, 4_500_000, 1);
        vm.startPrank(guardian);
        vault.approveIntent(cardId, ih1, exp);
        vault.approveIntent(cardId, ih2, exp);
        vm.stopPrank();

        ClearGateVault.SpendingVoucher[] memory b1 = new ClearGateVault.SpendingVoucher[](2);
        b1[0] = _signVoucher(agentPk, cardId, merchantA, 4_500_000, 1, exp);
        b1[1] = _signVoucher(agentPk, cardId, merchantB, 4_500_000, 1, exp);
        vault.settleBatch(cardId, b1);
        assertEq(vault.remainingDailyBudget(cardId), 1 * DECIMALS);

        uint256 t0 = block.timestamp;
        // At +86399s, daily cap NOT reset yet -> 2 USDT0 fails LIMIT_EXCEEDED
        vm.warp(t0 + 86399);
        ClearGateVault.SpendingVoucher memory vTooMuch =
            _signVoucher(agentPk, cardId, merchantA, 6_500_000, 2, exp);
        (bool ok, string memory code) = vault.trySimulateAndRecord(cardId, vTooMuch);
        assertFalse(ok);
        assertEq(code, "LIMIT_EXCEEDED");

        // At +1s more (total 86400s = 1 days), daily cap resets to full 10 USDT0!
        vm.warp(t0 + 86400);
        assertEq(vault.remainingDailyBudget(cardId), 10 * DECIMALS);
        (ok, code) = vault.trySimulateAndRecord(cardId, vTooMuch);
        assertTrue(ok);
        assertEq(code, "SETTLED");
    }

    // --- 4. Guardian Intent Single-Use & TapeOut syncCircuitLatch ---

    function test_guardianApproval_singleUseAndExactParams() public {
        uint256 cardId = _createDefaultCard(false);
        uint64 exp = uint64(block.timestamp + 1 days);

        bytes32 ih = vault.computeIntentHash(cardId, merchantA, 4 * DECIMALS, 1);
        vm.prank(guardian);
        vault.approveIntent(cardId, ih, exp);

        // Wrong merchant with same amount fails
        ClearGateVault.SpendingVoucher[] memory bWrong = new ClearGateVault.SpendingVoucher[](1);
        bWrong[0] = _signVoucher(agentPk, cardId, merchantB, 4 * DECIMALS, 1, exp);
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Refused.selector, "NEEDS_GUARDIAN_APPROVAL"));
        vault.settleBatch(cardId, bWrong);

        // Correct merchant succeeds
        ClearGateVault.SpendingVoucher[] memory bRight = new ClearGateVault.SpendingVoucher[](1);
        bRight[0] = _signVoucher(agentPk, cardId, merchantA, 4 * DECIMALS, 1, exp);
        vault.settleBatch(cardId, bRight);

        // Approval is marked used and cannot be reused even with new nonce if same hash or new amount
        (bool approved, bool used,) = vault.approvals(cardId, ih);
        assertTrue(approved);
        assertTrue(used);
    }

    function test_syncCircuitLatch_freezesCardOnLatchOutputOne() public {
        uint256 cardId = _createDefaultCard(false);

        // Input hex"01" triggers mock LATCH state=1 -> freezes card
        vm.prank(owner);
        bool triggered = vault.syncCircuitLatch(cardId, hex"01");
        assertTrue(triggered);
        assertEq(uint8(vault.getCard(cardId).status), uint8(ClearGateVault.CardStatus.Frozen));

        // Owner cannot unfreeze; only guardian can unfreeze
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Unauthorized.selector, "GUARDIAN"));
        vault.toggleFreeze(cardId, false);

        vm.prank(guardian);
        vault.toggleFreeze(cardId, false);
        assertEq(uint8(vault.getCard(cardId).status), uint8(ClearGateVault.CardStatus.Active));
    }

    // --- 5. Role Separation, Revoke Grace Period, & Naive Contrast ---

    function test_revokeAndWithdraw_enforcesGracePeriodAndPreservesSettledFunds() public {
        uint256 cardId = _createDefaultCard(false);
        uint64 exp = uint64(block.timestamp + 1 days);

        ClearGateVault.SpendingVoucher[] memory b = new ClearGateVault.SpendingVoucher[](1);
        b[0] = _signVoucher(agentPk, cardId, merchantA, 2 * DECIMALS, 1, exp);
        vault.settleBatch(cardId, b);

        vm.prank(owner);
        vault.revokeCard(cardId);

        // During grace period, owner cannot rug-pull remaining funds
        vm.prank(owner);
        vm.expectRevert(ClearGateVault.GracePeriodActive.selector);
        vault.withdrawRemaining(cardId);

        // After 300s grace period, owner withdraws exact remaining 48 USDT0
        vm.warp(block.timestamp + 300);
        uint256 ownerBefore = usdt.balanceOf(owner);
        vm.prank(owner);
        vault.withdrawRemaining(cardId);
        assertEq(usdt.balanceOf(owner) - ownerBefore, 48 * DECIMALS);
    }

    function test_naiveVsClearGate_promptInjectionDrainContrast() public {
        uint256 cardId = _createDefaultCard(true);
        uint64 exp = uint64(block.timestamp + 1 days);

        // Fooled agent drains ClearGateNaive completely
        vm.prank(agentSigner);
        naive.pay(attacker, 100 * DECIMALS);
        assertEq(usdt.balanceOf(address(naive)), 0);
        assertEq(usdt.balanceOf(attacker), 100 * DECIMALS);

        // Same fooled agent tries to drain ClearGateVault -> blocked with RECIPIENT_NOT_ALLOWED
        ClearGateVault.SpendingVoucher memory vDrain =
            _signVoucher(agentPk, cardId, attacker, 50 * DECIMALS, 1, exp);
        (bool ok, string memory code) = vault.trySimulateAndRecord(cardId, vDrain);
        assertFalse(ok);
        assertEq(code, "RECIPIENT_NOT_ALLOWED");
        assertEq(usdt.balanceOf(attacker), 100 * DECIMALS);
        assertEq(vault.remainingTotalBudget(cardId), 50 * DECIMALS);
    }

    // --- 6. Edge-Case Hardening Tests (Circuit Fail-Closed, Revoke Grace Window, Config Guards) ---

    function test_circuitRevert_failsClosedWithCardFrozen() public {
        uint256 cardId = _createDefaultCard(true);
        uint64 exp = uint64(block.timestamp + 1 days);

        processor.setShouldRevert(CIRCUIT_ID, true);
        ClearGateVault.SpendingVoucher memory v = _signVoucher(agentPk, cardId, merchantA, DECIMALS, 1, exp);

        (bool ok, string memory code) = vault.trySimulateAndRecord(cardId, v);
        assertFalse(ok);
        assertEq(code, "CARD_FROZEN");

        ClearGateVault.SpendingVoucher[] memory batch = new ClearGateVault.SpendingVoucher[](1);
        batch[0] = v;
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Refused.selector, "CARD_FROZEN"));
        vault.settleBatch(cardId, batch);
    }

    function test_revokeGraceWindow_allowsSettleDuringGraceAndBlocksAfter() public {
        uint256 cardId = _createDefaultCard(false);
        uint64 exp = uint64(block.timestamp + 1 days);

        uint256 t0 = block.timestamp;
        vm.prank(owner);
        vault.revokeCard(cardId);

        // Within 300s grace period: previously signed voucher settles cleanly
        vm.warp(t0 + 150);
        ClearGateVault.SpendingVoucher[] memory b1 = new ClearGateVault.SpendingVoucher[](1);
        b1[0] = _signVoucher(agentPk, cardId, merchantA, DECIMALS, 1, exp);
        vault.settleBatch(cardId, b1);
        assertEq(usdt.balanceOf(merchantA), 998_000);

        // Once grace period expires (>= 300s): settleBatch is blocked with CARD_FROZEN
        vm.warp(t0 + 300);
        ClearGateVault.SpendingVoucher[] memory b2 = new ClearGateVault.SpendingVoucher[](1);
        b2[0] = _signVoucher(agentPk, cardId, merchantA, 2 * DECIMALS, 2, exp);
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Refused.selector, "CARD_FROZEN"));
        vault.settleBatch(cardId, b2);
    }

    function test_createCard_rejectsSpoofedCircuitAndInvalidConfigs() public {
        address[] memory allow = new address[](1);
        allow[0] = merchantA;

        ClearGateVault.CardConfig memory cfg = ClearGateVault.CardConfig({
            owner: attacker, // attacker does NOT own CIRCUIT_ID
            guardian: guardian,
            agentSigner: agentSigner,
            circuitContainer: container,
            processorAddress: address(processor),
            circuitId: CIRCUIT_ID,
            token: address(usdt),
            perPaymentCap: 5 * DECIMALS,
            dailyCap: 10 * DECIMALS,
            totalBudget: 50 * DECIMALS,
            approvalThreshold: 2 * DECIMALS,
            expiry: uint64(block.timestamp + 7 days),
            gracePeriod: 300,
            feeBps: 20,
            enforceCircuitGate: true,
            sandboxEnabled: true
        });

        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Unauthorized.selector, "CIRCUIT_HOLDER"));
        vault.createCard(cfg, allow);

        // Valid holder, mismatched container
        cfg.owner = owner;
        cfg.circuitContainer = makeAddr("wrongContainer");
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.InvalidConfig.selector, "CONTAINER_MISMATCH"));
        vault.createCard(cfg, allow);

        // Fee above MAX_FEE_BPS (100)
        cfg.circuitContainer = container;
        cfg.feeBps = 101;
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.InvalidConfig.selector, "FEE_TOO_HIGH"));
        vault.createCard(cfg, allow);
    }

    function test_loosenRules_enforcesMaxAllowlist16() public {
        uint256 cardId = _createDefaultCard(false);
        uint64 exp = uint64(block.timestamp + 7 days);

        // Card already has 2 merchants; adding 14 reaches 16 (succeeds), adding 15th reverts ALLOWLIST_FULL
        address[] memory add14 = new address[](14);
        for (uint256 i = 0; i < 14; i++) {
            add14[i] = address(uint160(0x1000 + i));
        }
        vm.prank(guardian);
        vault.loosenRules(cardId, 5 * DECIMALS, 20 * DECIMALS, 50 * DECIMALS, 3 * DECIMALS, exp, add14);
        assertEq(vault.getCard(cardId).allowlistCount, 16);

        address[] memory add17th = new address[](1);
        add17th[0] = address(uint160(0x2000));
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.InvalidConfig.selector, "ALLOWLIST_FULL"));
        vault.loosenRules(cardId, 5 * DECIMALS, 20 * DECIMALS, 50 * DECIMALS, 3 * DECIMALS, exp, add17th);
    }

    // --- 7. Winner Upgrades & Audit Fixes (Trust Score, Proof-of-Intent, Auto-Risk, ECDSA.tryRecover, State Reset) ---

    function test_malformedSignature_returnsDeterministicInvalidSignatureWithoutRevert() public {
        uint256 cardId = _createDefaultCard(true);
        uint64 exp = uint64(block.timestamp + 1 days);

        ClearGateVault.SpendingVoucher memory badLen =
            _signVoucher(agentPk, cardId, merchantA, DECIMALS, 1, exp);
        badLen.signature = hex"1234"; // invalid length (2 bytes)

        (bool viewOk, string memory viewReason,) = vault.viewCheckVoucher(cardId, badLen);
        assertFalse(viewOk);
        assertEq(viewReason, "INVALID_SIGNATURE");

        (bool simOk, string memory simReason) = vault.trySimulateAndRecord(cardId, badLen);
        assertFalse(simOk);
        assertEq(simReason, "INVALID_SIGNATURE");
    }

    function test_gracePeriod_trySimulateAndRecordMatchesSettleBatchAndViewCheck() public {
        uint256 cardId = _createDefaultCard(true);
        uint64 exp = uint64(block.timestamp + 1 days);
        uint256 t0 = block.timestamp;

        vm.prank(owner);
        vault.revokeCard(cardId);

        vm.warp(t0 + 150);
        ClearGateVault.SpendingVoucher memory v =
            _signVoucher(agentPk, cardId, merchantA, DECIMALS, 1, exp);
        (bool viewOk, string memory viewCode,) = vault.viewCheckVoucher(cardId, v);
        assertTrue(viewOk);
        assertEq(viewCode, "VERIFIED");

        (bool simOk, string memory simCode) = vault.trySimulateAndRecord(cardId, v);
        assertTrue(simOk);
        assertEq(simCode, "SETTLED");
    }

    function test_toggleFreezeUnfreeze_resetsStatefulCircuitLatchState() public {
        uint256 cardId = _createDefaultCard(true);
        uint64 exp = uint64(block.timestamp + 1 days);

        vm.prank(owner);
        bool triggered = vault.syncCircuitLatch(cardId, hex"03");
        assertTrue(triggered);
        assertEq(uint8(vault.getCard(cardId).status), uint8(ClearGateVault.CardStatus.Frozen));

        // Guardian unfreezes: clears circuitState so stateful TapeOut processor recovers to Active
        vm.prank(guardian);
        vault.toggleFreeze(cardId, false);
        assertEq(vault.getCard(cardId).circuitState.length, 0);

        ClearGateVault.SpendingVoucher memory v =
            _signVoucher(agentPk, cardId, merchantA, DECIMALS, 1, exp);
        (bool simOk, string memory simCode) = vault.trySimulateAndRecord(cardId, v);
        assertTrue(simOk);
        assertEq(simCode, "SETTLED");
    }

    function test_agentTrustScore_proofOfIntent_andAutoRiskHardwareCircuit() public {
        address[] memory allow = new address[](1);
        allow[0] = merchantA;
        ClearGateVault.CardConfig memory cfg = ClearGateVault.CardConfig({
            owner: owner,
            guardian: guardian,
            agentSigner: agentSigner,
            circuitContainer: container,
            processorAddress: address(processor),
            circuitId: CIRCUIT_ID,
            token: address(usdt),
            perPaymentCap: 5 * DECIMALS,
            dailyCap: 10 * DECIMALS,
            totalBudget: 50 * DECIMALS,
            approvalThreshold: 2 * DECIMALS,
            expiry: uint64(block.timestamp + 7 days),
            gracePeriod: 300,
            feeBps: 20,
            enforceCircuitGate: true,
            sandboxEnabled: true
        });

        vm.prank(owner);
        uint256 cardId = vault.createCardWithDeposit(cfg, allow, 50 * DECIMALS);
        assertEq(vault.getCard(cardId).deposited, 50 * DECIMALS);

        // Baseline fresh score = 5000 bps (50.00 / 100)
        (uint16 s0,,,,,) = vault.getAgentTrustScore(cardId);
        assertEq(s0, 5000);

        uint64 exp = uint64(block.timestamp + 1 days);
        bytes32 rHash = keccak256("Query verified oracle market feed");
        ClearGateVault.SpendingVoucher memory vOk =
            _signVoucher(agentPk, cardId, merchantA, DECIMALS, 1, exp);
        (bool ok1,) = vault.trySimulateAndRecordWithReason(cardId, vOk, rHash);
        assertTrue(ok1);

        (uint16 s1, uint64 settled1, uint64 ref1,,, bytes32 storedReason) = vault.getAgentTrustScore(cardId);
        assertEq(s1, 5250);
        assertEq(settled1, 1);
        assertEq(ref1, 0);
        assertEq(storedReason, rHash);

        // Trigger 3 refusals -> score drops & permissionless syncAutoRiskCircuit trips hardware LATCH!
        ClearGateVault.SpendingVoucher memory vBad =
            _signVoucher(agentPk, cardId, attacker, 2 * DECIMALS, 1, exp);
        for (uint256 i = 0; i < 3; i++) {
            (bool rOk,) = vault.trySimulateAndRecordWithReason(cardId, vBad, keccak256("rogue"));
            assertFalse(rOk);
        }

        (, uint64 settled2, uint64 ref2,,,) = vault.getAgentTrustScore(cardId);
        assertEq(settled2, 1);
        assertEq(ref2, 3);
        assertEq(uint8(vault.computeRiskInputByte(cardId)), 0x01);

        vm.prank(attacker); // Watchdog can trigger once refusalCount >= AUTO_RISK_REFUSAL_THRESHOLD
        (bool freezeTriggered, bytes1 riskByte) = vault.syncAutoRiskCircuit(cardId);
        assertTrue(freezeTriggered);
        assertEq(uint8(riskByte), 0x01);
        assertEq(uint8(vault.getCard(cardId).status), uint8(ClearGateVault.CardStatus.Frozen));

        (uint16 sFrozen,,,, uint64 latchTrips,) = vault.getAgentTrustScore(cardId);
        assertEq(latchTrips, 1);
        assertLe(sFrozen, 1500);
    }

    function test_createCard_rejectsUnopenedContainer() public {
        opener.setContainer(address(processor), CIRCUIT_ID, container, false);
        address[] memory allow = new address[](1);
        allow[0] = merchantA;
        ClearGateVault.CardConfig memory cfg = ClearGateVault.CardConfig({
            owner: owner,
            guardian: guardian,
            agentSigner: agentSigner,
            circuitContainer: container,
            processorAddress: address(processor),
            circuitId: CIRCUIT_ID,
            token: address(usdt),
            perPaymentCap: 5 * DECIMALS,
            dailyCap: 10 * DECIMALS,
            totalBudget: 50 * DECIMALS,
            approvalThreshold: 2 * DECIMALS,
            expiry: uint64(block.timestamp + 7 days),
            gracePeriod: 300,
            feeBps: 20,
            enforceCircuitGate: true,
            sandboxEnabled: true
        });
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.InvalidConfig.selector, "CONTAINER_NOT_OPENED"));
        vault.createCard(cfg, allow);
    }
}
