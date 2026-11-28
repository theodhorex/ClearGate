// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ITapeOutProcessor, IContainerOpener} from "./interfaces/ITapeOut.sol";

/// @title ClearGateVault
/// @notice Programmable corporate card vault for AI agents on X Layer & TapeOut.
/// @dev Separates card custody/policy from agent EIP-712 signing keys, enforces allowlists,
///      per-payment caps, rolling 24h daily caps, guardian intent approvals, TapeOut circuit
///      kill-switches, and gas-saving batch voucher settlement with protocol fees.
contract ClearGateVault is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum CardStatus {
        Active,
        Frozen,
        Revoked
    }

    struct CardConfig {
        address owner;
        address guardian;
        address agentSigner;
        address circuitContainer;
        address processorAddress;
        uint256 circuitId;
        address token;
        uint256 perPaymentCap;
        uint256 dailyCap;
        uint256 totalBudget;
        uint256 approvalThreshold;
        uint64 expiry;
        uint64 gracePeriod;
        uint16 feeBps;
        bool enforceCircuitGate;
        bool sandboxEnabled;
    }

    struct CardMandate {
        address owner;
        address guardian;
        address agentSigner;
        address circuitContainer;
        address processorAddress;
        uint256 circuitId;
        address token;
        uint256 deposited;
        uint256 totalSettled;
        uint256 totalProtocolFees;
        uint256 withdrawn;
        uint256 perPaymentCap;
        uint256 dailyCap;
        uint256 dailyWindowStart;
        uint256 dailySpent;
        uint256 totalBudget;
        uint256 approvalThreshold;
        uint64 expiry;
        uint64 gracePeriod;
        uint64 revokeEffectiveAt;
        uint16 feeBps;
        uint8 allowlistCount;
        bool enforceCircuitGate;
        bool sandboxEnabled;
        CardStatus status;
        bytes circuitState;
    }

    struct SpendingVoucher {
        uint256 cardId;
        address merchant;
        uint256 cumulativeAmount;
        uint256 nonce;
        uint64 validUntil;
        bytes signature;
    }

    struct MerchantState {
        uint256 lastCumulativeAmount;
        uint256 lastNonce;
    }

    struct ApprovalRecord {
        bool approved;
        bool used;
        uint64 expiresAt;
    }

    // --- Constants ---
    uint8 public constant MAX_ALLOWLIST = 16;
    uint16 public constant MAX_FEE_BPS = 100; // 1.00%
    bytes32 public constant VOUCHER_TYPEHASH = keccak256(
        "SpendingVoucher(uint256 cardId,address merchant,uint256 cumulativeAmount,uint256 nonce,uint64 validUntil)"
    );

    // Deterministic refusal codes (aligned across contract, SDK, and /try UI)
    string public constant ERR_CARD_FROZEN = "CARD_FROZEN";
    string public constant ERR_EXPIRED = "EXPIRED";
    string public constant ERR_INVALID_SIGNATURE = "INVALID_SIGNATURE";
    string public constant ERR_RECIPIENT_NOT_ALLOWED = "RECIPIENT_NOT_ALLOWED";
    string public constant ERR_STALE_NONCE = "STALE_NONCE";
    string public constant ERR_LIMIT_EXCEEDED = "LIMIT_EXCEEDED";
    string public constant ERR_NEEDS_GUARDIAN_APPROVAL = "NEEDS_GUARDIAN_APPROVAL";

    // --- Immutables & Protocol State ---
    address public immutable containerOpener;
    address public protocolTreasury;
    address public protocolAdmin;
    uint256 public nextCardId = 1;

    // --- Card Storage ---
    mapping(uint256 => CardMandate) internal _cards;
    mapping(uint256 => mapping(address => bool)) public isAllowedMerchant;
    mapping(uint256 => mapping(address => MerchantState)) public merchantStates;
    mapping(uint256 => mapping(bytes32 => ApprovalRecord)) public approvals;

    // --- Events ---
    event CardCreated(
        uint256 indexed cardId,
        address indexed owner,
        address indexed agentSigner,
        address circuitContainer,
        address processorAddress,
        uint256 circuitId,
        address token
    );
    event CollateralDeposited(uint256 indexed cardId, address indexed sender, uint256 amount, uint256 newDeposited);
    event BatchSettled(
        uint256 indexed cardId,
        uint256 voucherCount,
        uint256 totalMerchantPayout,
        uint256 totalProtocolFee
    );
    event MerchantPaid(uint256 indexed cardId, address indexed merchant, uint256 netAmount, uint256 feeAmount);
    event PaymentRefused(uint256 indexed cardId, address indexed merchant, uint256 delta, string reasonCode);
    event IntentApproved(uint256 indexed cardId, bytes32 indexed intentHash, uint64 expiresAt);
    event RulesTightened(uint256 indexed cardId);
    event RulesLoosened(uint256 indexed cardId);
    event CardFreezeToggled(uint256 indexed cardId, bool frozen, string source);
    event CircuitLatchSynced(uint256 indexed cardId, bytes newState, bytes outputs, bool frozenTriggered);
    event CardRevoked(uint256 indexed cardId, uint64 revokeEffectiveAt);
    event CollateralWithdrawn(uint256 indexed cardId, address indexed owner, uint256 amount);
    event ProtocolTreasuryUpdated(address indexed newTreasury);

    // --- Errors ---
    error InvalidConfig(string reason);
    error Unauthorized(string role);
    error CardNotFound();
    error Refused(string reasonCode);
    error GracePeriodActive();
    error NotRevoked();
    error NotSandboxCard();
    error EmptyBatch();

    constructor(address _containerOpener, address _protocolTreasury) EIP712("ClearGateVault", "1") {
        if (_protocolTreasury == address(0)) revert InvalidConfig("ZERO_TREASURY");
        containerOpener = _containerOpener;
        protocolTreasury = _protocolTreasury;
        protocolAdmin = msg.sender;
    }

    // --- External Management ---

    function setProtocolTreasury(address newTreasury) external {
        if (msg.sender != protocolAdmin) revert Unauthorized("PROTOCOL_ADMIN");
        if (newTreasury == address(0)) revert InvalidConfig("ZERO_TREASURY");
        protocolTreasury = newTreasury;
        emit ProtocolTreasuryUpdated(newTreasury);
    }

    function createCard(CardConfig calldata cfg, address[] calldata allowlist) external returns (uint256 cardId) {
        if (cfg.owner == address(0) || cfg.guardian == address(0) || cfg.agentSigner == address(0)) {
            revert InvalidConfig("ZERO_ROLE");
        }
        if (cfg.token == address(0)) revert InvalidConfig("ZERO_TOKEN");
        if (cfg.guardian == cfg.agentSigner || cfg.owner == cfg.agentSigner) {
            revert InvalidConfig("SIGNER_ROLE_CONFLICT");
        }
        if (allowlist.length == 0 || allowlist.length > MAX_ALLOWLIST) {
            revert InvalidConfig("INVALID_ALLOWLIST_LEN");
        }
        if (cfg.perPaymentCap == 0 || cfg.perPaymentCap > cfg.dailyCap || cfg.dailyCap > cfg.totalBudget) {
            revert InvalidConfig("INVALID_CAPS");
        }
        if (cfg.expiry <= block.timestamp) revert InvalidConfig("EXPIRY_IN_PAST");
        if (cfg.feeBps > MAX_FEE_BPS) revert InvalidConfig("FEE_TOO_HIGH");

        if (cfg.processorAddress != address(0)) {
            address circuitHolder = ITapeOutProcessor(cfg.processorAddress).ownerOf(cfg.circuitId);
            if (cfg.owner != circuitHolder && cfg.owner != cfg.circuitContainer) {
                revert Unauthorized("CIRCUIT_HOLDER");
            }
            if (containerOpener != address(0)) {
                address expectedContainer =
                    IContainerOpener(containerOpener).accountOf(cfg.processorAddress, cfg.circuitId);
                if (cfg.circuitContainer != expectedContainer) revert InvalidConfig("CONTAINER_MISMATCH");
            }
        }

        cardId = nextCardId++;
        CardMandate storage card = _cards[cardId];
        card.owner = cfg.owner;
        card.guardian = cfg.guardian;
        card.agentSigner = cfg.agentSigner;
        card.circuitContainer = cfg.circuitContainer;
        card.processorAddress = cfg.processorAddress;
        card.circuitId = cfg.circuitId;
        card.token = cfg.token;
        card.perPaymentCap = cfg.perPaymentCap;
        card.dailyCap = cfg.dailyCap;
        card.dailyWindowStart = block.timestamp;
        card.totalBudget = cfg.totalBudget;
        card.approvalThreshold = cfg.approvalThreshold;
        card.expiry = cfg.expiry;
        card.gracePeriod = cfg.gracePeriod;
        card.feeBps = cfg.feeBps;
        card.enforceCircuitGate = cfg.enforceCircuitGate;
        card.sandboxEnabled = cfg.sandboxEnabled;
        card.status = CardStatus.Active;

        uint8 uniqueCount = 0;
        for (uint256 i = 0; i < allowlist.length; i++) {
            address m = allowlist[i];
            if (m == address(0)) revert InvalidConfig("ZERO_MERCHANT");
            if (!isAllowedMerchant[cardId][m]) {
                isAllowedMerchant[cardId][m] = true;
                uniqueCount++;
            }
        }
        card.allowlistCount = uniqueCount;

        emit CardCreated(
            cardId,
            cfg.owner,
            cfg.agentSigner,
            cfg.circuitContainer,
            cfg.processorAddress,
            cfg.circuitId,
            cfg.token
        );
    }

    function depositCollateral(uint256 cardId, uint256 amount) external nonReentrant {
        CardMandate storage card = _requireCard(cardId);
        if (card.status == CardStatus.Revoked) revert Refused(ERR_CARD_FROZEN);
        if (amount == 0) revert InvalidConfig("ZERO_AMOUNT");

        uint256 balBefore = IERC20(card.token).balanceOf(address(this));
        IERC20(card.token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(card.token).balanceOf(address(this)) - balBefore;
        if (received == 0) revert InvalidConfig("ZERO_RECEIVED");

        card.deposited += received;
        emit CollateralDeposited(cardId, msg.sender, received, card.deposited);
    }

    // --- Core Voucher Settlement & /try Sandbox ---

    function settleBatch(uint256 cardId, SpendingVoucher[] calldata vouchers) external nonReentrant {
        if (vouchers.length == 0) revert EmptyBatch();
        CardMandate storage card = _requireCard(cardId);

        if (!_isSettleAllowed(card)) revert Refused(ERR_CARD_FROZEN);
        if (block.timestamp > card.expiry) revert Refused(ERR_EXPIRED);
        if (_isCircuitKillTriggered(card, hex"00")) revert Refused(ERR_CARD_FROZEN);

        _resetDailyWindowIfElapsed(card);

        // Unique merchants in this batch (bounded by vouchers.length)
        address[] memory batchMerchants = new address[](vouchers.length);
        uint256[] memory batchDeltas = new uint256[](vouchers.length);
        uint256 uniqueMerchants = 0;

        uint256 totalBatchDelta = 0;

        for (uint256 i = 0; i < vouchers.length; i++) {
            SpendingVoucher calldata v = vouchers[i];
            if (v.cardId != cardId) revert InvalidConfig("CARD_ID_MISMATCH");

            (bool ok, string memory reason, uint256 delta, bytes32 intentHash, bool needsApproval) =
                _validateVoucherStep(card, cardId, v, totalBatchDelta);
            if (!ok) revert Refused(reason);

            // Commit merchant progression & approval burn before external token transfers
            MerchantState storage ms = merchantStates[cardId][v.merchant];
            ms.lastCumulativeAmount = v.cumulativeAmount;
            ms.lastNonce = v.nonce;

            if (needsApproval) {
                approvals[cardId][intentHash].used = true;
            }

            card.dailySpent += delta;
            totalBatchDelta += delta;

            // Aggregate per merchant so each merchant receives 1 net transfer
            bool found = false;
            for (uint256 j = 0; j < uniqueMerchants; j++) {
                if (batchMerchants[j] == v.merchant) {
                    batchDeltas[j] += delta;
                    found = true;
                    break;
                }
            }
            if (!found) {
                batchMerchants[uniqueMerchants] = v.merchant;
                batchDeltas[uniqueMerchants] = delta;
                uniqueMerchants++;
            }
        }

        uint256 totalNetPayout = 0;
        uint256 totalFee = 0;

        // Pre-compute fee accounting before external transfers
        uint256[] memory nets = new uint256[](uniqueMerchants);
        uint256[] memory fees = new uint256[](uniqueMerchants);
        for (uint256 j = 0; j < uniqueMerchants; j++) {
            uint256 gross = batchDeltas[j];
            uint256 fee = (gross * card.feeBps) / 10_000;
            uint256 net = gross - fee;
            nets[j] = net;
            fees[j] = fee;
            totalNetPayout += net;
            totalFee += fee;
        }

        card.totalSettled += totalNetPayout;
        card.totalProtocolFees += totalFee;

        // Execute 1 net transfer per merchant + 1 protocol fee transfer
        IERC20 token = IERC20(card.token);
        for (uint256 j = 0; j < uniqueMerchants; j++) {
            if (nets[j] > 0) {
                token.safeTransfer(batchMerchants[j], nets[j]);
            }
            emit MerchantPaid(cardId, batchMerchants[j], nets[j], fees[j]);
        }
        if (totalFee > 0) {
            token.safeTransfer(protocolTreasury, totalFee);
        }

        emit BatchSettled(cardId, vouchers.length, totalNetPayout, totalFee);
    }

    /// @notice Public /try sandbox executor: records deterministic refusals on-chain without reverting.
    function trySimulateAndRecord(uint256 cardId, SpendingVoucher calldata v)
        external
        nonReentrant
        returns (bool accepted, string memory reasonCode)
    {
        CardMandate storage card = _requireCard(cardId);
        if (!card.sandboxEnabled) revert NotSandboxCard();
        if (v.cardId != cardId) {
            emit PaymentRefused(cardId, v.merchant, 0, ERR_INVALID_SIGNATURE);
            return (false, ERR_INVALID_SIGNATURE);
        }

        if (card.status != CardStatus.Active || _isCircuitKillTriggered(card, hex"00")) {
            emit PaymentRefused(cardId, v.merchant, 0, ERR_CARD_FROZEN);
            return (false, ERR_CARD_FROZEN);
        }
        if (block.timestamp > card.expiry) {
            emit PaymentRefused(cardId, v.merchant, 0, ERR_EXPIRED);
            return (false, ERR_EXPIRED);
        }

        _resetDailyWindowIfElapsed(card);

        (bool ok, string memory reason, uint256 delta, bytes32 intentHash, bool needsApproval) =
            _validateVoucherStep(card, cardId, v, 0);

        if (!ok) {
            emit PaymentRefused(cardId, v.merchant, delta, reason);
            return (false, reason);
        }

        MerchantState storage ms = merchantStates[cardId][v.merchant];
        ms.lastCumulativeAmount = v.cumulativeAmount;
        ms.lastNonce = v.nonce;
        if (needsApproval) {
            approvals[cardId][intentHash].used = true;
        }
        card.dailySpent += delta;

        uint256 fee = (delta * card.feeBps) / 10_000;
        uint256 net = delta - fee;
        card.totalSettled += net;
        card.totalProtocolFees += fee;

        IERC20 token = IERC20(card.token);
        if (net > 0) token.safeTransfer(v.merchant, net);
        if (fee > 0) token.safeTransfer(protocolTreasury, fee);

        emit MerchantPaid(cardId, v.merchant, net, fee);
        return (true, "SETTLED");
    }

    // --- Guardian & Owner Policy Controls ---

    function approveIntent(uint256 cardId, bytes32 intentHash, uint64 expiresAt) external {
        CardMandate storage card = _requireCard(cardId);
        if (msg.sender != card.guardian) revert Unauthorized("GUARDIAN");
        if (card.status != CardStatus.Active) revert Refused(ERR_CARD_FROZEN);
        if (expiresAt <= block.timestamp) revert InvalidConfig("EXPIRY_IN_PAST");

        approvals[cardId][intentHash] = ApprovalRecord({approved: true, used: false, expiresAt: expiresAt});
        emit IntentApproved(cardId, intentHash, expiresAt);
    }

    function tightenRules(
        uint256 cardId,
        uint256 newPerPaymentCap,
        uint256 newDailyCap,
        uint256 newTotalBudget,
        uint256 newApprovalThreshold,
        uint64 newExpiry,
        address[] calldata removeMerchants
    ) external {
        CardMandate storage card = _requireCard(cardId);
        if (msg.sender != card.owner && msg.sender != card.guardian) revert Unauthorized("OWNER_OR_GUARDIAN");
        if (card.status == CardStatus.Revoked) revert Refused(ERR_CARD_FROZEN);

        if (
            newPerPaymentCap == 0 || newPerPaymentCap > card.perPaymentCap || newDailyCap > card.dailyCap
                || newTotalBudget > card.totalBudget || newApprovalThreshold > card.approvalThreshold
                || newExpiry > card.expiry
        ) {
            revert InvalidConfig("NOT_TIGHTER");
        }
        if (newPerPaymentCap > newDailyCap || newDailyCap > newTotalBudget) {
            revert InvalidConfig("INVALID_CAPS");
        }

        card.perPaymentCap = newPerPaymentCap;
        card.dailyCap = newDailyCap;
        card.totalBudget = newTotalBudget;
        card.approvalThreshold = newApprovalThreshold;
        card.expiry = newExpiry;

        for (uint256 i = 0; i < removeMerchants.length; i++) {
            address m = removeMerchants[i];
            if (isAllowedMerchant[cardId][m]) {
                isAllowedMerchant[cardId][m] = false;
                card.allowlistCount--;
            }
        }

        emit RulesTightened(cardId);
    }

    function loosenRules(
        uint256 cardId,
        uint256 newPerPaymentCap,
        uint256 newDailyCap,
        uint256 newTotalBudget,
        uint256 newApprovalThreshold,
        uint64 newExpiry,
        address[] calldata addMerchants
    ) external {
        CardMandate storage card = _requireCard(cardId);
        if (msg.sender != card.guardian) revert Unauthorized("GUARDIAN");
        if (card.status != CardStatus.Active) revert Refused(ERR_CARD_FROZEN);
        if (newTotalBudget > card.deposited) revert InvalidConfig("EXCEEDS_DEPOSITED");
        if (newPerPaymentCap == 0 || newPerPaymentCap > newDailyCap || newDailyCap > newTotalBudget) {
            revert InvalidConfig("INVALID_CAPS");
        }
        if (newExpiry <= block.timestamp) revert InvalidConfig("EXPIRY_IN_PAST");

        card.perPaymentCap = newPerPaymentCap;
        card.dailyCap = newDailyCap;
        card.totalBudget = newTotalBudget;
        card.approvalThreshold = newApprovalThreshold;
        card.expiry = newExpiry;

        for (uint256 i = 0; i < addMerchants.length; i++) {
            address m = addMerchants[i];
            if (m == address(0)) revert InvalidConfig("ZERO_MERCHANT");
            if (!isAllowedMerchant[cardId][m]) {
                if (card.allowlistCount >= MAX_ALLOWLIST) revert InvalidConfig("ALLOWLIST_FULL");
                isAllowedMerchant[cardId][m] = true;
                card.allowlistCount++;
            }
        }

        emit RulesLoosened(cardId);
    }

    function toggleFreeze(uint256 cardId, bool freeze) external {
        CardMandate storage card = _requireCard(cardId);
        if (card.status == CardStatus.Revoked) revert Refused(ERR_CARD_FROZEN);

        if (freeze) {
            if (msg.sender != card.owner && msg.sender != card.guardian) revert Unauthorized("OWNER_OR_GUARDIAN");
            card.status = CardStatus.Frozen;
            emit CardFreezeToggled(cardId, true, "MANUAL");
        } else {
            if (msg.sender != card.guardian) revert Unauthorized("GUARDIAN");
            card.status = CardStatus.Active;
            emit CardFreezeToggled(cardId, false, "MANUAL");
        }
    }

    /// @notice Steps the linked TapeOut NAND/LATCH circuit on-chain and freezes the card if output bit 0 is set.
    function syncCircuitLatch(uint256 cardId, bytes calldata circuitInput) external returns (bool triggeredFreeze) {
        CardMandate storage card = _requireCard(cardId);
        if (msg.sender != card.owner && msg.sender != card.guardian) revert Unauthorized("OWNER_OR_GUARDIAN");
        if (card.processorAddress == address(0)) revert InvalidConfig("NO_PROCESSOR");
        if (card.status == CardStatus.Revoked) revert Refused(ERR_CARD_FROZEN);

        (bytes memory newState, bytes memory outputs) =
            ITapeOutProcessor(card.processorAddress).step(card.circuitId, card.circuitState, circuitInput);
        card.circuitState = newState;

        triggeredFreeze = outputs.length > 0 && (uint8(outputs[0]) & 0x01) == 1;
        if (triggeredFreeze && card.status == CardStatus.Active) {
            card.status = CardStatus.Frozen;
            emit CardFreezeToggled(cardId, true, "TAPEOUT_LATCH");
        }

        emit CircuitLatchSynced(cardId, newState, outputs, triggeredFreeze);
    }

    function revokeCard(uint256 cardId) external {
        CardMandate storage card = _requireCard(cardId);
        if (msg.sender != card.owner && msg.sender != card.guardian) revert Unauthorized("OWNER_OR_GUARDIAN");
        if (card.status == CardStatus.Revoked) revert Refused(ERR_CARD_FROZEN);

        card.status = CardStatus.Revoked;
        card.revokeEffectiveAt = uint64(block.timestamp) + card.gracePeriod;
        emit CardRevoked(cardId, card.revokeEffectiveAt);
    }

    function withdrawRemaining(uint256 cardId) external nonReentrant {
        CardMandate storage card = _requireCard(cardId);
        if (msg.sender != card.owner) revert Unauthorized("OWNER");
        if (card.status != CardStatus.Revoked) revert NotRevoked();
        if (block.timestamp < card.revokeEffectiveAt) revert GracePeriodActive();

        uint256 used = card.totalSettled + card.totalProtocolFees + card.withdrawn;
        uint256 remaining = card.deposited > used ? card.deposited - used : 0;
        if (remaining == 0) revert InvalidConfig("NOTHING_TO_WITHDRAW");

        card.withdrawn += remaining;
        IERC20(card.token).safeTransfer(card.owner, remaining);
        emit CollateralWithdrawn(cardId, card.owner, remaining);
    }

    // --- Read-Only Views (For Merchant Status, MCP, & /verify) ---

    function computeIntentHash(
        uint256 cardId,
        address merchant,
        uint256 deltaAmount,
        uint256 nonce
    ) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), cardId, merchant, deltaAmount, nonce));
    }

    function hashVoucher(SpendingVoucher calldata v) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(VOUCHER_TYPEHASH, v.cardId, v.merchant, v.cumulativeAmount, v.nonce, v.validUntil))
        );
    }

    function getCard(uint256 cardId) external view returns (CardMandate memory) {
        return _requireCard(cardId);
    }

    function remainingTotalBudget(uint256 cardId) public view returns (uint256) {
        CardMandate storage card = _requireCard(cardId);
        uint256 spent = card.totalSettled + card.totalProtocolFees;
        uint256 budgetLeft = card.totalBudget > spent ? card.totalBudget - spent : 0;
        uint256 depositLeft = card.deposited > (spent + card.withdrawn) ? card.deposited - (spent + card.withdrawn) : 0;
        return budgetLeft < depositLeft ? budgetLeft : depositLeft;
    }

    function remainingDailyBudget(uint256 cardId) public view returns (uint256) {
        CardMandate storage card = _requireCard(cardId);
        uint256 effectiveDailySpent = block.timestamp >= card.dailyWindowStart + 1 days ? 0 : card.dailySpent;
        return card.dailyCap > effectiveDailySpent ? card.dailyCap - effectiveDailySpent : 0;
    }

    /// @notice Free read-only status check for HTTP 402 merchants ("Card Verified & Sufficient Limit").
    function viewCheckVoucher(uint256 cardId, SpendingVoucher calldata v)
        external
        view
        returns (bool ok, string memory reasonCode, uint256 delta)
    {
        CardMandate storage card = _cards[cardId];
        if (card.owner == address(0)) return (false, ERR_CARD_FROZEN, 0);
        if (v.cardId != cardId) return (false, ERR_INVALID_SIGNATURE, 0);
        if (!_isSettleAllowed(card) || _isCircuitKillTriggered(card, hex"00")) {
            return (false, ERR_CARD_FROZEN, 0);
        }
        if (block.timestamp > card.expiry) return (false, ERR_EXPIRED, 0);

        (ok, reasonCode, delta,,) = _validateVoucherStep(card, cardId, v, 0);
        if (ok) reasonCode = "VERIFIED";
    }

    // --- Internal Validation Helpers ---

    function _requireCard(uint256 cardId) internal view returns (CardMandate storage card) {
        card = _cards[cardId];
        if (card.owner == address(0)) revert CardNotFound();
    }

    function _isSettleAllowed(CardMandate storage card) internal view returns (bool) {
        if (card.status == CardStatus.Active) return true;
        if (card.status == CardStatus.Revoked && block.timestamp < card.revokeEffectiveAt) return true;
        return false;
    }

    function _isCircuitKillTriggered(CardMandate storage card, bytes memory inputs) internal view returns (bool) {
        if (!card.enforceCircuitGate || card.processorAddress == address(0)) return false;
        try ITapeOutProcessor(card.processorAddress).step(card.circuitId, card.circuitState, inputs) returns (
            bytes memory, bytes memory outputs
        ) {
            return outputs.length > 0 && (uint8(outputs[0]) & 0x01) == 1;
        } catch {
            // Fail-closed if circuit enforcement is turned on and circuit reverts
            return true;
        }
    }

    function _resetDailyWindowIfElapsed(CardMandate storage card) internal {
        if (block.timestamp >= card.dailyWindowStart + 1 days) {
            card.dailyWindowStart = block.timestamp;
            card.dailySpent = 0;
        }
    }

    function _validateVoucherStep(
        CardMandate storage card,
        uint256 cardId,
        SpendingVoucher calldata v,
        uint256 pendingBatchDelta
    )
        internal
        view
        returns (bool ok, string memory reason, uint256 delta, bytes32 intentHash, bool needsApproval)
    {
        if (block.timestamp > v.validUntil) {
            return (false, ERR_EXPIRED, 0, bytes32(0), false);
        }

        if (!isAllowedMerchant[cardId][v.merchant]) {
            return (false, ERR_RECIPIENT_NOT_ALLOWED, 0, bytes32(0), false);
        }

        MerchantState storage ms = merchantStates[cardId][v.merchant];
        if (v.nonce <= ms.lastNonce || v.cumulativeAmount <= ms.lastCumulativeAmount) {
            return (false, ERR_STALE_NONCE, 0, bytes32(0), false);
        }

        delta = v.cumulativeAmount - ms.lastCumulativeAmount;

        // Verify EIP-712 signature from card.agentSigner
        bytes32 digest = hashVoucher(v);
        address recovered = ECDSA.recover(digest, v.signature);
        if (recovered != card.agentSigner) {
            return (false, ERR_INVALID_SIGNATURE, delta, bytes32(0), false);
        }

        // Check caps overflow-safely: per-payment, rolling 24h daily, total budget, and deposited collateral
        uint256 effectiveDailySpent = block.timestamp >= card.dailyWindowStart + 1 days ? 0 : card.dailySpent;
        uint256 dailyRemaining = card.dailyCap > effectiveDailySpent ? card.dailyCap - effectiveDailySpent : 0;
        uint256 spentTotal = card.totalSettled + card.totalProtocolFees + pendingBatchDelta;
        uint256 budgetRemaining = card.totalBudget > spentTotal ? card.totalBudget - spentTotal : 0;
        uint256 availableDeposit =
            card.deposited > (spentTotal + card.withdrawn) ? card.deposited - (spentTotal + card.withdrawn) : 0;

        if (
            delta > card.perPaymentCap || delta > dailyRemaining || delta > budgetRemaining
                || delta > availableDeposit
        ) {
            return (false, ERR_LIMIT_EXCEEDED, delta, bytes32(0), false);
        }

        // Check guardian approval if delta exceeds approvalThreshold
        if (delta > card.approvalThreshold) {
            needsApproval = true;
            intentHash = computeIntentHash(cardId, v.merchant, delta, v.nonce);
            ApprovalRecord storage rec = approvals[cardId][intentHash];
            if (!rec.approved || rec.used || block.timestamp > rec.expiresAt) {
                return (false, ERR_NEEDS_GUARDIAN_APPROVAL, delta, intentHash, true);
            }
        }

        return (true, "", delta, intentHash, needsApproval);
    }
}
