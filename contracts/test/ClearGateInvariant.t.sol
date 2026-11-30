// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ClearGateVault} from "../src/ClearGateVault.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockTapeOutProcessor, MockContainerOpener} from "./mocks/MockTapeOut.sol";

contract ClearGateHandler is Test {
    ClearGateVault public immutable vault;
    MockERC20 public immutable usdt;
    MockTapeOutProcessor public immutable processor;

    uint256 public immutable cardId;
    uint256 public immutable circuitId;

    uint256 internal immutable ownerPk;
    uint256 internal immutable guardianPk;
    uint256 internal immutable agentPk;
    uint256 internal immutable attackerPk;

    address public immutable owner;
    address public immutable guardian;
    address public immutable agentSigner;
    address public immutable attacker;
    address public immutable treasury;
    address[2] public merchants;

    uint256 public constant DECIMALS = 1e6;

    // Ghost variables for invariant assertions
    uint256[2] public prevLastNonce;
    uint256[2] public prevLastCumulative;
    bool public monotonicityViolated;
    bool public settledWhileFrozen;
    bool public settledAfterRevokeGrace;
    bool public alienPaid;
    uint256 public totalDepositedGhost;

    constructor(
        ClearGateVault _vault,
        MockERC20 _usdt,
        MockTapeOutProcessor _processor,
        uint256 _cardId,
        uint256 _circuitId,
        uint256 _ownerPk,
        uint256 _guardianPk,
        uint256 _agentPk,
        uint256 _attackerPk,
        address _treasury,
        address _merchantA,
        address _merchantB
    ) {
        vault = _vault;
        usdt = _usdt;
        processor = _processor;
        cardId = _cardId;
        circuitId = _circuitId;
        ownerPk = _ownerPk;
        guardianPk = _guardianPk;
        agentPk = _agentPk;
        attackerPk = _attackerPk;
        owner = vm.addr(_ownerPk);
        guardian = vm.addr(_guardianPk);
        agentSigner = vm.addr(_agentPk);
        attacker = vm.addr(_attackerPk);
        treasury = _treasury;
        merchants[0] = _merchantA;
        merchants[1] = _merchantB;

        totalDepositedGhost = _vault.getCard(_cardId).deposited;
    }

    function deposit(uint256 amount) external {
        amount = bound(amount, 1, 100 * DECIMALS);
        ClearGateVault.CardMandate memory cBefore = vault.getCard(cardId);

        if (cBefore.status == ClearGateVault.CardStatus.Revoked) {
            vm.prank(owner);
            try vault.depositCollateral(cardId, amount) {
                revert("deposit succeeded while revoked");
            } catch {}
            return;
        }

        usdt.mint(owner, amount);
        vm.prank(owner);
        usdt.approve(address(vault), amount);
        vm.prank(owner);
        vault.depositCollateral(cardId, amount);

        totalDepositedGhost += amount;
        _postActionCheck(cBefore);
    }

    function settleValidMicroVoucher(uint256 merchantIdx, uint256 delta, uint256 warpSeconds) external {
        warpSeconds = bound(warpSeconds, 0, 1 days);
        if (warpSeconds > 0) {
            vm.warp(block.timestamp + warpSeconds);
        }

        address merchant = merchants[merchantIdx % 2];
        ClearGateVault.CardMandate memory cBefore = vault.getCard(cardId);
        (uint256 lastCum, uint256 lastNonce) = vault.merchantStates(cardId, merchant);

        uint256 maxMicro = cBefore.perPaymentCap < cBefore.approvalThreshold
            ? cBefore.perPaymentCap
            : cBefore.approvalThreshold;
        uint256 remTotal = vault.remainingTotalBudget(cardId);
        uint256 remDaily = vault.remainingDailyBudget(cardId);

        uint256 cap = maxMicro;
        if (remTotal < cap) cap = remTotal;
        if (remDaily < cap) cap = remDaily;
        if (cap == 0) return;

        delta = bound(delta, 1, cap);

        ClearGateVault.SpendingVoucher[] memory batch = new ClearGateVault.SpendingVoucher[](1);
        batch[0] = _signVoucher(
            agentPk,
            merchant,
            lastCum + delta,
            lastNonce + 1,
            uint64(block.timestamp + 1 hours)
        );

        bool circuitLatched =
            cBefore.circuitState.length > 0 && (uint8(cBefore.circuitState[0]) & 0x01) == 1;
        bool frozenBefore =
            (cBefore.status == ClearGateVault.CardStatus.Frozen) || processor.latchLocked(circuitId) || circuitLatched;
        bool revokedPastGrace = (
            cBefore.status == ClearGateVault.CardStatus.Revoked && block.timestamp >= cBefore.revokeEffectiveAt
        );
        bool expiredBefore = block.timestamp > cBefore.expiry;

        if (frozenBefore || revokedPastGrace || expiredBefore) {
            try vault.settleBatch(cardId, batch) {
                if (frozenBefore) settledWhileFrozen = true;
                if (revokedPastGrace) settledAfterRevokeGrace = true;
            } catch {}
        } else {
            vault.settleBatch(cardId, batch);
        }

        _postActionCheck(cBefore);
    }

    function settleOverCapOrAlienAttempt(uint256 merchantSeed, uint256 amount, uint256 nonceSeed) external {
        ClearGateVault.CardMandate memory cBefore = vault.getCard(cardId);
        uint256 mode = merchantSeed % 5;

        address targetMerchant = merchants[merchantSeed % 2];
        (uint256 lastCum, uint256 lastNonce) = vault.merchantStates(cardId, targetMerchant);

        ClearGateVault.SpendingVoucher memory v;
        address alien = attacker;

        if (mode == 0) {
            // Alien (non-allowlisted) merchant attempt
            alien = address(uint160(uint256(keccak256(abi.encode("ALIEN", merchantSeed))) | 1));
            if (
                alien == merchants[0] || alien == merchants[1] || alien == treasury || alien == owner
                    || alien == address(vault) || alien == address(0)
            ) {
                alien = attacker;
            }
            uint256 delta = bound(amount, 1, 50 * DECIMALS);
            v = _signVoucher(agentPk, alien, delta, 1 + (nonceSeed % 100), uint64(block.timestamp + 1 hours));
        } else if (mode == 1) {
            // Over perPaymentCap attempt
            uint256 delta = cBefore.perPaymentCap + bound(amount, 1, 50 * DECIMALS);
            v = _signVoucher(agentPk, targetMerchant, lastCum + delta, lastNonce + 1, uint64(block.timestamp + 1 hours));
        } else if (mode == 2) {
            // Over approvalThreshold without guardian approval (if applicable), otherwise over totalBudget
            uint256 delta = cBefore.perPaymentCap > cBefore.approvalThreshold
                ? bound(amount, cBefore.approvalThreshold + 1, cBefore.perPaymentCap)
                : cBefore.totalBudget + bound(amount, 1, 50 * DECIMALS);
            v = _signVoucher(agentPk, targetMerchant, lastCum + delta, lastNonce + 1, uint64(block.timestamp + 1 hours));
        } else if (mode == 3) {
            // Stale nonce / non-increasing cumulative amount
            uint256 staleNonce = lastNonce == 0 ? 0 : nonceSeed % (lastNonce + 1);
            uint256 staleCum = lastNonce == 0 ? 0 : lastCum;
            v = _signVoucher(agentPk, targetMerchant, staleCum, staleNonce, uint64(block.timestamp + 1 hours));
        } else {
            // Forged signature signed by attackerPk
            uint256 delta = bound(amount, 1, cBefore.perPaymentCap);
            v = _signVoucher(attackerPk, targetMerchant, lastCum + delta, lastNonce + 1, uint64(block.timestamp + 1 hours));
        }

        ClearGateVault.SpendingVoucher[] memory batch = new ClearGateVault.SpendingVoucher[](1);
        batch[0] = v;

        uint256 alienBalBefore = usdt.balanceOf(alien);
        try vault.settleBatch(cardId, batch) {
            revert("invalid voucher unexpectedly settled via settleBatch");
        } catch {}

        if (cBefore.sandboxEnabled) {
            (bool ok,) = vault.trySimulateAndRecord(cardId, v);
            assertFalse(ok, "invalid voucher unexpectedly settled via trySimulateAndRecord");
        }

        if (usdt.balanceOf(alien) > alienBalBefore) {
            alienPaid = true;
        }
        if (mode == 0) {
            (uint256 alienCum, uint256 alienNonce) = vault.merchantStates(cardId, alien);
            assertEq(alienCum, 0, "alien cumulative mutated");
            assertEq(alienNonce, 0, "alien nonce mutated");
        }

        ClearGateVault.CardMandate memory cAfter = vault.getCard(cardId);
        assertEq(cAfter.totalSettled, cBefore.totalSettled, "rejected attempt mutated totalSettled");
        assertEq(cAfter.totalProtocolFees, cBefore.totalProtocolFees, "rejected attempt mutated totalProtocolFees");
        assertEq(cAfter.withdrawn, cBefore.withdrawn, "rejected attempt mutated withdrawn");

        _postActionCheck(cBefore);
    }

    function approveAndSettleLarge(uint256 merchantIdx, uint256 delta) external {
        ClearGateVault.CardMandate memory cBefore = vault.getCard(cardId);
        if (cBefore.status != ClearGateVault.CardStatus.Active) return;
        if (block.timestamp > cBefore.expiry) return;
        if (processor.latchLocked(circuitId)) return;
        if (cBefore.circuitState.length > 0 && (uint8(cBefore.circuitState[0]) & 0x01) == 1) return;
        if (cBefore.perPaymentCap <= cBefore.approvalThreshold) return;

        address merchant = merchants[merchantIdx % 2];
        (uint256 lastCum, uint256 lastNonce) = vault.merchantStates(cardId, merchant);

        uint256 remTotal = vault.remainingTotalBudget(cardId);
        uint256 remDaily = vault.remainingDailyBudget(cardId);
        uint256 maxDelta = cBefore.perPaymentCap;
        if (remTotal < maxDelta) maxDelta = remTotal;
        if (remDaily < maxDelta) maxDelta = remDaily;
        if (maxDelta <= cBefore.approvalThreshold) return;

        delta = bound(delta, cBefore.approvalThreshold + 1, maxDelta);
        uint256 nextNonce = lastNonce + 1;
        uint64 exp = uint64(block.timestamp + 1 hours);

        bytes32 ih = vault.computeIntentHash(cardId, merchant, delta, nextNonce);
        vm.prank(guardian);
        vault.approveIntent(cardId, ih, exp);

        ClearGateVault.SpendingVoucher[] memory batch = new ClearGateVault.SpendingVoucher[](1);
        batch[0] = _signVoucher(agentPk, merchant, lastCum + delta, nextNonce, exp);

        vault.settleBatch(cardId, batch);
        _postActionCheck(cBefore);
    }

    function tightenCaps(uint256 newPer, uint256 newDaily) external {
        ClearGateVault.CardMandate memory cBefore = vault.getCard(cardId);
        if (cBefore.status == ClearGateVault.CardStatus.Revoked) return;

        uint256 effectiveDailySpent =
            block.timestamp >= cBefore.dailyWindowStart + 1 days ? 0 : cBefore.dailySpent;

        uint256 minPer = cBefore.perPaymentCap / 4;
        if (minPer == 0) minPer = 1;
        newPer = bound(newPer, minPer, cBefore.perPaymentCap);

        uint256 minDaily = newPer > effectiveDailySpent ? newPer : effectiveDailySpent;
        if (minDaily > cBefore.dailyCap) return;
        newDaily = bound(newDaily, minDaily, cBefore.dailyCap);

        address[] memory rm = new address[](0);
        vm.prank(owner);
        vault.tightenRules(
            cardId, newPer, newDaily, cBefore.totalBudget, cBefore.approvalThreshold, cBefore.expiry, rm
        );

        _postActionCheck(cBefore);
    }

    function toggleManualFreeze(bool freeze) external {
        ClearGateVault.CardMandate memory cBefore = vault.getCard(cardId);
        if (cBefore.status == ClearGateVault.CardStatus.Revoked) {
            vm.prank(guardian);
            try vault.toggleFreeze(cardId, freeze) {
                revert("toggled freeze on revoked card");
            } catch {}
            return;
        }

        if (freeze) {
            vm.prank(owner);
            vault.toggleFreeze(cardId, true);
        } else {
            vm.prank(guardian);
            vault.toggleFreeze(cardId, false);
        }

        _postActionCheck(cBefore);
    }

    function triggerCircuitLock(bool lock) external {
        ClearGateVault.CardMandate memory cBefore = vault.getCard(cardId);
        processor.setCircuit(circuitId, owner, lock);

        if (cBefore.status != ClearGateVault.CardStatus.Revoked) {
            vm.prank(owner);
            vault.syncCircuitLatch(cardId, lock ? bytes(hex"01") : bytes(hex"00"));
        }

        _postActionCheck(cBefore);
    }

    function warpTime(uint256 secondsDelta) external {
        ClearGateVault.CardMandate memory cBefore = vault.getCard(cardId);
        secondsDelta = bound(secondsDelta, 1, 1 days);
        vm.warp(block.timestamp + secondsDelta);
        _postActionCheck(cBefore);
    }

    function revokeAndTryWithdraw() external {
        ClearGateVault.CardMandate memory cBefore = vault.getCard(cardId);

        if (cBefore.status != ClearGateVault.CardStatus.Revoked) {
            vm.prank(owner);
            vault.revokeCard(cardId);

            // Must fail during active grace period
            vm.prank(owner);
            try vault.withdrawRemaining(cardId) {
                revert("withdraw succeeded during grace period");
            } catch {}
        } else if (block.timestamp < cBefore.revokeEffectiveAt) {
            vm.prank(owner);
            try vault.withdrawRemaining(cardId) {
                revert("withdraw succeeded before grace expiry");
            } catch {}
        } else {
            uint256 used = cBefore.totalSettled + cBefore.totalProtocolFees + cBefore.withdrawn;
            uint256 remaining = cBefore.deposited > used ? cBefore.deposited - used : 0;
            vm.prank(owner);
            if (remaining > 0) {
                vault.withdrawRemaining(cardId);
            } else {
                try vault.withdrawRemaining(cardId) {
                    revert("withdraw succeeded with zero remaining");
                } catch {}
            }
        }

        _postActionCheck(cBefore);
    }

    function _signVoucher(
        uint256 signerPk,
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

    function _postActionCheck(ClearGateVault.CardMandate memory cBefore) internal {
        ClearGateVault.CardMandate memory cAfter = vault.getCard(cardId);

        if (
            cBefore.status == ClearGateVault.CardStatus.Frozen
                && (cAfter.totalSettled > cBefore.totalSettled || cAfter.totalProtocolFees > cBefore.totalProtocolFees)
        ) {
            settledWhileFrozen = true;
        }

        for (uint256 i = 0; i < 2; i++) {
            (uint256 cum, uint256 nonce) = vault.merchantStates(cardId, merchants[i]);
            if (nonce < prevLastNonce[i] || cum < prevLastCumulative[i]) {
                monotonicityViolated = true;
            }
            prevLastNonce[i] = nonce;
            prevLastCumulative[i] = cum;
        }
    }
}

contract ClearGateInvariantTest is Test {
    ClearGateVault internal vault;
    MockERC20 internal usdt;
    MockTapeOutProcessor internal processor;
    MockContainerOpener internal opener;
    ClearGateHandler internal handler;

    uint256 internal constant OWNER_PK = 0xA11CE;
    uint256 internal constant GUARDIAN_PK = 0xB0B;
    uint256 internal constant AGENT_PK = 0xA6E17;
    uint256 internal constant ATTACKER_PK = 0xBAD;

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
    uint256 internal cardId;

    function setUp() public {
        owner = vm.addr(OWNER_PK);
        guardian = vm.addr(GUARDIAN_PK);
        agentSigner = vm.addr(AGENT_PK);
        attacker = vm.addr(ATTACKER_PK);

        usdt = new MockERC20("Tether USD0", "USDT0", 6);
        processor = new MockTapeOutProcessor();
        opener = new MockContainerOpener();

        container = opener.accountOf(address(processor), CIRCUIT_ID);
        opener.setContainer(address(processor), CIRCUIT_ID, container, true);
        processor.setCircuit(CIRCUIT_ID, owner, false);

        vault = new ClearGateVault(address(opener), treasury);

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
            perPaymentCap: 10 * DECIMALS,
            dailyCap: 25 * DECIMALS,
            totalBudget: 200 * DECIMALS,
            approvalThreshold: 2 * DECIMALS,
            expiry: uint64(block.timestamp + 30 days),
            gracePeriod: 300,
            feeBps: 20, // 0.20%
            enforceCircuitGate: true,
            sandboxEnabled: true
        });

        usdt.mint(owner, 100 * DECIMALS);
        vm.startPrank(owner);
        usdt.approve(address(vault), type(uint256).max);
        cardId = vault.createCard(cfg, allow);
        vault.depositCollateral(cardId, 100 * DECIMALS);
        vm.stopPrank();

        handler = new ClearGateHandler(
            vault,
            usdt,
            processor,
            cardId,
            CIRCUIT_ID,
            OWNER_PK,
            GUARDIAN_PK,
            AGENT_PK,
            ATTACKER_PK,
            treasury,
            merchantA,
            merchantB
        );

        targetContract(address(handler));
    }

    // --- 5 Hard Security Invariants ---

    function invariant_I1_conservationOfFunds() public view {
        ClearGateVault.CardMandate memory card = vault.getCard(cardId);
        uint256 outflows = card.totalSettled + card.totalProtocolFees + card.withdrawn;
        assertLe(outflows, card.deposited, "I1: outflows exceed deposited");
        assertGe(
            usdt.balanceOf(address(vault)),
            card.deposited - outflows,
            "I1: vault balance below unspent collateral"
        );
    }

    function invariant_I2_budgetAndDailyCapRespected() public view {
        ClearGateVault.CardMandate memory card = vault.getCard(cardId);
        assertLe(card.totalSettled + card.totalProtocolFees, card.totalBudget, "I2: totalBudget exceeded");
        if (block.timestamp < card.dailyWindowStart + 1 days) {
            assertLe(card.dailySpent, card.dailyCap, "I2: dailyCap exceeded within 24h window");
        }
    }

    function invariant_I3_merchantMonotonicity() public view {
        assertFalse(handler.monotonicityViolated(), "I3: merchant nonce or cumulative decreased");
        for (uint256 i = 0; i < 2; i++) {
            address m = handler.merchants(i);
            (uint256 cum, uint256 nonce) = vault.merchantStates(cardId, m);
            assertGe(nonce, handler.prevLastNonce(i), "I3: nonce regressed");
            assertGe(cum, handler.prevLastCumulative(i), "I3: cumulative regressed");
        }
    }

    function invariant_I4_allowlistAndFeeIntegrity() public view {
        ClearGateVault.CardMandate memory card = vault.getCard(cardId);
        assertFalse(handler.alienPaid(), "I4: non-allowlisted merchant paid");
        assertFalse(handler.settledAfterRevokeGrace(), "I4: settled after revoke grace period");
        assertEq(usdt.balanceOf(attacker), 0, "I4: attacker received funds");
        (uint256 attackerCum, uint256 attackerNonce) = vault.merchantStates(cardId, attacker);
        assertEq(attackerCum, 0, "I4: attacker cumulative state mutated");
        assertEq(attackerNonce, 0, "I4: attacker nonce state mutated");
        assertEq(
            usdt.balanceOf(merchantA) + usdt.balanceOf(merchantB),
            card.totalSettled,
            "I4: merchant payouts do not match totalSettled"
        );
        assertEq(
            usdt.balanceOf(treasury),
            card.totalProtocolFees,
            "I4: treasury balance does not match totalProtocolFees"
        );
    }

    function invariant_I5_frozenBlocksSettlement() public view {
        assertFalse(handler.settledWhileFrozen(), "I5: settlement occurred while card was Frozen");
    }

    // --- Stateless Fuzz Tests ---

    function testFuzz_replayNeverPaysTwice(uint256 delta, uint256 nonce, uint8 merchantSeed) public {
        delta = bound(delta, 1, 2 * DECIMALS);
        nonce = bound(nonce, 1, type(uint128).max);
        address merchant = merchantSeed % 2 == 0 ? merchantA : merchantB;
        uint64 exp = uint64(block.timestamp + 1 days);

        ClearGateVault.SpendingVoucher memory v =
            _signLocalVoucher(AGENT_PK, cardId, merchant, delta, nonce, exp);
        ClearGateVault.SpendingVoucher[] memory batch = new ClearGateVault.SpendingVoucher[](1);
        batch[0] = v;

        vault.settleBatch(cardId, batch);

        uint256 merchantBalAfterFirst = usdt.balanceOf(merchant);
        uint256 treasuryBalAfterFirst = usdt.balanceOf(treasury);
        uint256 expectedFee = (delta * 20) / 10_000;
        assertEq(merchantBalAfterFirst, delta - expectedFee);
        assertEq(treasuryBalAfterFirst, expectedFee);

        // Exact replay must revert STALE_NONCE
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Refused.selector, "STALE_NONCE"));
        vault.settleBatch(cardId, batch);

        // Sandbox replay must return (false, STALE_NONCE) without paying
        (bool ok, string memory code) = vault.trySimulateAndRecord(cardId, v);
        assertFalse(ok);
        assertEq(code, "STALE_NONCE");
        assertEq(usdt.balanceOf(merchant), merchantBalAfterFirst);
        assertEq(usdt.balanceOf(treasury), treasuryBalAfterFirst);

        // Same nonce with higher cumulativeAmount must also be rejected
        ClearGateVault.SpendingVoucher memory vSameNonce =
            _signLocalVoucher(AGENT_PK, cardId, merchant, delta + 1, nonce, exp);
        ClearGateVault.SpendingVoucher[] memory batchSameNonce = new ClearGateVault.SpendingVoucher[](1);
        batchSameNonce[0] = vSameNonce;
        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Refused.selector, "STALE_NONCE"));
        vault.settleBatch(cardId, batchSameNonce);
    }

    function testFuzz_forgedSignatureAlwaysRejected(
        uint256 forgedPk,
        uint256 delta,
        uint256 nonce,
        uint8 merchantSeed
    ) public {
        uint256 secp256k1N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        forgedPk = bound(forgedPk, 1, secp256k1N - 1);
        if (forgedPk == AGENT_PK) {
            forgedPk = ATTACKER_PK;
        }

        delta = bound(delta, 1, 2 * DECIMALS);
        nonce = bound(nonce, 1, type(uint128).max);
        address merchant = merchantSeed % 2 == 0 ? merchantA : merchantB;
        uint64 exp = uint64(block.timestamp + 1 days);

        ClearGateVault.SpendingVoucher memory forged =
            _signLocalVoucher(forgedPk, cardId, merchant, delta, nonce, exp);
        ClearGateVault.SpendingVoucher[] memory batch = new ClearGateVault.SpendingVoucher[](1);
        batch[0] = forged;

        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Refused.selector, "INVALID_SIGNATURE"));
        vault.settleBatch(cardId, batch);

        (bool ok, string memory code) = vault.trySimulateAndRecord(cardId, forged);
        assertFalse(ok);
        assertEq(code, "INVALID_SIGNATURE");
        assertEq(usdt.balanceOf(merchant), 0);
        assertEq(usdt.balanceOf(treasury), 0);
        (uint256 cum, uint256 lastNonce) = vault.merchantStates(cardId, merchant);
        assertEq(cum, 0);
        assertEq(lastNonce, 0);
    }

    function testFuzz_rolling24HourResetBoundary(
        uint256 spentBefore,
        uint256 warpBeforeReset,
        uint256 afterDelta
    ) public {
        // Fresh card with dailyCap = 10, perPaymentCap = 5, approvalThreshold = 5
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
            totalBudget: 100 * DECIMALS,
            approvalThreshold: 5 * DECIMALS,
            expiry: uint64(block.timestamp + 30 days),
            gracePeriod: 300,
            feeBps: 20,
            enforceCircuitGate: true,
            sandboxEnabled: true
        });

        usdt.mint(owner, 100 * DECIMALS);
        vm.startPrank(owner);
        uint256 fuzzCardId = vault.createCard(cfg, allow);
        vault.depositCollateral(fuzzCardId, 100 * DECIMALS);
        vm.stopPrank();

        uint256 t0 = block.timestamp;
        uint64 exp = uint64(t0 + 5 days);

        // Spend between 5.000001 and 10.000000 USDT0 across 2 merchants so remainingDaily < 5 USDT0
        spentBefore = bound(spentBefore, 5 * DECIMALS + 1, 10 * DECIMALS);
        uint256 spendA = spentBefore / 2;
        uint256 spendB = spentBefore - spendA;

        ClearGateVault.SpendingVoucher[] memory b1 = new ClearGateVault.SpendingVoucher[](2);
        b1[0] = _signLocalVoucher(AGENT_PK, fuzzCardId, merchantA, spendA, 1, exp);
        b1[1] = _signLocalVoucher(AGENT_PK, fuzzCardId, merchantB, spendB, 1, exp);
        vault.settleBatch(fuzzCardId, b1);

        uint256 remDaily = 10 * DECIMALS - spentBefore;
        assertEq(vault.remainingDailyBudget(fuzzCardId), remDaily);

        uint256 nextDelta = bound(afterDelta, remDaily + 1, 5 * DECIMALS);
        warpBeforeReset = bound(warpBeforeReset, 0, 86399);

        // Inside 24h window (< 86400s): daily cap has NOT reset
        vm.warp(t0 + warpBeforeReset);
        assertEq(vault.remainingDailyBudget(fuzzCardId), remDaily);

        ClearGateVault.SpendingVoucher memory vNext =
            _signLocalVoucher(AGENT_PK, fuzzCardId, merchantA, spendA + nextDelta, 2, exp);
        ClearGateVault.SpendingVoucher[] memory bFail = new ClearGateVault.SpendingVoucher[](1);
        bFail[0] = vNext;

        vm.expectRevert(abi.encodeWithSelector(ClearGateVault.Refused.selector, "LIMIT_EXCEEDED"));
        vault.settleBatch(fuzzCardId, bFail);

        // Exactly at 86400s: rolling 24h window resets to full dailyCap
        vm.warp(t0 + 86400);
        assertEq(vault.remainingDailyBudget(fuzzCardId), 10 * DECIMALS);

        vault.settleBatch(fuzzCardId, bFail);
        assertEq(vault.remainingDailyBudget(fuzzCardId), 10 * DECIMALS - nextDelta);
    }

    function _signLocalVoucher(
        uint256 signerPk,
        uint256 _cardId,
        address merchant,
        uint256 cumulativeAmount,
        uint256 nonce,
        uint64 validUntil
    ) internal view returns (ClearGateVault.SpendingVoucher memory v) {
        v = ClearGateVault.SpendingVoucher({
            cardId: _cardId,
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
}
