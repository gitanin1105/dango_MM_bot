// ─────────────────────────────────────────────────────────────────────────
// MarketRunner — Dango DFBA向け適応型マーケットメイカー
// ─────────────────────────────────────────────────────────────────────────
//
// 【既存仕様(01Exchange版)から引き継いだもの】
//   ✅ Adaptive Dynamic Spread (ATR + 在庫比率 + 時間帯)
//   ✅ Trend Filter (EMA20 を使った逆張り防止)
//   ✅ Toxic Flow Detection (5秒以内の急変検知)
//   ✅ Linear Inventory Skew (最大20%の線形オフセット)
//   ✅ 在庫上限による新規取得停止(inventoryStopRatio)
//   ✅ 時間帯スケジュール
//   ✅ 緊急キャンセル / 緊急フラッシュ
//
// 【Dango DFBA向けに新規/変更したもの】
//   ★ refreshIntervalMs を「バッチ周期 × N」に同期(5秒固定 → 1秒可変)
//   ★ orderSizeUsd を dynamic-sizing.ts で縮小(薄板対応)
//   ★ 手数料シミュレーションで minSpreadBps を起動時に再計算(手数料負け防止)
//   ★ maxPositionUsd を OI の何%という制限とAND取りで動的更新
//   ★ レイヤー注文を廃止し L1 ペアのみ(DFBAでは1清算価格なため複層は無意味)
//   ★ PostOnly保証を SDK アダプタ層に移譲(クランプ + flag併用)
//   ★ Maker-Only徹底: cancelもreduceOnlyもPostOnly前提で、IOC/Marketは絶対に使わない
//
// 【ポリシー】
// CLAUDE.md「シンプルさ最優先」「壊れていない箇所をリファクタリングしない」
// に従い、既存の安定した数式・閾値はそのまま使い、必要箇所のみ手術的に変更。
//
// ─────────────────────────────────────────────────────────────────────────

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

export class MarketRunner {
	private isRunning = false;
	private readonly market: DangoMarketInfo;

	// ── 価格状態 ──
	private smoothedMid = 0;
	private lastBinanceMid: number | null = null;
	private lastBinanceMidTime = 0;

	// ── インジケーター ──
	private readonly atrCalculator = new AtrCalculator(14);
	private readonly trendEma: EmaCalculator;

	// ── ポジション状態 ──
	private positionSizeUsd = 0; // |notional|
	private positionSide: "long" | "short" | "flat" = "flat";
	private positionEntryTime = 0;
	private positionPnl = 0;
	private cumulativeClosedPnl = 0;

	// ── サーキットブレーカー ──
	private toxicFlowEndTime = 0;
	private isCloseOnly = false;
	private hardStopTriggered = false;

	// ── トキシック検知用 ──
	private priceHistoryShort: { price: number; ts: number }[] = [];
	private lastToxicCheckTime = 0;

	// ── トラッキング ──
	private fillCount = 0;
	private quoteCount = 0;
	private cumulativeMakerVolumeUsd = 0;

	// ── 動的しきい値 ──
	private readonly dynamicMinSpreadBps: number;

	constructor(
		market: DangoMarketInfo,
		private readonly client: IDangoClient,
		private readonly binanceFeed: BinancePriceFeed,
		private readonly config: DangoMmConfig,
	) {
		this.market = market;
		this.trendEma = new EmaCalculator(config.trendEmaPeriod);

		// 手数料負け防止: minSpreadBps を起動時に手数料から再計算
		this.dynamicMinSpreadBps = Math.max(
			config.minSpreadBps,
			minProfitableSpreadBps(
				{ makerRateBps: config.makerFeeBps, takerRateBps: config.takerFeeBps },
				1, // 1bps の安全マージン
			),
		);
		log.info(
			`[MarketRunner] minSpreadBps を ${this.dynamicMinSpreadBps.toFixed(2)}bps に設定 ` +
				`(手数料負け防止: makerFee=${config.makerFeeBps}bps × 2 + 1bpsマージン)`,
		);

		// Binance価格フィードの購読
		this.binanceFeed.onPrice = (p: BinancePrice) => {
			this.onBinancePrice(p);
		};
	}

	// ─────────────────────────────────────────────────────────────────
	// メインループ
	// ─────────────────────────────────────────────────────────────────

	async start(): Promise<void> {
		this.isRunning = true;
		log.info(`[${this.market.symbol}] マーケットメイカー・ランナーを開始`);

		// クライアントの onDisconnect → 全注文キャンセル
		this.client.onDisconnect(() => {
			log.warn(`[${this.market.symbol}] 接続切断検知 → 全注文をキャンセル`);
			void this.client.cancelAll(this.market.symbol);
		});

		// onFill → 約定処理
		this.client.onFill((fill) => this.handleFill(fill));

		// 起動時にゴミ注文を掃除
		try {
			await this.client.cancelAll(this.market.symbol);
		} catch (err) {
			log.warn(`[${this.market.symbol}] 起動時の初期キャンセルに失敗しました(継続します):`, err);
		}

		while (this.isRunning) {
			try {
				await this.quoteCycle();
			} catch (err) {
				log.error(`[${this.market.symbol}] quoteCycle error:`, err);
			}
			if (this.isRunning) await this.sleep(this.config.refreshIntervalMs);
		}
		log.info(`[${this.market.symbol}] 停止しました`);
	}

	async stop(): Promise<void> {
		this.isRunning = false;
		const { closePositions, cancelOpenOrders } = this.config.shutdown;
		log.info(
			`[${this.market.symbol}] 停止中... (closePositions=${closePositions}, cancelOrders=${cancelOpenOrders})`,
		);
		if (cancelOpenOrders) {
			await this.client.cancelAll(this.market.symbol);
		}
		if (closePositions && this.positionSide !== "flat") {
			log.warn(
				`[${this.market.symbol}] closePositions=true ですが、Maker-Only を守るため ` +
					`成行決済はしません。手動で板を見ながらクローズしてください。`,
			);
		}
	}

	/** ハードストップなど内部要因で停止したかを呼び出し側に通知するためのフラグ */
	hasHardStopped(): boolean {
		return this.hardStopTriggered;
	}

	// ─────────────────────────────────────────────────────────────────
	// クオートサイクル(1バッチ分の意思決定)
	// ─────────────────────────────────────────────────────────────────

	private async quoteCycle(): Promise<void> {
		// 1. 状態同期
		await this.client.refreshAccount();
		this.updatePositionState();

		const orderbook = this.client.getOrderbookSnapshot(this.market.symbol);
		if (!orderbook) {
			log.debug(`[${this.market.symbol}] Orderbookまだ未受信 — スキップ`);
			return;
		}
		const mid = this.getEffectiveMid(orderbook);
		if (!mid) return;

		const now = Date.now();

		// 2. サーキットブレーカー
		if (now < this.toxicFlowEndTime) {
			log.debug(`[${this.market.symbol}] Toxic Flow停止中 (残り ${this.toxicFlowEndTime - now}ms)`);
			await this.client.cancelAll(this.market.symbol);
			return;
		}

		// 3. ハードストップ
		const totalPnl = this.positionPnl + this.cumulativeClosedPnl;
		if (totalPnl <= this.config.stopLossUsd) {
			log.error(
				`[${this.market.symbol}] HARD STOP発動: PnL=${totalPnl.toFixed(2)} <= ${this.config.stopLossUsd}`,
			);
			await this.client.cancelAll(this.market.symbol);
			this.hardStopTriggered = true;
			this.isRunning = false;
			return;
		}

		// 4. ソフトストップ → クローズオンリー
		if (totalPnl <= this.config.softStopLossUsd) {
			if (!this.isCloseOnly) {
				log.warn(`[${this.market.symbol}] ソフトストップ発動 → クローズオンリーモード`);
				this.isCloseOnly = true;
			}
		}

		// 5. 動的スプレッド計算
		const spreadBps = this.calcDynamicSpreadBps();

		// 6. 動的最大ポジション計算(OI比例制限)
		const adjustedMaxPositionUsd = this.calcAdjustedMaxPositionUsd(orderbook);

		// 7. クオート可否判定
		let quoteBid = !this.isCloseOnly;
		let quoteAsk = !this.isCloseOnly;
		// 在庫上限による新規取得停止
		const inventoryRatio = Math.min(1, this.positionSizeUsd / adjustedMaxPositionUsd);
		if (inventoryRatio > this.config.inventoryStopRatio) {
			if (this.positionSide === "long") quoteBid = false;
			if (this.positionSide === "short") quoteAsk = false;
			log.info(
				`[${this.market.symbol}] 在庫上限超過 (${(inventoryRatio * 100).toFixed(0)}% > ${(this.config.inventoryStopRatio * 100).toFixed(0)}%) — 同方向の新規停止`,
			);
		}

		// 8. トレンドフィルター(決済方向は許可、新規エントリーのみブロック)
		const ema = this.trendEma.getEma();
		if (ema) {
			const emaDivergenceBps = ((mid - ema) / ema) * 10_000;
			if (emaDivergenceBps > this.config.trendThresholdBps) {
				if (this.positionSide !== "long") {
					quoteAsk = false; // 上昇トレンド → ショート新規禁止
					log.info(`[${this.market.symbol}] Trend↑: ASKクオート停止`);
				}
			} else if (emaDivergenceBps < -this.config.trendThresholdBps) {
				if (this.positionSide !== "short") {
					quoteBid = false;
					log.info(`[${this.market.symbol}] Trend↓: BIDクオート停止`);
				}
			}
		}

		// 9. スプレッドが最大超なら停止
		if (spreadBps >= this.config.maxSpreadBps) {
			log.warn(
				`[${this.market.symbol}] Spread過大 ${spreadBps.toFixed(1)}bps >= ${this.config.maxSpreadBps} — 停止`,
			);
			await this.client.cancelAll(this.market.symbol);
			return;
		}

		// 10. クオート発行 / 既存キャンセル
		await this.client.cancelAll(this.market.symbol);

		if (this.isCloseOnly) {
			// クローズ方向だけクオート
			await this.placeCloseQuote(mid, spreadBps, orderbook);
			return;
		}

		const skewBps = this.calcSkew(adjustedMaxPositionUsd, spreadBps);
		await this.placeQuotes({
			mid,
			spreadBps,
			skewBps,
			quoteBid,
			quoteAsk,
			orderbook,
			maxPositionUsd: adjustedMaxPositionUsd,
		});

		this.quoteCount++;
		if (this.quoteCount % 60 === 0) this.logStatus(spreadBps, skewBps);
	}

	// ─────────────────────────────────────────────────────────────────
	// 動的スプレッド計算(既存仕様完全踏襲)
	// ─────────────────────────────────────────────────────────────────

	private calcDynamicSpreadBps(): number {
		const atrRatio = this.atrCalculator.getAtrRatio();
		const volatilityBps = atrRatio * 10_000;
		const inventoryRatio = Math.min(
			1,
			this.positionSizeUsd / Math.max(this.config.maxPositionUsd, 1),
		);

		const hourly = this.getActiveHourlyConfig();
		const baseSpread = this.config.spreadBps * (hourly.spreadMult ?? 1.0) * this.config.spreadMult;
		const inventoryFactor = this.config.inventorySpreadFactor;

		// 既存と同じ式: Base + Vol*0.3 + Inv*係数
		const raw = baseSpread + volatilityBps * 0.3 + inventoryRatio * inventoryFactor;

		const clamped = Math.max(this.dynamicMinSpreadBps, Math.min(this.config.maxSpreadBps, raw));

		return clamped;
	}

	// ─────────────────────────────────────────────────────────────────
	// 動的最大ポジション (OI比例制限)
	// ─────────────────────────────────────────────────────────────────

	private calcAdjustedMaxPositionUsd(ob: OrderbookSnapshot): number {
		// 板の片側30レベルの累積を OI proxy として使う
		const depthUsd =
			ob.bids.slice(0, 30).reduce((s, [p, sz]) => s + p * sz, 0) +
			ob.asks.slice(0, 30).reduce((s, [p, sz]) => s + p * sz, 0);
		const oiCap = depthUsd * this.config.maxPositionAsOiPct;
		const result = Math.min(this.config.maxPositionUsd, oiCap);
		// 最低でも minOrderSizeUsd × 5 は残す(運用不能を避ける)
		return Math.max(result, this.config.minOrderSizeUsd * 5);
	}

	// ─────────────────────────────────────────────────────────────────
	// 在庫スキュー(既存の Linear Skew をそのまま)
	// ─────────────────────────────────────────────────────────────────

	private calcSkew(maxPositionUsd: number, currentSpreadBps: number): number {
		const heldUsd =
			this.positionSide === "long"
				? this.positionSizeUsd
				: this.positionSide === "short"
					? -this.positionSizeUsd
					: 0;
		const linearSkew = heldUsd / Math.max(maxPositionUsd, 1);
		const rawBps = linearSkew * this.config.skewStrength;
		// PostOnlyを守るためスプレッドの maxSkewMult 以内にクランプ
		const cap = currentSpreadBps * this.config.maxSkewMult;
		return Math.max(-cap, Math.min(rawBps, cap));
	}

	// ─────────────────────────────────────────────────────────────────
	// クオート発行
	// ─────────────────────────────────────────────────────────────────

	private async placeQuotes(params: {
		mid: number;
		spreadBps: number;
		skewBps: number;
		quoteBid: boolean;
		quoteAsk: boolean;
		orderbook: OrderbookSnapshot;
		maxPositionUsd: number;
	}): Promise<void> {
		const { mid, spreadBps, skewBps, quoteBid, quoteAsk, orderbook, maxPositionUsd } = params;

		const halfSpread = spreadBps / 2 / 10_000;
		const skewOffset = skewBps / 10_000;

		// ── 時間経過による利確幅の緩和 (Time Decay) ──
		let timeDecayOffsetBps = 0;
		if (this.positionSide !== "flat" && this.positionEntryTime > 0) {
			const minutes = (Date.now() - this.positionEntryTime) / 60_000;
			if (minutes > this.config.exitGracePeriodMins) {
				const decayProgress = Math.min(
					1,
					(minutes - this.config.exitGracePeriodMins) / this.config.exitDecayPeriodMins,
				);
				// 手数料分は必ず確保する (currentSpreadBps - dynamicMinSpreadBps)
				const maxReduction = Math.max(0, spreadBps - this.dynamicMinSpreadBps);
				timeDecayOffsetBps = maxReduction * decayProgress;
			}
		}
		const timeDecayOffset = timeDecayOffsetBps / 10_000;

		// 在庫が long → bid を下げ、ask を下げる(売りやすく)。
		// さらに timeDecayOffset 分だけ「決済方向」に価格を寄せる。
		const bidPriceRaw =
			this.positionSide === "short"
				? mid * (1 - halfSpread - skewOffset + timeDecayOffset)
				: mid * (1 - halfSpread - skewOffset);
		const askPriceRaw =
			this.positionSide === "long"
				? mid * (1 + halfSpread - skewOffset - timeDecayOffset)
				: mid * (1 + halfSpread - skewOffset);

		const bidPrice = roundToTick(bidPriceRaw, this.market.tickSize, "down");
		const askPrice = roundToTick(askPriceRaw, this.market.tickSize, "up");

		const reqs: PlaceOrderRequest[] = [];
		const hourly = this.getActiveHourlyConfig();
		const baseDesiredUsd = this.config.orderSizeUsd * (hourly.sizeMult ?? 1.0);

		if (quoteBid) {
			// ── 非対称サイズ (Asymmetric Sizing) ──
			// ショート在庫が多い時は、さらにショートを増やす(ASK)を減らすロジックは別。
			// ここは BID なので、ロング在庫が多い時に減らす。
			let desiredUsd = baseDesiredUsd;
			if (this.positionSide === "long" && this.positionSizeUsd > maxPositionUsd * 0.5) {
				desiredUsd *= this.config.asymmetricSizeFactor;
			}

			const sized = calcSafeOrderSize({
				mid,
				side: "buy",
				orderbook,
				desiredUsd,
				maxSlippageBps: this.config.maxSlippageBps,
				maxBestSidePct: this.config.maxBestSidePct,
				minLot: this.market.lotSize,
				minOrderUsd: this.config.minOrderSizeUsd,
			});
			if (sized.sizeBase > 0) {
				reqs.push({
					marketId: this.market.marketId,
					symbol: this.market.symbol,
					side: "buy",
					price: bidPrice,
					size: sized.sizeBase,
					tif: "PostOnly",
				});
			} else {
				log.info(`[${this.market.symbol}] BID下抑制 (理由=${sized.reason})`);
			}
		}

		if (quoteAsk) {
			let desiredUsd = baseDesiredUsd;
			if (this.positionSide === "short" && this.positionSizeUsd > maxPositionUsd * 0.5) {
				desiredUsd *= this.config.asymmetricSizeFactor;
			}

			const sized = calcSafeOrderSize({
				mid,
				side: "sell",
				orderbook,
				desiredUsd,
				maxSlippageBps: this.config.maxSlippageBps,
				maxBestSidePct: this.config.maxBestSidePct,
				minLot: this.market.lotSize,
				minOrderUsd: this.config.minOrderSizeUsd,
			});
			if (sized.sizeBase > 0) {
				reqs.push({
					marketId: this.market.marketId,
					symbol: this.market.symbol,
					side: "sell",
					price: askPrice,
					size: sized.sizeBase,
					tif: "PostOnly",
				});
			} else {
				log.info(`[${this.market.symbol}] ASK下抑制 (理由=${sized.reason})`);
			}
		}

		// ── ファットフィンガーキャッチ (ワイドレイヤー) ──
		if (this.config.enableFatFingerCatch && !this.isCloseOnly) {
			const ema = this.trendEma.getEma() ?? 0;
			// トレンド判定: ema からの乖離(bps)
			const trendBps = ema > 0 ? ((mid - ema) / ema) * 10_000 : 0;
			const isStrongUptrend = trendBps > this.config.trendThresholdBps;
			const isStrongDowntrend = trendBps < -this.config.trendThresholdBps;

			for (let i = 0; i < this.config.fatFingerLayers.length; i++) {
				const layer = this.config.fatFingerLayers[i];
				const offsetRaw = layer.distancePct / 100;

				// 買い罠 (ナイフキャッチ回避: 強い下落トレンド時は置かない)
				if (quoteBid && !isStrongDowntrend) {
					const trapBidPriceRaw = mid * (1 - offsetRaw);
					const trapBidPrice = roundToTick(trapBidPriceRaw, this.market.tickSize, "down");
					const sizeBaseRaw = layer.sizeUsd / trapBidPrice;
					const sizeBase = Math.floor(sizeBaseRaw / this.market.lotSize) * this.market.lotSize;
					if (sizeBase >= this.market.lotSize && (sizeBase * trapBidPrice) >= this.config.minOrderSizeUsd) {
						reqs.push({
							marketId: this.market.marketId,
							symbol: this.market.symbol,
							side: "buy",
							price: trapBidPrice,
							size: sizeBase,
							tif: "PostOnly",
						});
					}
				}

				// 売り罠 (踏み上げ回避: 強い上昇トレンド時は置かない)
				if (quoteAsk && !isStrongUptrend) {
					const trapAskPriceRaw = mid * (1 + offsetRaw);
					const trapAskPrice = roundToTick(trapAskPriceRaw, this.market.tickSize, "up");
					const sizeBaseRaw = layer.sizeUsd / trapAskPrice;
					const sizeBase = Math.floor(sizeBaseRaw / this.market.lotSize) * this.market.lotSize;
					if (sizeBase >= this.market.lotSize && (sizeBase * trapAskPrice) >= this.config.minOrderSizeUsd) {
						reqs.push({
							marketId: this.market.marketId,
							symbol: this.market.symbol,
							side: "sell",
							price: trapAskPrice,
							size: sizeBase,
							tif: "PostOnly",
						});
					}
				}
			}
		}

		if (reqs.length > 0) {
			log.info(`[${this.market.symbol}] 注文送信: ${reqs.map(r => `${r.side} ${r.size}@${r.price}`).join(', ')}`);
			await this.client.placeOrders(reqs);
		}
	}

	private async placeCloseQuote(
		mid: number,
		spreadBps: number,
		orderbook: OrderbookSnapshot,
	): Promise<void> {
		if (this.positionSide === "flat") return;
		const closeSide: "buy" | "sell" = this.positionSide === "long" ? "sell" : "buy";

		// 利確幅は spread の倍 + 1bps
		const tpBps = spreadBps + 1;
		const offset = tpBps / 10_000;
		const priceRaw = closeSide === "sell" ? mid * (1 + offset) : mid * (1 - offset);
		const price = roundToTick(priceRaw, this.market.tickSize, closeSide === "sell" ? "up" : "down");

		// クローズはサイズを最小限に
		const sized = calcSafeOrderSize({
			mid,
			side: closeSide,
			orderbook,
			desiredUsd: Math.min(this.positionSizeUsd, this.config.orderSizeUsd),
			maxSlippageBps: this.config.maxSlippageBps,
			maxBestSidePct: this.config.maxBestSidePct,
			minLot: this.market.lotSize,
			minOrderUsd: this.config.minOrderSizeUsd,
		});
		if (sized.sizeBase <= 0) return;

		await this.client.placeOrders([
			{
				marketId: this.market.marketId,
				symbol: this.market.symbol,
				side: closeSide,
				price,
				size: sized.sizeBase,
				tif: "PostOnly",
				reduceOnly: true,
			},
		]);
		log.debug(
			`[${this.market.symbol}] CloseOnly: ${closeSide} ${sized.sizeBase} @ ${price}`,
		);
	}

	// ─────────────────────────────────────────────────────────────────
	// 価格処理
	// ─────────────────────────────────────────────────────────────────

	private onBinancePrice(p: BinancePrice): void {
		this.lastBinanceMid = p.mid;
		this.lastBinanceMidTime = p.timestamp;
		this.atrCalculator.onPrice(p);
		this.trendEma.onPrice(p.mid);

		// Toxic Flow 検知(5秒ウィンドウ。毎回計算は重いので200msスロットル)
		const now = p.timestamp;
		if (now - this.lastToxicCheckTime < 200) return;
		this.lastToxicCheckTime = now;

		this.priceHistoryShort.push({ price: p.mid, ts: now });
		while (this.priceHistoryShort.length > 0 && now - this.priceHistoryShort[0].ts > 5000) {
			this.priceHistoryShort.shift();
		}
		if (this.priceHistoryShort.length >= 2) {
			const start = this.priceHistoryShort[0].price;
			const movePct = (Math.abs(p.mid - start) / start) * 100;
			if (movePct >= this.config.toxicFlowThresholdPct && this.toxicFlowEndTime < now) {
				log.warn(
					`[${this.market.symbol}] Toxic Flow検知: <5秒で ${movePct.toFixed(2)}% 変動 — ${this.config.toxicFlowPauseMins}分停止`,
				);
				this.toxicFlowEndTime = now + this.config.toxicFlowPauseMins * 60_000;
				void this.client.cancelAll(this.market.symbol);
			}
		}
	}

	/**
	 * Binance価格 + Dango板midを混合した「実効mid」。
	 * 既存仕様: smoothed_mid = α × Binance + (1-α) × Dango
	 * Binance価格が30秒以上古い場合は無視。
	 */
	private getEffectiveMid(ob: OrderbookSnapshot): number | null {
		if (ob.bids.length === 0 || ob.asks.length === 0) return null;
		const dangoMid = (ob.bids[0][0] + ob.asks[0][0]) / 2;

		const binanceFresh =
			this.lastBinanceMidTime > 0 && Date.now() - this.lastBinanceMidTime < 30_000;
		const raw =
			binanceFresh && this.lastBinanceMid !== null
				? this.config.binanceMixAlpha * this.lastBinanceMid +
					(1 - this.config.binanceMixAlpha) * dangoMid
				: dangoMid;

		// EMA noise filter
		this.smoothedMid =
			this.smoothedMid === 0
				? raw
				: this.config.emaNoiseFactor * raw + (1 - this.config.emaNoiseFactor) * this.smoothedMid;

		return this.smoothedMid;
	}

	// ─────────────────────────────────────────────────────────────────
	// ポジション状態同期
	// ─────────────────────────────────────────────────────────────────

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
		if (this.positionEntryTime === 0) this.positionEntryTime = Date.now();
	}

	// ─────────────────────────────────────────────────────────────────
	// 約定イベント処理
	// ─────────────────────────────────────────────────────────────────

	private handleFill(fill: FillEvent): void {
		if (fill.symbol !== this.market.symbol) return;
		this.fillCount++;

		// 手数料負けチェック (実約定がmakerだったか)
		if (fill.feeRole === "taker") {
			log.error(
				`[${this.market.symbol}] ⚠️ TAKER約定発生! ` +
					`size=${fill.size} price=${fill.price} — PostOnly保証が機能していない可能性`,
			);
		} else {
			this.cumulativeMakerVolumeUsd += fill.size * fill.price;
		}

		log.recordVolume({
			symbol: fill.symbol,
			side: fill.side,
			size: fill.size,
			price: fill.price,
			feeRole: fill.feeRole,
		});
		log.info(
			`[${this.market.symbol}] 約定: ${fill.side} ${fill.size} @ ${fill.price} (${fill.feeRole})`,
		);
	}

	// ─────────────────────────────────────────────────────────────────
	// 緊急関数: 全キャンセル + 全平倉(Maker-Only)
	// ─────────────────────────────────────────────────────────────────

	/**
	 * 緊急停止: 既存の全注文をキャンセルし、ポジションがあれば
	 * Mid付近に PostOnly のreduceOnly指値を置く(成行は使わない)。
	 *
	 * 既存仕様の「emergencyFlush」のMaker-Only版。
	 */
	async emergencyFlush(): Promise<void> {
		log.warn(`[${this.market.symbol}] 緊急フラッシュ開始`);
		await this.client.cancelAll(this.market.symbol);

		const ob = this.client.getOrderbookSnapshot(this.market.symbol);
		if (!ob) {
			log.error(`[${this.market.symbol}] 板情報なし — flushスキップ`);
			return;
		}
		const mid = this.getEffectiveMid(ob);
		if (!mid) return;

		this.updatePositionState();
		if (this.positionSide === "flat") return;

		const closeSide: "buy" | "sell" = this.positionSide === "long" ? "sell" : "buy";
		// 1tickだけ譲って高確率約定を狙う
		const priceRaw =
			closeSide === "sell" ? ob.bids[0][0] + this.market.tickSize : ob.asks[0][0] - this.market.tickSize;
		const price = roundToTick(priceRaw, this.market.tickSize, closeSide === "sell" ? "up" : "down");

		const positionBase = this.positionSizeUsd / mid;
		const size = Math.floor(positionBase / this.market.lotSize) * this.market.lotSize;
		if (size <= 0) return;

		await this.client.placeOrders([
			{
				marketId: this.market.marketId,
				symbol: this.market.symbol,
				side: closeSide,
				price,
				size,
				tif: "PostOnly",
				reduceOnly: true,
			},
		]);
		log.info(`[${this.market.symbol}] フラッシュ注文発行: ${closeSide} ${size} @ ${price}`);
	}

	// ─────────────────────────────────────────────────────────────────
	// ヘルパー
	// ─────────────────────────────────────────────────────────────────

	private getActiveHourlyConfig() {
		const hour = new Date().getHours();
		return this.config.hourlySchedule[hour] ?? { spreadMult: 1.0, sizeMult: 1.0 };
	}

	private logStatus(spreadBps: number, skewBps: number): void {
		const profitableBps = simulateRoundTripBps(spreadBps, {
			makerRateBps: this.config.makerFeeBps,
			takerRateBps: this.config.takerFeeBps,
		});
		log.info(
			`[${this.market.symbol}] STATUS quotes=${this.quoteCount} fills=${this.fillCount} ` +
				`spread=${spreadBps.toFixed(1)}bps skew=${skewBps.toFixed(2)}bps ` +
				`netRT=${profitableBps.toFixed(2)}bps pos=${this.positionSide}/${this.positionSizeUsd.toFixed(0)}USD ` +
				`pnl_session=${(this.positionPnl + this.cumulativeClosedPnl).toFixed(2)}USD ` +
				`makerVol=$${this.cumulativeMakerVolumeUsd.toFixed(0)}`,
		);
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((res) => setTimeout(res, ms));
	}
}

// ─────────────────────────────────────────────────────────────────
// ユーティリティ
// ─────────────────────────────────────────────────────────────────

function roundToTick(price: number, tickSize: number, dir: "up" | "down"): number {
	if (dir === "down") return Math.floor(price / tickSize) * tickSize;
	return Math.ceil(price / tickSize) * tickSize;
}
