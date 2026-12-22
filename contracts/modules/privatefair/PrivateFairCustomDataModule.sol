// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IOpenFourCustomDataModule} from "../../interfaces/IOpenFourCustomDataModule.sol";
import {IOpenFourModuleSchema} from "../../interfaces/IOpenFourModuleSchema.sol";
import {IOpenFourToken} from "../../interfaces/IOpenFourToken.sol";
import {OpenFourTypes, ParamDescriptor, ModuleEncodeSchema} from "../../libraries/OpenFourTypes.sol";
import {ISemaphore} from "@semaphore-protocol/contracts/interfaces/ISemaphore.sol";

interface IPrivateFairWindow {
    function windowEnd() external view returns (uint256);
}

/// @title PrivateFairCustomDataModule
/// @notice Records what each person (Semaphore nullifier) bought during the private window, so the trade module can
///         enforce the per-person cap. It stores nullifiers and amounts only, never an identity. A nullifier is public
///         and the same on every wallet one person buys with, so those wallets are linked to each other on chain;
///         which person they belong to is not.
/// @dev Core calls `afterHook` only after `PrivateFairTradeModule.evaluate` allowed the same trade with the same proof,
///      and that evaluation verifies every proof sent during the window.
contract PrivateFairCustomDataModule is Initializable, IOpenFourCustomDataModule, IOpenFourModuleSchema {
    event PrivateBuy(uint256 indexed nullifier, uint256 amount, uint256 spentInWindow);

    uint256 private constant PROOF_BYTES = 13 * 32;

    address public token;
    address public fourCore;
    bool public migrated;
    uint256 public migratedAt;
    /// @notice Tokens bought in the private window per nullifier (one per person and launch).
    mapping(uint256 => uint256) public spentBy;
    /// @notice How many different people bought in the private window, and how much in total.
    uint256 public privateBuyers;
    uint256 public privateVolume;
    bytes private _initParams;
    string private _moduleVersion;

    modifier onlyFourCore() {
        require(msg.sender == fourCore, "PFData: only fourCore");
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function init(address token_, address fourCore_, bytes calldata rawParams, string calldata moduleVersion_)
        external
        override
        initializer
    {
        require(token_ != address(0) && fourCore_ != address(0), "PFData: zero address");
        require(rawParams.length == 0, "PFData: params not empty");
        token = token_;
        fourCore = fourCore_;
        _initParams = rawParams;
        _moduleVersion = moduleVersion_;
    }

    function descriptor() external view override returns (bytes8 tagId, string memory tag, string memory version) {
        tag = "module.data.private_fair";
        return (bytes8(keccak256(bytes(tag))), tag, _moduleVersion);
    }

    function afterHook(OpenFourTypes.TradeHookContext calldata ctx) external override onlyFourCore {
        require(ctx.token == token, "PFData: wrong token");
        if (!ctx.isBuy || ctx.executedAmount == 0 || ctx.proof.length != PROOF_BYTES) return;
        // Outside the window a proof is neither required nor checked, so it can't count towards anyone's cap.
        if (ctx.timestamp >= IPrivateFairWindow(IOpenFourToken(token).tradeModule()).windowEnd()) return;
        ISemaphore.SemaphoreProof memory p = abi.decode(ctx.proof, (ISemaphore.SemaphoreProof));
        uint256 before = spentBy[p.nullifier];
        if (before == 0) ++privateBuyers;
        spentBy[p.nullifier] = before + ctx.executedAmount;
        privateVolume += ctx.executedAmount;
        emit PrivateBuy(p.nullifier, ctx.executedAmount, before + ctx.executedAmount);
    }

    function onMigrate(OpenFourTypes.MigrateHookContext calldata ctx) external override onlyFourCore {
        require(ctx.token == token, "PFData: wrong token");
        migrated = true;
        migratedAt = ctx.timestamp;
    }

    function moduleEncodeSchema() external pure override returns (ModuleEncodeSchema memory) {
        return ModuleEncodeSchema("customData", 1, new ParamDescriptor[](0));
    }

    function getInitParams() external view returns (bytes memory) {
        return _initParams;
    }
}
