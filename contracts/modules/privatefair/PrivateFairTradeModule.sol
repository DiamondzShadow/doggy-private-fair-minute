// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IOpenFourTradeModule} from "../../interfaces/IOpenFourTradeModule.sol";
import {IOpenFourModuleSchema} from "../../interfaces/IOpenFourModuleSchema.sol";
import {IOpenFourToken} from "../../interfaces/IOpenFourToken.sol";
import {OpenFourTypes, ParamDescriptor, ModuleEncodeSchema} from "../../libraries/OpenFourTypes.sol";
import {ISemaphore} from "@semaphore-protocol/contracts/interfaces/ISemaphore.sol";

/// @dev Read interface of `PrivateFairCustomDataModule`.
interface IPrivateFairData {
    function spentBy(uint256 nullifier) external view returns (uint256);
}

/// @title PrivateFairTradeModule
/// @notice The Doggy Diamondz "fair first minute", private and per person. During the private window every buy carries
///         a Semaphore v4 proof that the buyer belongs to the launch's eligible group, bound to this token (scope) and to
///         the buying address (message). The proof's nullifier is the same for one person across all their wallets, so
///         the per-person cap holds even when someone splits their buys over fresh wallets, and no wallet is ever linked
///         to the person's identity. After the window anyone can buy, up to the per-trade cap.
/// @dev View-only, as OpenFour requires. Spending per nullifier is written by `PrivateFairCustomDataModule.afterHook`,
///      which Core calls in the same transaction only after this evaluation allowed the trade.
contract PrivateFairTradeModule is Initializable, IOpenFourTradeModule, IOpenFourModuleSchema {
    error PFProofRequired(address trader);
    error PFProofWrongScope(uint256 scope, uint256 expected);
    error PFProofWrongBuyer(uint256 message, uint256 expected);
    error PFProofInvalid();
    error PFPersonCapReached(uint256 nullifier, uint256 spent, uint256 cap);
    error PFMissingCustomData(address token);

    uint16 private constant MAX_BPS = 10_000;
    /// @dev abi.encode(ISemaphore.SemaphoreProof): 5 words + uint256[8].
    uint256 public constant PROOF_BYTES = 13 * 32;

    /// @param semaphore Semaphore v4 contract holding the eligible group.
    /// @param groupId Group whose members may buy in the private window.
    /// @param privateWindow Seconds after creation during which buys need a proof (Doggy Diamondz Launch: 60).
    /// @param perPersonCap Most tokens one person (one nullifier) may buy during the private window.
    /// @param maxBuyAmount Most tokens per single buy, in and after the window.
    /// @param maxSellAmount Most tokens per single sell. Zero means unlimited.
    struct TradeConfig {
        address semaphore;
        uint256 groupId;
        uint64 privateWindow;
        uint256 perPersonCap;
        uint256 maxBuyAmount;
        uint256 maxSellAmount;
    }

    address public boundToken;
    address public fourCore;
    uint256 public windowEnd;
    TradeConfig public config;
    bytes private _initParams;
    string private _moduleVersion;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function init(address token, address fourCore_, bytes calldata rawParams, string calldata moduleVersion_)
        external
        override
        initializer
    {
        require(token != address(0) && fourCore_ != address(0), "PFTrade: zero address");
        TradeConfig memory c = abi.decode(rawParams, (TradeConfig));
        require(c.semaphore != address(0), "PFTrade: zero semaphore");
        require(c.privateWindow > 0, "PFTrade: zero window");
        require(c.perPersonCap > 0 && c.maxBuyAmount > 0, "PFTrade: zero cap");
        boundToken = token;
        fourCore = fourCore_;
        config = c;
        windowEnd = block.timestamp + c.privateWindow;
        _initParams = rawParams;
        _moduleVersion = moduleVersion_;
    }

    function descriptor() external view override returns (bytes8 tagId, string memory tag, string memory version) {
        tag = "module.trade.private_fair";
        return (bytes8(keccak256(bytes(tag))), tag, _moduleVersion);
    }

    /// @notice True while buys need a membership proof.
    function inPrivateWindow(uint256 timestamp) public view returns (bool) {
        return timestamp < windowEnd;
    }

    function evaluate(OpenFourTypes.TradeContext calldata ctx)
        external
        view
        override
        returns (OpenFourTypes.TradeResult memory)
    {
        require(fourCore != address(0), "PFTrade: not initialized");
        require(ctx.token == boundToken, "PFTrade: wrong token");
        if (!ctx.isBuy) {
            return _allowed(config.maxSellAmount == 0 ? type(uint256).max : config.maxSellAmount);
        }
        if (!inPrivateWindow(ctx.timestamp)) {
            return _allowed(config.maxBuyAmount);
        }
        return _evaluatePrivateBuy(ctx);
    }

    function _evaluatePrivateBuy(OpenFourTypes.TradeContext calldata ctx) internal view returns (OpenFourTypes.TradeResult memory) {
        if (ctx.proof.length != PROOF_BYTES) {
            return _blocked(abi.encodeWithSelector(PFProofRequired.selector, ctx.trader));
        }
        ISemaphore.SemaphoreProof memory p = abi.decode(ctx.proof, (ISemaphore.SemaphoreProof));
        uint256 scope = uint256(uint160(ctx.token));
        if (p.scope != scope) return _blocked(abi.encodeWithSelector(PFProofWrongScope.selector, p.scope, scope));
        // Bound to the buying address, so a proof seen in the mempool can't be replayed from another wallet.
        uint256 buyer = uint256(uint160(ctx.trader));
        if (p.message != buyer) return _blocked(abi.encodeWithSelector(PFProofWrongBuyer.selector, p.message, buyer));
        // Semaphore reverts (rather than returning false) for a root that isn't the group's, or an expired one: both
        // are just an invalid proof here.
        try ISemaphore(config.semaphore).verifyProof(config.groupId, p) returns (bool ok) {
            if (!ok) return _blocked(abi.encodeWithSelector(PFProofInvalid.selector));
        } catch {
            return _blocked(abi.encodeWithSelector(PFProofInvalid.selector));
        }

        address data = IOpenFourToken(ctx.token).customData();
        if (data == address(0)) return _blocked(abi.encodeWithSelector(PFMissingCustomData.selector, ctx.token));
        uint256 spent = IPrivateFairData(data).spentBy(p.nullifier);
        if (spent >= config.perPersonCap) {
            return _blocked(abi.encodeWithSelector(PFPersonCapReached.selector, p.nullifier, spent, config.perPersonCap));
        }
        uint256 maxAmount = config.perPersonCap - spent;
        if (config.maxBuyAmount < maxAmount) maxAmount = config.maxBuyAmount;
        return _allowed(maxAmount);
    }

    function moduleEncodeSchema() external pure override returns (ModuleEncodeSchema memory) {
        ParamDescriptor[] memory p = new ParamDescriptor[](6);
        p[0] = ParamDescriptor("semaphore", "address", 0, false, "Semaphore v4 contract", "", "Holds the eligible group.", "", "");
        p[1] = ParamDescriptor("groupId", "uint256", 0, false, "Eligible group id", "0", "Members may buy in the private window.", "0", "");
        p[2] = ParamDescriptor("privateWindow", "uint64", 0, false, "Private window (seconds)", "60", "Buys need a membership proof for this long after creation.", "1", "");
        p[3] = ParamDescriptor("perPersonCap", "uint256", 0, false, "Cap per person in the window (token units)", "", "One nullifier per person, across all their wallets.", "1", "");
        p[4] = ParamDescriptor("maxBuyAmount", "uint256", 0, false, "Max buy per trade (token units)", "", "", "1", "");
        p[5] = ParamDescriptor("maxSellAmount", "uint256", 0, true, "Max sell per trade (token units)", "0", "0 means unlimited.", "0", "");
        return ModuleEncodeSchema("trade", 1, p);
    }

    function getInitParams() external view returns (bytes memory) {
        return _initParams;
    }

    function _allowed(uint256 maxAmount) internal pure returns (OpenFourTypes.TradeResult memory) {
        return OpenFourTypes.TradeResult({allowed: true, minAmount: 0, maxAmount: maxAmount, fees: new OpenFourTypes.FeeTier[](0), revertData: ""});
    }

    function _blocked(bytes memory revertData) internal pure returns (OpenFourTypes.TradeResult memory) {
        return OpenFourTypes.TradeResult({allowed: false, minAmount: 0, maxAmount: 0, fees: new OpenFourTypes.FeeTier[](0), revertData: revertData});
    }
}
