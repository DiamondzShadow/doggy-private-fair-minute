// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

// Compiles Semaphore v4 (MIT, PSE) from the npm package so tests and deploy scripts can deploy the real verifier and
// group manager. The PoseidonT3 library is linked into Semaphore at deploy time.
import {Semaphore} from "@semaphore-protocol/contracts/Semaphore.sol";
import {SemaphoreVerifier} from "@semaphore-protocol/contracts/base/SemaphoreVerifier.sol";
import {PoseidonT3} from "poseidon-solidity/PoseidonT3.sol";
