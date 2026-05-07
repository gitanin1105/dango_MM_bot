// ─────────────────────────────────────────────────────────────────────────
// dynamic-sizing.ts の単体テスト
// Node 標準の node:test を使用(追加依存なし)
//
// 実行: node --experimental-strip-types --test tests/dynamic-sizing.test.ts
// ─────────────────────────────────────────────────────────────────────────

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	calcSafeOrderSize,
	simulateRoundTripBps,
	minProfitableSpreadBps,
} from "../src/bots/mm/dynamic-sizing.ts";
import type { OrderbookSnapshot } from "../src/sdk/dango-adapter.ts";

const TS = 0;

function ob(opts: {
	bids?: [number, number][];
	asks?: [number, number][];
}): OrderbookSnapshot {
	return {
		bids: opts.bids ?? [],
		asks: opts.asks ?? [],
		timestamp: TS,
	};
}

describe("calcSafeOrderSize", () => {
	it("板が空のとき below_min を返す", () => {
		const r = calcSafeOrderSize({
			mid: 100,
			side: "buy",
			orderbook: ob({}),
			desiredUsd: 50,
			maxSlippageBps: 10,
			maxBestSidePct: 1.0,
			minLot: 0.001,
			minOrderUsd: 1,
		});
		assert.equal(r.reason, "below_min");
		assert.equal(r.sizeBase, 0);
	});

	it("希望サイズが全制約を下回る場合 'desired' で採用される", () => {
		// best ask = 100, size = 1.0 BTC → maxBestSide=15% → 0.15 BTC = $15
		// 希望: 5 USD = 0.05 BTC < 0.15 BTC なので desired 採用
		const r = calcSafeOrderSize({
			mid: 100,
			side: "buy",
			orderbook: ob({ asks: [[100, 1.0]] }),
			desiredUsd: 5,
			maxSlippageBps: 1000, // 緩い
			maxBestSidePct: 0.15,
			minLot: 0.001,
			minOrderUsd: 1,
		});
		assert.equal(r.reason, "desired");
		// 0.05 BTC を minLot=0.001 でフロアして 0.05 のはず
		assert.equal(r.sizeBase, 0.05);
	});

	it("best側上限が効くケース", () => {
		// best ask size = 0.1, maxBestSidePct=0.15 → 0.015 BTC が上限
		// 希望: 100 USD = 1 BTC → best側で頭打ち
		const r = calcSafeOrderSize({
			mid: 100,
			side: "buy",
			orderbook: ob({ asks: [[100, 0.1], [101, 100]] }), // 2レベル目は超厚い
			desiredUsd: 100,
			maxSlippageBps: 10000, // 緩い
			maxBestSidePct: 0.15,
			minLot: 0.001,
			minOrderUsd: 1,
		});
		assert.equal(r.reason, "best_side_cap");
		assert.equal(r.sizeBase, 0.015);
	});

	it("スリッページ上限が効くケース(全レベル取って許容内)", () => {
		// mid=100, slippage=10bps → 許容上限 = 100 + 0.1 = 100.1
		// asks: [100, 1.0]  -> 加重平均 100, deviation 0bps → 全量取れる
		// asks: [100.05, 1.0] -> 累積=2.0, 加重平均=100.025, deviation 2.5bps → 全量取れる
		// asks: [100.2, 100] -> 全部取ったら加重平均が許容超 → 部分のみ
		const r = calcSafeOrderSize({
			mid: 100,
			side: "buy",
			orderbook: ob({
				asks: [
					[100, 1.0],
					[100.05, 1.0],
					[100.2, 100],
				],
			}),
			desiredUsd: 100000, // 巨大
			maxSlippageBps: 10,
			maxBestSidePct: 100, // 緩い
			minLot: 0.0001,
			minOrderUsd: 1,
		});
		assert.equal(r.reason, "slippage_cap");
		// 部分量 x について加重平均 = (100*1 + 100.05*1 + 100.2*x) / (2 + x) = 100.1
		// 100 + 100.05 + 100.2*x = 100.1*(2+x)
		// 200.05 + 100.2*x = 200.2 + 100.1*x
		// 0.1*x = 0.15
		// x = 1.5
		// 累積 base = 2 + 1.5 = 3.5
		// minLot=0.0001 で floor → 3.4999... (浮動小数点誤差で3.5未満)
		// minLot 1ステップ分の誤差は許容
		assert.ok(
			Math.abs(r.sizeBase - 3.5) < 0.001,
			`expected ~3.5 got ${r.sizeBase}`,
		);
	});

	it("【回帰】スリッページ計算は部分量を線形補間する(旧バグ: 二値判定で size まるごと加算していた)", () => {
		// 旧バグ: 「次レベルで超える場合は size 全部を加算 or ゼロ」の二値判定だった。
		// 新ロジック: 累積平均が許容内に収まるギリギリの部分量を線形補間する。
		//
		// シナリオ:
		//   mid=100, slippage=10bps → 許容 mid+0.1 = 100.1
		//   asks: [[100, 1.0], [100.2, 1.0]]
		//   レベル1全量: acc_base=1, acc_quote=100, avg=100 → deviation 0bps OK
		//   レベル2全量を足すと: acc=2, avg=100.1 → deviation ちょうど 10bps
		//   → 全量取れて acc_base=2.0 になるはず。
		//
		// 旧バグだと: レベル2は「全量 or ゼロ」判定 → size=1.0 まるごと加算 → 2.0(同じ結果)
		// → このシナリオでは差が出ない。差が出るシナリオ:
		//
		//   asks: [[100, 1.0], [100.3, 10.0]]
		//   レベル1全量: avg=100, OK
		//   レベル2全量: acc=11, avg=(100+1003)/11=100.27..., deviation 27bps > 10bps NG
		//   → 部分量。線形補間で:
		//     D=0.1, acc_base=1, acc_quote=100, price=100.3
		//     numerator = (100+0.1)*1 - 100 = 0.1
		//     denominator = 100.3 - 100 - 0.1 = 0.2
		//     partial = 0.5
		//   → acc_base = 1.5 のはず。
		//   旧バグ(全量加算)だと acc_base = 11.0 になってしまう → 大幅に過剰サイズ。
		const r = calcSafeOrderSize({
			mid: 100,
			side: "buy",
			orderbook: ob({
				asks: [
					[100, 1.0],
					[100.3, 10.0],
				],
			}),
			desiredUsd: 100000,
			maxSlippageBps: 10,
			maxBestSidePct: 100, // 緩い
			minLot: 0.001,
			minOrderUsd: 1,
		});
		assert.equal(r.reason, "slippage_cap");
		// 期待値 1.5 BTC ± minLot
		assert.ok(
			r.sizeBase >= 1.49 && r.sizeBase <= 1.501,
			`部分量 ~1.5 BTC を期待、実際: ${r.sizeBase} (旧バグだと 11.0 になる)`,
		);
	});

	it("売り注文は bid 側の板を参照する", () => {
		// sell の場合 oppositeLevels = bids
		const r = calcSafeOrderSize({
			mid: 100,
			side: "sell",
			orderbook: ob({ bids: [[99.9, 0.5]] }),
			desiredUsd: 1000,
			maxSlippageBps: 10000,
			maxBestSidePct: 0.2, // 0.5 × 0.2 = 0.1
			minLot: 0.001,
			minOrderUsd: 1,
		});
		assert.equal(r.reason, "best_side_cap");
		assert.equal(r.sizeBase, 0.1);
	});

	it("最小ロット未満になる場合 below_min", () => {
		const r = calcSafeOrderSize({
			mid: 100,
			side: "buy",
			orderbook: ob({ asks: [[100, 0.0001]] }),
			desiredUsd: 100,
			maxSlippageBps: 10000,
			maxBestSidePct: 0.15, // 0.0001 × 0.15 = 0.000015
			minLot: 0.001, // 0.000015 < 0.001
			minOrderUsd: 0.1,
		});
		assert.equal(r.reason, "below_min");
	});

	it("最小注文額未満になる場合 below_min", () => {
		// 0.05 BTC が採用されても USD = $5、minOrderUsd=$10 → below_min
		const r = calcSafeOrderSize({
			mid: 100,
			side: "buy",
			orderbook: ob({ asks: [[100, 1.0]] }),
			desiredUsd: 5, // 0.05 BTC, $5 相当
			maxSlippageBps: 10000,
			maxBestSidePct: 1.0,
			minLot: 0.001,
			minOrderUsd: 10,
		});
		assert.equal(r.reason, "below_min");
	});
});

describe("simulateRoundTripBps", () => {
	it("両側Maker往復で2×makerFeeを引く", () => {
		const result = simulateRoundTripBps(10, { makerRateBps: 1, takerRateBps: 5 });
		assert.equal(result, 8); // 10 - 2*1
	});

	it("Rebate(マイナスのmakerFee)では加算される", () => {
		const result = simulateRoundTripBps(10, { makerRateBps: -0.5, takerRateBps: 5 });
		assert.equal(result, 11); // 10 - 2*(-0.5)
	});
});

describe("minProfitableSpreadBps", () => {
	it("makerFee × 2 + マージンを返す", () => {
		const result = minProfitableSpreadBps({ makerRateBps: 1, takerRateBps: 5 }, 1);
		assert.equal(result, 3); // 2*1 + 1
	});

	it("マージンを省略するとデフォルト1bps", () => {
		const result = minProfitableSpreadBps({ makerRateBps: 2, takerRateBps: 5 });
		assert.equal(result, 5); // 2*2 + 1
	});
});
