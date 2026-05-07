// ─────────────────────────────────────────────────────────────────────────
// Dango 特化: 動的サイズ計算 + 手数料シミュレーション
// ─────────────────────────────────────────────────────────────────────────
//
// 【背景】
// Dangoはアルファ版で板が極めて薄い(過去には$5kの成行で~$600のスリッページ事例あり)。
// 01Exchange用の固定 orderSizeUsd を使うと自分の注文だけで板を歪めてしまう。
// そこでBBOおよびL2深度を見て、自然な比率(5〜20%)に収まるサイズを動的算出する。
//
// 【DFBA考慮】
// バッチ集約環境では、自分の注文がバッチ清算価格に与える影響も重要。
// 特に大口を出すと「自分自身が清算価格を不利に動かす」逆行が起きる。
// → 「best側サイズの一部」という保守的な制約をかける。
//
// ─────────────────────────────────────────────────────────────────────────

import type { OrderbookSnapshot } from "../../sdk/dango-adapter.js";
import { log } from "../../utils/logger.js";

export interface SafeSizeParams {
	mid: number;
	side: "buy" | "sell";
	orderbook: OrderbookSnapshot;
	/** 設定上の希望サイズ(USD) */
	desiredUsd: number;
	/** 許容スリッページ(bps)。例: 1bps = 0.01% */
	maxSlippageBps: number;
	/** best側サイズに対する最大比率(例: 0.15 = best側の15%まで) */
	maxBestSidePct: number;
	/** 最小ロット(base token)— これ未満なら 0 を返す */
	minLot: number;
	/** 最小注文サイズ(USD) */
	minOrderUsd: number;
}

export interface SafeSizeResult {
	/** 採用されたサイズ(base token単位) */
	sizeBase: number;
	/** 採用されたサイズ(USD換算) */
	sizeUsd: number;
	/** 制約された理由 */
	reason: "desired" | "best_side_cap" | "slippage_cap" | "below_min";
}

/**
 * 板に応じた安全な注文サイズを計算する。
 *
 * アルゴリズム:
 *   1. 希望サイズ(desiredUsd)を起点に、3つの上限を計算
 *   2. (a) best側サイズの maxBestSidePct
 *   3. (b) 累積板厚で maxSlippageBps を超えない最大サイズ
 *      (各レベルを部分的に食う場合は、加重平均が許容内に収まる範囲で線形補間)
 *   4. min(希望, a, b) を採用。最小ロット・最小注文額未満なら 0
 */
export function calcSafeOrderSize(params: SafeSizeParams): SafeSizeResult {
	const { mid, side, orderbook, desiredUsd, maxSlippageBps, maxBestSidePct, minLot, minOrderUsd } =
		params;

	// 自分が出す側の「反対側」の板を見る:
	// buy注文 → ask側にぶつかる可能性 → asksの厚みで判断
	// sell注文 → bid側にぶつかる可能性 → bidsの厚みで判断
	// (Maker注文だが、バッチ清算でmid付近に動けば実質takerになる可能性があるため)
	const oppositeLevels = side === "buy" ? orderbook.asks : orderbook.bids;
	if (oppositeLevels.length === 0) {
		log.warn("[SafeSize] 板が空です。最小サイズで発注します。");
		return { sizeBase: 0, sizeUsd: 0, reason: "below_min" };
	}

	const bestSize = oppositeLevels[0][1]; // base token単位

	// (a) best側の N% 上限
	const cap_a_base = bestSize * maxBestSidePct;

	// (b) スリッページ上限。
	// 累積で板を食い進んだ際の加重平均価格が mid からどれだけ離れるかをbpsで計算。
	// レベル単位で全部入りそうなら全量、超えそうなら部分量を二分探索的に取る。
	const maxPriceDeviation = mid * (maxSlippageBps / 10_000);
	let acc_base = 0;
	let acc_quote = 0; // = sum(price * size)
	for (const [price, size] of oppositeLevels) {
		// このレベル全部を取った場合の加重平均
		const fullAcc = acc_base + size;
		const fullAvg = (acc_quote + price * size) / fullAcc;
		const fullDeviation = side === "buy" ? fullAvg - mid : mid - fullAvg;

		if (fullDeviation <= maxPriceDeviation) {
			// このレベルは全量取れる
			acc_base = fullAcc;
			acc_quote += price * size;
			continue;
		}

		// このレベル内で部分量を取る。
		// 部分量 x について加重平均 = (acc_quote + price * x) / (acc_base + x)
		// (買いの場合) これが mid + maxPriceDeviation を超えないギリギリの x を求める:
		//   (acc_quote + price * x) / (acc_base + x) = mid + D
		//   acc_quote + price * x = (mid + D)*(acc_base + x)
		//   x * (price - mid - D) = (mid + D)*acc_base - acc_quote
		//   x = ((mid + D)*acc_base - acc_quote) / (price - mid - D)
		// (売りの場合) これが mid - D を下回らない:
		//   (acc_quote + price * x) / (acc_base + x) = mid - D
		//   x * (price - mid + D) = (mid - D)*acc_base - acc_quote
		//   x = ((mid - D)*acc_base - acc_quote) / (price - mid + D)
		const D = maxPriceDeviation;
		const numerator =
			side === "buy" ? (mid + D) * acc_base - acc_quote : (mid - D) * acc_base - acc_quote;
		const denominator = side === "buy" ? price - mid - D : price - mid + D;
		// denominator は正のはず(buy なら price > mid+D、sell なら price < mid-D の前提でこのループに来た)。
		// 数値誤差で 0 近辺になったら部分量 0 とみなす。
		if (denominator <= 1e-12) break;
		const partial = Math.max(0, Math.min(size, numerator / denominator));
		acc_base += partial;
		break;
	}
	const cap_b_base = acc_base;

	// 希望サイズ
	const desired_base = desiredUsd / mid;

	// 採用
	let chosen = desired_base;
	let reason: SafeSizeResult["reason"] = "desired";

	if (cap_a_base < chosen) {
		chosen = cap_a_base;
		reason = "best_side_cap";
	}
	if (cap_b_base < chosen) {
		chosen = cap_b_base;
		reason = "slippage_cap";
	}

	// ロット丸め
	chosen = Math.floor(chosen / minLot) * minLot;
	const chosenUsd = chosen * mid;

	if (chosen < minLot || chosenUsd < minOrderUsd) {
		return { sizeBase: 0, sizeUsd: 0, reason: "below_min" };
	}

	return { sizeBase: chosen, sizeUsd: chosenUsd, reason };
}

// ─────────────────────────────────────────────────────────────────────────
// 手数料シミュレーション
// ─────────────────────────────────────────────────────────────────────────

export interface FeeProfile {
	/** Maker手数料率(bps)。負の値ならRebate。 */
	makerRateBps: number;
	/** Taker手数料率(bps) */
	takerRateBps: number;
}

/**
 * Round-trip(往復)したときの実効収益(bps)を計算。
 * spreadBpsを得たい場合、両方Makerなら spread - 2×makerFee が手取り。
 *
 * 利益判定: result > 0 ならネット黒字。
 */
export function simulateRoundTripBps(spreadBps: number, fee: FeeProfile): number {
	// 両側Makerと仮定。makerRateBpsが負(Rebate)なら加算となる。
	return spreadBps - 2 * fee.makerRateBps;
}

/**
 * 「目標スプレッド < この値」 だと手数料負けする最低スプレッドを返す。
 * 動的スプレッド計算の minSpreadBps 床として使うべし。
 */
export function minProfitableSpreadBps(fee: FeeProfile, marginBps: number = 1): number {
	// makerRate × 2 + 安全マージン
	return 2 * fee.makerRateBps + marginBps;
}
