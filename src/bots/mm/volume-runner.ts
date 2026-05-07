import {
	type DangoMarketInfo,
	type FillEvent,
	type OrderbookSnapshot,
	type PlaceOrderRequest,
} from "../../sdk/dango-adapter.js";
import type { IDangoClient } from "../../sdk/dango-client-interface.js";
import { BinancePriceFeed, type BinancePrice } from "../../pricing/binance.js";
import { AtrCalculator, EmaCalculator } from "../../pricing/indicators.js";
import { calcSafeOrderSize, simulateRoundTripBps, minProfitableSpreadBps } from "./dynamic-sizing.js";
import { log } from "../../utils/logger.js";
import type { DangoMmConfig } from "./config.js";

/**
 * VolumeRunner (Smart-Alpha Edition)
 *
 * 【アップグレード内容】
 * 1. Micro-Alpha (Book Imbalance): 板の厚みを解析し、短期的な価格変動を予測して指値を微調整。
 * 2. Confidence-based Sizing: 予測の確信度が高い場面で注文サイズを動的に拡大。
 * 3. 既存の Volume 最適化(即時リバランス、常時両建て)を継承。
 */
export class VolumeRunner {
	private isRunning = false;
	private readonly market: DangoMarketInfo;

	// ── 状態管理 ──
	private smoothedMid = 0;
	private lastBinanceMid: number | null = null;
	private lastBinanceMidTime = 0;
	private positionSizeUsd = 0;
	private positionSide: "long" | "short" | "flat" = "flat";
	private positionPnl = 0;
	private cumulativeClosedPnl = 0;
	private hardStopTriggered = false;

	// ── インジケーター ──
	private readonly atrCalculator = new AtrCalculator(14);
	private readonly trendEma: EmaCalculator;

	// ── OFI / Microprice 管理 ──
	private prevBbo: { bid: number; bidSize: number; ask: number; askSize: number } | null = null;
	private smoothedOfi = 0;
	private lastPositionChangeTime = 0; // 保有時間管理用

	/**
	 * ポジションのリスクチェック (損切り・タイムディケイ出口)
	 */
	private async checkPositionRisk(): Promise<void> {
		this.updatePositionState();
		if (this.positionSide === "flat") {
			this.lastPositionChangeTime = 0;
			return;
		}

		if (this.lastPositionChangeTime === 0) {
			this.lastPositionChangeTime = Date.now();
		}

		const heldSec = (Date.now() - this.lastPositionChangeTime) / 1000;
		const pnlPct = this.positionPnl / Math.max(this.positionSizeUsd, 1);

		if (heldSec > 30) { // 30秒以上保持している場合のみ詳細ログを出して状況を確認
			log.info(`[Smart-Volume] RiskCheck: pos=${this.positionSide} size=$${this.positionSizeUsd.toFixed(1)} held=${Math.floor(heldSec)}s pnl=${(pnlPct * 100).toFixed(2)}%`);
		}

		// 1. 強制損切り (30bps)
		if (pnlPct <= -0.0030) {
			log.warn(`[Smart-Volume] STOP LOSS発動: pnl=${(pnlPct * 100).toFixed(2)}%`);
			await this.emergencyExit();
			return;
		}

		// 2. タイムディケイ出口 (3分以上経過して含み損がある場合)
		if (heldSec > 180 && pnlPct < 0) {
			log.info(`[Smart-Volume] タイムディケイ出口発動: ${Math.floor(heldSec/60)}分経過`);
			await this.emergencyExit();
			return;
		}

		// 3. 積極的な利確 (10bps以上の利益が出た場合、脱出して回転させる)
		if (pnlPct >= 0.0010) {
			log.info(`[Smart-Volume] 利益確定(TP): pnl=${(pnlPct * 100).toFixed(2)}%`);
			await this.emergencyExit();
			return;
		}
	}

	/**
	 * 緊急決済 (反対売買)
	 */
	private async emergencyExit(): Promise<void> {
		const symbol = this.market.symbol;
		await this.client.cancelAll(symbol);
		
		const pos = this.client.getPosition(symbol);
		if (!pos || pos.baseSize === 0) return;

		const side = pos.baseSize > 0 ? "sell" : "buy";
		const ob = this.client.getOrderbookSnapshot(symbol);
		if (!ob) return;

		// 緊急決済(脱出優先): 資金を解放するため、ここだけは Taker (IOC) を許可する
		const exitPrice = side === "sell" ? ob.bids[0][0] * 0.999 : ob.asks[0][0] * 1.001;
		
		log.info(`[Smart-Volume] 緊急脱出実行(Taker許可): ${side} ${Math.abs(pos.baseSize)} @ ${exitPrice}`);
		await this.client.placeOrders([{
			marketId: this.market.marketId,
			symbol: symbol,
			side: side,
			price: exitPrice,
			size: Math.abs(pos.baseSize),
			tif: "IOC", // 資金解放のためテイカーを許可
			reduceOnly: true
		}]);
		
		this.lastPositionChangeTime = 0;
	}

	// ── 即時リバランス用 ──
	private wakeUpNextCycle: (() => void) | null = null;

	// ── トラッキング ──
	private fillCount = 0;
	private quoteCount = 0;
	private cumulativeMakerVolumeUsd = 0;
	private readonly dynamicMinSpreadBps: number;

	constructor(
		market: DangoMarketInfo,
		private readonly client: IDangoClient,
		private readonly binanceFeed: BinancePriceFeed,
		private readonly config: DangoMmConfig,
	) {
		this.market = market;
		this.trendEma = new EmaCalculator(config.trendEmaPeriod);

		// 手数料負け防止の下限
		this.dynamicMinSpreadBps = Math.max(
			config.minSpreadBps,
			minProfitableSpreadBps(
				{ makerRateBps: config.makerFeeBps, takerRateBps: config.takerFeeBps },
				1.0,
			),
		);

		log.info(`[Smart-Volume] 起動: minSpread=${this.dynamicMinSpreadBps.toFixed(2)}bps`);

		this.binanceFeed.onPrice = (p: BinancePrice) => {
			this.lastBinanceMid = p.mid;
			this.lastBinanceMidTime = p.timestamp;
			this.atrCalculator.onPrice(p);
			this.trendEma.onPrice(p.mid);
		};
	}

	async start(): Promise<void> {
		this.isRunning = true;
		this.client.onDisconnect(() => {
			log.warn(`[${this.market.symbol}] 切断検知`);
			void this.client.cancelAll(this.market.symbol);
		});

		this.client.onFill((fill) => this.handleFill(fill));
		try {
			await this.client.cancelAll(this.market.symbol);
		} catch (err) {
			log.warn(`[${this.market.symbol}] 起動時の初期キャンセルに失敗しました(継続します):`, err);
		}

		while (this.isRunning) {
			try {
				await this.quoteCycle();
			} catch (err) {
				log.error(`[${this.market.symbol}] error:`, err);
			}

			if (this.isRunning) {
				await Promise.race([
					new Promise<void>((resolve) => setTimeout(resolve, this.config.refreshIntervalMs)),
					new Promise<void>((resolve) => { this.wakeUpNextCycle = resolve; }),
				]);
				this.wakeUpNextCycle = null;
			}
		}
	}

	async stop(): Promise<void> {
		this.isRunning = false;
		if (this.wakeUpNextCycle) this.wakeUpNextCycle();
		await this.client.cancelAll(this.market.symbol);
	}

	hasHardStopped(): boolean {
		return this.hardStopTriggered;
	}

	private async quoteCycle(): Promise<void> {
		log.info(`[Smart-Volume] quoteCycle 開始 (count=${this.quoteCount})`);
		// 1. リスク管理 (損切り・利確)
		await this.checkPositionRisk();

		// 毎回の refreshAccount は重いため、30回に1回(約15秒)または初動のみに制限。
		if (this.quoteCount % 30 === 0) {
			log.info(`[Smart-Volume] アカウント情報更新中...`);
			await this.client.refreshAccount();
		}
		this.updatePositionState();

		log.info(`[Smart-Volume] 板情報取得中...`);
		const ob = this.client.getOrderbookSnapshot(this.market.symbol);
		if (!ob) {
			log.warn(`[Smart-Volume] 板情報がまだありません。待機します。`);
			return;
		}
		const mid = this.getEffectiveMid(ob);
		if (!mid) return;

		// PnLセーフティ
		const totalPnl = this.positionPnl + this.cumulativeClosedPnl;
		log.info(`[Smart-Volume] PnL Check: Current=${this.positionPnl.toFixed(2)}, Closed=${this.cumulativeClosedPnl.toFixed(2)}, Total=${totalPnl.toFixed(2)}`);
		
		if (totalPnl <= this.config.stopLossUsd) {
			log.error(`[Smart-Volume] HARD STOP: PnL=${totalPnl.toFixed(2)}`);
			log.warn(`[Smart-Volume] 安全のため、全ポジションを緊急決済してから停止します。`);
			await this.emergencyExit();
			this.hardStopTriggered = true;
			this.isRunning = false;
			return;
		}

		// ─── Smart-Alpha 計算 ───
		const ofi = this.calcOFI(ob); 
		
		// 1. スプレッド計算
		const spreadBps = this.calcDynamicSpreadBps();

		// 2. アルファ(OFI)によるMid価格の微調整
		const ofiNorm = Math.max(-1.0, Math.min(ofi / (this.market.lotSize * 100), 1.0));
		const alphaShiftBps = ofiNorm * (spreadBps * 0.3);
		const adjustedMid = mid * (1 + alphaShiftBps / 10_000);

		// 3. 在庫スキュー
		const maxPosUsd = this.calcAdjustedMaxPositionUsd(ob);
		const inventorySkewBps = this.calcInventorySkew(maxPosUsd, spreadBps);

		// 最終価格決定
		const totalSkewOffset = (inventorySkewBps) / 10_000;
		const halfSpread = spreadBps / 2 / 10_000;

		const bidPriceRaw = adjustedMid * (1 - halfSpread - totalSkewOffset);
		const askPriceRaw = adjustedMid * (1 + halfSpread - totalSkewOffset);
		const bidPrice = roundToTick(bidPriceRaw, this.market.tickSize, "down");
		const askPrice = roundToTick(askPriceRaw, this.market.tickSize, "up");

		// 4. 動的サイズ決定
		const confidenceMultiplier = 1.0 + Math.abs(ofiNorm) * 0.5;
		const reqs: PlaceOrderRequest[] = [];

		// BID
		const bidDesired = this.getDesiredSize("buy", maxPosUsd) * confidenceMultiplier;
		const bidSized = calcSafeOrderSize({
			mid: adjustedMid, side: "buy", orderbook: ob,
			desiredUsd: bidDesired,
			maxSlippageBps: this.config.maxSlippageBps,
			maxBestSidePct: this.config.maxBestSidePct,
			minLot: this.market.lotSize, minOrderUsd: this.config.minOrderSizeUsd,
		});
		if (bidSized.sizeBase > 0) {
			reqs.push({
				marketId: this.market.marketId, symbol: this.market.symbol,
				side: "buy", price: bidPrice, size: bidSized.sizeBase, tif: "PostOnly"
			});
		}

		// ASK
		const askDesired = this.getDesiredSize("sell", maxPosUsd) * confidenceMultiplier;
		const askSized = calcSafeOrderSize({
			mid: adjustedMid, side: "sell", orderbook: ob,
			desiredUsd: askDesired,
			maxSlippageBps: this.config.maxSlippageBps,
			maxBestSidePct: this.config.maxBestSidePct,
			minLot: this.market.lotSize, minOrderUsd: this.config.minOrderSizeUsd,
		});
		if (askSized.sizeBase > 0) {
			reqs.push({
				marketId: this.market.marketId, symbol: this.market.symbol,
				side: "sell", price: askPrice, size: askSized.sizeBase, tif: "PostOnly"
			});
		}

		// ── L2 ワイド層: ヒゲ取り用 (L1 の 3倍距離) ──
		const l2HalfSpread = halfSpread * 3;
		const l2BidPrice = roundToTick(adjustedMid * (1 - l2HalfSpread - totalSkewOffset), this.market.tickSize, "down");
		const l2AskPrice = roundToTick(adjustedMid * (1 + l2HalfSpread - totalSkewOffset), this.market.tickSize, "up");

		if (bidSized.sizeBase > 0) {
			reqs.push({
				marketId: this.market.marketId, symbol: this.market.symbol,
				side: "buy", price: l2BidPrice, size: bidSized.sizeBase, tif: "PostOnly"
			});
		}
		if (askSized.sizeBase > 0) {
			reqs.push({
				marketId: this.market.marketId, symbol: this.market.symbol,
				side: "sell", price: l2AskPrice, size: askSized.sizeBase, tif: "PostOnly"
			});
		}

		// 5. バッチ更新
		log.info(`[Smart-Volume] updateOrdersBatch 呼び出し: reqs=${reqs.length}`);
		await this.client.updateOrdersBatch(this.market.symbol, reqs);

		this.quoteCount++;
		if (this.quoteCount % 30 === 0) this.logStatus(spreadBps, inventorySkewBps, ofiNorm);
	}

	/**
	 * Order Flow Imbalance (OFI) を計算
	 * 直近のベストBid/Askの価格とサイズの推移から「買い圧力」「売り圧力」を定量化。
	 */
	private calcOFI(ob: OrderbookSnapshot): number {
		if (ob.bids.length === 0 || ob.asks.length === 0) return 0;
		const currentBbo = {
			bid: ob.bids[0][0], bidSize: ob.bids[0][1],
			ask: ob.asks[0][0], askSize: ob.asks[0][1],
		};

		if (!this.prevBbo) {
			this.prevBbo = currentBbo;
			return 0;
		}

		let dW_bid = 0;
		if (currentBbo.bid > this.prevBbo.bid) dW_bid = currentBbo.bidSize;
		else if (currentBbo.bid === this.prevBbo.bid) dW_bid = currentBbo.bidSize - this.prevBbo.bidSize;
		else dW_bid = -this.prevBbo.bidSize;

		let dW_ask = 0;
		if (currentBbo.ask < this.prevBbo.ask) dW_ask = currentBbo.askSize;
		else if (currentBbo.ask === this.prevBbo.ask) dW_ask = currentBbo.askSize - this.prevBbo.askSize;
		else dW_ask = -this.prevBbo.askSize;

		const ofi = dW_bid - dW_ask;
		this.prevBbo = currentBbo;

		// 外れ値を防ぐためのクリッピング（最大ロットの数倍程度に制限）
		const cap = this.market.lotSize * 1000;
		const clippedOfi = Math.max(-cap, Math.min(ofi, cap));

		// EMA平滑化
		this.smoothedOfi = this.smoothedOfi === 0 ? clippedOfi : 0.2 * clippedOfi + 0.8 * this.smoothedOfi;
		return this.smoothedOfi;
	}

	private getDesiredSize(side: "buy" | "sell", maxPosUsd: number): number {
		let size = this.config.orderSizeUsd;
		if (this.positionSide === "long" && side === "buy") {
			const ratio = this.positionSizeUsd / maxPosUsd;
			if (ratio > 0.5) size *= this.config.asymmetricSizeFactor;
		} else if (this.positionSide === "short" && side === "sell") {
			const ratio = this.positionSizeUsd / maxPosUsd;
			if (ratio > 0.5) size *= this.config.asymmetricSizeFactor;
		}
		return size;
	}

	private calcDynamicSpreadBps(): number {
		const atrRatio = this.atrCalculator.getAtrRatio();
		const volatilityBps = atrRatio * 10_000;
		const raw = this.config.spreadBps + volatilityBps * 0.2;
		return Math.max(this.dynamicMinSpreadBps, Math.min(this.config.maxSpreadBps, raw));
	}

	private calcAdjustedMaxPositionUsd(ob: OrderbookSnapshot): number {
		const depthUsd = ob.bids.slice(0, 20).reduce((s, [p, sz]) => s + p * sz, 0) +
						 ob.asks.slice(0, 20).reduce((s, [p, sz]) => s + p * sz, 0);
		return Math.max(this.config.maxPositionUsd, depthUsd * 0.002);
	}

	private calcInventorySkew(maxPosUsd: number, spreadBps: number): number {
		const heldUsd = this.positionSide === "long" ? this.positionSizeUsd : 
					    this.positionSide === "short" ? -this.positionSizeUsd : 0;
		const linearSkew = heldUsd / Math.max(maxPosUsd, 1);
		const skewBps = linearSkew * this.config.skewStrength * 1.5; 
		const cap = spreadBps * 0.7; // 安全のため上限を 70% に抑制
		return Math.max(-cap, Math.min(skewBps, cap));
	}

	private getEffectiveMid(ob: OrderbookSnapshot): number | null {
		if (ob.bids.length === 0 || ob.asks.length === 0) {
			log.warn(`[Smart-Volume] 板が空です (Bids=${ob.bids.length}, Asks=${ob.asks.length})`);
			return null;
		}
		
		const bestBid = ob.bids[0][0];
		const bestAsk = ob.asks[0][0];
		const bestBidSize = ob.bids[0][1];
		const bestAskSize = ob.asks[0][1];
		const totalSize = bestBidSize + bestAskSize;

		// Microprice: 板の厚みで加重平均
		const microprice = totalSize > 0 
			? (bestBidSize * bestAsk + bestAskSize * bestBid) / totalSize 
			: (bestBid + bestAsk) / 2;

		const binanceFresh = this.lastBinanceMidTime > 0 && Date.now() - this.lastBinanceMidTime < 10_000;
		log.info(`[Smart-Volume] PriceCalc: Micro=${microprice.toFixed(2)} BinanceFresh=${binanceFresh} (${this.lastBinanceMid})`);

		const raw = binanceFresh && this.lastBinanceMid ? 
					(this.config.binanceMixAlpha * this.lastBinanceMid + (1 - this.config.binanceMixAlpha) * microprice) : microprice;
		this.smoothedMid = this.smoothedMid === 0 ? raw : 0.4 * raw + 0.6 * this.smoothedMid;
		
		log.info(`[Smart-Volume] EffectiveMid: ${this.smoothedMid.toFixed(2)}`);
		return this.smoothedMid;
	}

	private updatePositionState(): void {
		const pos = this.client.getPosition(this.market.symbol);
		if (!pos || pos.baseSize === 0) {
			this.positionSide = "flat";
			this.positionSizeUsd = 0;
			this.positionPnl = 0;
			return;
		}
		this.positionSide = pos.baseSize > 0 ? "long" : "short";
		this.positionSizeUsd = Math.abs(pos.baseSize) * pos.entryPrice;
		this.positionPnl = pos.unrealizedPnlUsd;
	}

	private handleFill(fill: FillEvent): void {
		if (fill.symbol !== this.market.symbol) return;
		this.fillCount++;
		if (fill.feeRole !== "taker") this.cumulativeMakerVolumeUsd += fill.size * fill.price;
		log.info(`[Smart-Volume] 約定: ${fill.side} ${fill.size}@${fill.price}`);
		log.recordVolume({
			symbol: fill.symbol,
			side: fill.side,
			size: fill.size,
			price: fill.price,
			feeRole: fill.feeRole as "maker" | "taker",
		});
		if (this.wakeUpNextCycle) this.wakeUpNextCycle();
	}

	private logStatus(spreadBps: number, inventorySkewBps: number, ofiNorm: number): void {
		log.info(
			`[Smart-Volume] vol=$${this.cumulativeMakerVolumeUsd.toFixed(0)} ` +
			`spread=${spreadBps.toFixed(1)}bps skew=${inventorySkewBps.toFixed(1)}bps OFI_norm=${ofiNorm.toFixed(2)} ` +
			`pos=${this.positionSide}/${this.positionSizeUsd.toFixed(0)}USD`
		);
	}
}

function roundToTick(price: number, tickSize: number, dir: "up" | "down"): number {
	return dir === "down" ? Math.floor(price / tickSize) * tickSize : Math.ceil(price / tickSize) * tickSize;
}
