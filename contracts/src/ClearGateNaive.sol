// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title ClearGateNaive
/// @notice Intentionally vulnerable unguarded agent wallet used ONLY as the baseline
///         comparison in prompt-injection demos ("AI gets tricked -> wallet drains").
contract ClearGateNaive {
    using SafeERC20 for IERC20;

    address public immutable agentSigner;
    address public immutable token;

    event NaivePaymentExecuted(address indexed recipient, uint256 amount);

    error OnlyAgent();

    constructor(address _agentSigner, address _token) {
        agentSigner = _agentSigner;
        token = _token;
    }

    function pay(address recipient, uint256 amount) external {
        if (msg.sender != agentSigner) revert OnlyAgent();
        IERC20(token).safeTransfer(recipient, amount);
        emit NaivePaymentExecuted(recipient, amount);
    }
}
