// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IOpenFourPresetValidator} from "../interfaces/IOpenFourPresetValidator.sol";
import {OpenFourTypes} from "../libraries/OpenFourTypes.sol";

/// @title PrivateFairPresetValidator
/// @notice Create-time checks for the Private Fair Minute preset. Pins the Semaphore contract and the eligibility group,
///         so a creator can't point the trade module at a verifier that accepts anything, or at a group they admin and
///         fill with their own members, and switch off the per-person cap. The pinned group's admin (the platform that
///         verifies people) is trusted to admit one person per member.
contract PrivateFairPresetValidator is IOpenFourPresetValidator {
    uint256 private constant TOKEN_UNIT = 1e18;
    uint16 private constant MAX_SELL_PENALTY_BPS = 5_000;
    uint64 private constant MAX_PRIVATE_WINDOW = 1 days;
    /// @dev A missed soft cap opens refunds only at the deadline, so the sale can't be stretched to lock buyers in.
    uint256 private constant MAX_SALE_DURATION = 30 days;

    struct Bounds {
        uint256 expectedPresetId;
        address requiredQuoteAsset;
        address requiredSemaphore;
        uint256 requiredGroupId;
        uint256 minSaleAmount;
        uint256 maxSaleAmount;
        uint256 maxRaiseAmount;
    }

    /// @dev Mirrors PrivateFairCurveModule.CurveParams.
    struct CurveParams {
        uint256 fixedPrice;
        uint16 sellPenaltyBps;
        bool enableSell;
        uint256 minPurchase;
        uint256 maxPurchase;
    }

    /// @dev Mirrors PrivateFairTradeModule.TradeConfig.
    struct TradeConfig {
        address semaphore;
        uint256 groupId;
        uint64 privateWindow;
        uint256 perPersonCap;
        uint256 maxBuyAmount;
        uint256 maxSellAmount;
    }

    /// @dev Mirrors PrivateFairMigrateModule.MigrateInputParams.
    struct MigrateInputParams {
        uint256 softCap;
        uint256 duration;
        uint256 tokenLiquidityAmount;
        uint256 maxQuoteToUse;
    }

    Bounds public bounds;

    constructor(Bounds memory bounds_) {
        require(bounds_.requiredSemaphore != address(0), "PFValidator: semaphore required");
        require(bounds_.maxSaleAmount == 0 || bounds_.maxSaleAmount >= bounds_.minSaleAmount, "PFValidator: bad sale bounds");
        bounds = bounds_;
    }

    function validate(uint256 presetId, OpenFourTypes.TokenInitParams calldata params) external view override {
        Bounds memory b = bounds;
        if (b.expectedPresetId != 0) require(presetId == b.expectedPresetId, "PFValidator: wrong preset");

        require(bytes(params.name).length > 0 && bytes(params.symbol).length > 0, "PFValidator: empty name");
        require(params.maxSupply > 0 && params.saleAmount > 0, "PFValidator: zero supply");
        require(params.saleAmount <= params.maxSupply, "PFValidator: sale exceeds supply");
        require(params.quoteAsset != address(0), "PFValidator: zero quoteAsset");
        if (b.requiredQuoteAsset != address(0)) require(params.quoteAsset == b.requiredQuoteAsset, "PFValidator: bad quoteAsset");
        if (b.minSaleAmount > 0) require(params.saleAmount >= b.minSaleAmount, "PFValidator: sale below min");
        if (b.maxSaleAmount > 0) require(params.saleAmount <= b.maxSaleAmount, "PFValidator: sale above max");
        if (b.maxRaiseAmount > 0) require(params.raiseAmount <= b.maxRaiseAmount, "PFValidator: raise above max");

        CurveParams memory curve = abi.decode(params.curveParams, (CurveParams));
        require(curve.fixedPrice > 0, "PFValidator: zero fixedPrice");
        require(curve.sellPenaltyBps <= MAX_SELL_PENALTY_BPS, "PFValidator: penalty too high");
        require(curve.minPurchase > 0 && curve.maxPurchase >= curve.minPurchase, "PFValidator: bad purchase range");
        require(curve.maxPurchase <= params.saleAmount, "PFValidator: maxPurchase too large");
        require(params.raiseAmount == Math.mulDiv(params.saleAmount, curve.fixedPrice, TOKEN_UNIT), "PFValidator: raiseAmount mismatch");

        TradeConfig memory trade = abi.decode(params.tradeParams, (TradeConfig));
        require(trade.semaphore == b.requiredSemaphore, "PFValidator: wrong semaphore");
        require(trade.groupId == b.requiredGroupId, "PFValidator: wrong group");
        require(trade.privateWindow > 0 && trade.privateWindow <= MAX_PRIVATE_WINDOW, "PFValidator: bad window");
        require(trade.perPersonCap >= curve.minPurchase && trade.perPersonCap <= params.saleAmount, "PFValidator: bad person cap");
        require(trade.maxBuyAmount >= curve.minPurchase && trade.maxBuyAmount <= curve.maxPurchase, "PFValidator: bad maxBuy");

        MigrateInputParams memory migrate = abi.decode(params.migrateParams, (MigrateInputParams));
        require(migrate.softCap > 0 && migrate.softCap <= params.raiseAmount, "PFValidator: bad soft cap");
        require(migrate.duration > trade.privateWindow, "PFValidator: duration within window");
        require(migrate.duration <= MAX_SALE_DURATION, "PFValidator: sale too long");
        require(migrate.tokenLiquidityAmount <= params.maxSupply - params.saleAmount, "PFValidator: liquidity too large");

        require(params.tokenParams.length == 0 && params.vaultParams.length == 0, "PFValidator: unexpected params");
        require(params.customDataParams.length == 0, "PFValidator: customDataParams not empty");
    }
}
