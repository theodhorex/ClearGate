// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {ClearGateVault} from "../src/ClearGateVault.sol";
import {ClearGateNaive} from "../src/ClearGateNaive.sol";

/// @notice Deploys ClearGateVault (linked to TapeOut ContainerOpener on X Layer 196) and ClearGateNaive.
contract DeployClearGate is Script {
    address internal constant XLAYER_CONTAINER_OPENER = 0x536adD8F30f03b69f6fbF29d425A816A0dC50106;

    function run() external returns (ClearGateVault vault, ClearGateNaive naive) {
        address treasury = vm.envOr("CLEARGATE_TREASURY", msg.sender);
        address demoAgent = vm.envOr("CLEARGATE_DEMO_AGENT", msg.sender);
        address token = vm.envOr("CLEARGATE_TOKEN", address(0x779Ded0c9e1022225f8E0630b35a9b54bE713736));
        address opener = block.chainid == 196 ? XLAYER_CONTAINER_OPENER : vm.envOr("CONTAINER_OPENER", address(0));

        vm.startBroadcast();
        vault = new ClearGateVault(opener, treasury);
        naive = new ClearGateNaive(demoAgent, token);
        vm.stopBroadcast();

        console2.log("ChainId:", block.chainid);
        console2.log("ClearGateVault:", address(vault));
        console2.log("ClearGateNaive:", address(naive));
    }
}
