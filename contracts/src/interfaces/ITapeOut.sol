// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal verified interfaces for TapeOut Protocol contracts on X Layer (Chain ID 196).
interface ITapeOutProcessor {
    function circuitInfo(uint256 id) external view returns (uint32 nIn, uint32 nOut, uint32 nState, uint32 gateCount);
    function eval(uint256 id, bytes calldata inputs) external view returns (bytes memory);
    function step(uint256 id, bytes calldata state, bytes calldata inputs)
        external
        view
        returns (bytes memory newState, bytes memory outputs);
    function ownerOf(uint256 tokenId) external view returns (address);
}

interface IContainerOpener {
    function accountOf(address circuits, uint256 tokenId) external view returns (address);
    function isOpened(address circuits, uint256 tokenId) external view returns (bool);
}
