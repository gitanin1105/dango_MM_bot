// ─────────────────────────────────────────────────────────────────────────
// テクニカルインジケーター
// ─────────────────────────────────────────────────────────────────────────
// 既存01Exchange版の挙動を完全踏襲。
// CLAUDE.md「壊れていない箇所をリファクタリングしない」に従い、
// ATR/EMAのアルゴリズムはそのまま流用する。
// ─────────────────────────────────────────────────────────────────────────

import type { BinancePrice } from "./binance.js";

/**
 * ATR (Average True Range) 計算機。
 * 1分足の True Range を14期間EMAで平滑化したもの。
 * 仕様書の「volatilityBps = ATR比 × 10000」と整合させる。
 */
export class AtrCalculator {
	private trueRanges: number[] = [];
	private currentMinute: number | null = null;
	private currentHigh = 0;
	private currentLow = 0;
	private currentClose = 0;
	private prevClose = 0;

	constructor(private readonly period: number = 14) {}

	onPrice(p: BinancePrice): void {
		const minute = Math.floor(p.timestamp / 60_000);

		if (this.currentMinute === null) {
			// 初回バー初期化
			this.currentMinute = minute;
			this.currentHigh = p.mid;
			this.currentLow = p.mid;
			this.currentClose = p.mid;
			this.prevClose = p.mid;
			return;
		}

		if (minute === this.currentMinute) {
			// 同一バー内
			if (p.mid > this.currentHigh) this.currentHigh = p.mid;
			if (p.mid < this.currentLow) this.currentLow = p.mid;
			this.currentClose = p.mid;
		} else {
			// バー確定
			const tr = Math.max(
				this.currentHigh - this.currentLow,
				Math.abs(this.currentHigh - this.prevClose),
				Math.abs(this.currentLow - this.prevClose),
			);
			this.trueRanges.push(tr);
			while (this.trueRanges.length > this.period) this.trueRanges.shift();
			this.prevClose = this.currentClose;

			// 新しいバーへ
			this.currentMinute = minute;
			this.currentHigh = p.mid;
			this.currentLow = p.mid;
			this.currentClose = p.mid;
		}
	}

	/** ATR(USD) を mid で割った比率を返す。bps 換算は ratio × 10000 */
	getAtrRatio(): number {
		if (this.trueRanges.length === 0 || this.currentClose === 0) return 0;
		const sum = this.trueRanges.reduce((a, b) => a + b, 0);
		const atr = sum / this.trueRanges.length;
		return atr / this.currentClose;
	}
}

/**
 * シンプルなEMA計算機。トレンドフィルターで使用。
 */
export class EmaCalculator {
	private ema: number | null = null;
	private readonly alpha: number;

	constructor(period: number) {
		this.alpha = 2 / (period + 1);
	}

	onPrice(price: number): void {
		if (this.ema === null) this.ema = price;
		else this.ema = this.alpha * price + (1 - this.alpha) * this.ema;
	}

	getEma(): number | null {
		return this.ema;
	}
}
