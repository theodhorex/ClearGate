// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ITapeOutProcessor, IContainerOpener} from "../../src/interfaces/ITapeOut.sol";

/// @notice Deterministic TapeOut LATCH processor & ERC-6551 opener mocks matching TAP-02 and TapeKit ABI.
contract MockTapeOutProcessor is ITapeOutProcessor {
    mapping(uint256 => address) public owners;
    mapping(uint256 => bool) public latchLocked;
    mapping(uint256 => bool) public shouldRevert;

    function setCircuit(uint256 id, address owner_, bool locked_) external {
        owners[id] = owner_;
        latchLocked[id] = locked_;
    }

    function setShouldRevert(uint256 id, bool flag) external {
        shouldRevert[id] = flag;
    }

    function circuitInfo(uint256) external pure returns (uint32, uint32, uint32, uint32) {
        return (1, 1, 1, 4);
    }

    function eval(uint256 id, bytes calldata) external view returns (bytes memory) {
        if (shouldRevert[id]) revert("CIRCUIT_REVERT");
        return latchLocked[id] ? bytes(hex"01") : bytes(hex"00");
    }

    function step(uint256 id, bytes calldata state, bytes calldata inputs)
        external
        view
        returns (bytes memory newState, bytes memory outputs)
    {
        if (shouldRevert[id]) revert("CIRCUIT_REVERT");
        bool prevLock = state.length > 0 && (uint8(state[0]) & 0x01) == 1;
        bool nextLock = latchLocked[id] || prevLock || (inputs.length > 0 && (uint8(inputs[0]) & 0x01) == 1);
        newState = nextLock ? bytes(hex"01") : bytes(hex"00");
        outputs = newState;
    }

    function ownerOf(uint256 tokenId) external view returns (address) {
        return owners[tokenId];
    }
}

contract MockContainerOpener is IContainerOpener {
    mapping(bytes32 => address) public containers;
    mapping(bytes32 => bool) public opened;

    function setContainer(address processor, uint256 id, address container, bool isOpened_) external {
        bytes32 k = keccak256(abi.encode(processor, id));
        containers[k] = container;
        opened[k] = isOpened_;
    }

    function accountOf(address circuits, uint256 tokenId) external view returns (address) {
        address c = containers[keccak256(abi.encode(circuits, tokenId))];
        if (c != address(0)) return c;
        return address(uint160(uint256(keccak256(abi.encode(circuits, tokenId)))));
    }

    function isOpened(address circuits, uint256 tokenId) external view returns (bool) {
        return opened[keccak256(abi.encode(circuits, tokenId))];
    }
}
