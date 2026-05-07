// ─────────────────────────────────────────────────────────────────────────
// Dango Adaptive MM Bot 設定
// ─────────────────────────────────────────────────────────────────────────
//
// 既存01Exchange版の MarketMakerConfig をベースに、Dango DFBA環境向けに
// 以下を追加・調整した。
//
//   ─── 新規(Dango特化)───
//   * batchPeriodMs           : DFBAバッチ周期(公式 0.2-0.5秒。Tendermintブロック時間 0.5秒)
//   * spreadMult              : 薄板対応のスプレッド動的倍率
//   * maxBestSidePct          : best側に対する自分の発注上限率
//   * maxSlippageBps          : 発注時の許容スリッページ(極小、デフォ 1bps)
//   * makerFeeBps / takerFeeBps : 手数料シミュレーション用
//
//   ─── 廃止(Dango不要)───
//   * MLScorer 関連: 板が薄すぎてサンプル数が足りないため無効化
//   * 多レイヤー注文: DFBAでは1バッチ=1清算価格のため、複数層の意義が薄い
//                     → L1のみ(best近傍)に簡略化
//
//   ─── 維持(そのまま流用)───
//   * Adaptive Dynamic Spread / Trend Filter / Toxic Flow / Linear Skew
//   * 時間帯スケジュール (hourlySchedule)
//   * 在庫ベースリスク管理 (inventoryStopRatio など)
//
// ─────────────────────────────────────────────────────────────────────────

export interface ShutdownConfig {
	closePositions: boolean;
	cancelOpenOrders: boolean;
}

export interface HourlyConfig {
	spreadMult?: number;
	sizeMult?: number;
}

export interface DangoMmConfig {
	// ── マーケット ──
	symbol: string; // "BTC-PERP"

	// ── スプレッド・サイズ ──
	spreadBps: number; // 基本スプレッド
	spreadMult: number; // 動的倍率(薄板時に1.5〜2倍にする想定)
	minSpreadBps: number; // 下限(MarketRunner 起動時に手数料から自動再計算され、この値以上にクランプされる)
	maxSpreadBps: number; // 上限(これ超で停止)
	orderSizeUsd: number; // 希望サイズ(参考値、実際は動的計算で減る)

	// ── 板への配慮(Dango特化) ──
	maxBestSidePct: number; // best側サイズに対する最大比率
	maxSlippageBps: number; // 発注スリッページ上限
	minOrderSizeUsd: number; // 最小発注(取引所制約 + 自身の最小コスト)

	// ── 注文更新(DFBA対応) ──
	batchPeriodMs: number; // 想定バッチ周期
	refreshIntervalMs: number; // 注文更新間隔(batchPeriodMs × 2-5 推奨)

	// ── ポジション管理 ──
	maxPositionUsd: number; // 動的調整される(OI比例)
	maxPositionAsOiPct: number; // OIに対するポジション上限比率
	positionTimeoutMins: number;
	inventoryStopRatio: number; // 在庫上限(1.0 = max到達で新規停止)
	inventoryReduceRatio: number; // この値以上でサイズ減衰
	inventorySpreadFactor: number; // 在庫によるスプレッド拡大係数
	exitGracePeriodMins: number; // フル利益を狙う猶予時間
	exitDecayPeriodMins: number; // 利確幅を緩めていく期間
	asymmetricSizeFactor: number; // 在庫過多時の逆方向注文の縮小率 (0.0=停止, 1.0=維持)

	// ── リスク管理 ──
	stopLossUsd: number; // ハードストップ(全停止)
	softStopLossUsd: number; // ソフトストップ(新規停止・解消のみ)
	marketStopLossBps: number; // 個別ポジション逆行損切り

	// ── 手数料 ──
	// GitBook 公式仕様(https://dango-4.gitbook.io/dango-docs/trading)
	// Tier ベース(過去14日の累計 perp ボリューム):
	//   Tier 1   ($0   - $100k)  maker 0.010%  taker 0.038%
	//   Tier 2   ($100k - $1m)   maker 0.008%  taker 0.032%
	//   Tier 3   ($1m  - $10m)   maker 0.006%  taker 0.026%
	//   Tier 4   ($10m - $50m)   maker 0.004%  taker 0.020%
	//   Tier 5   ($50m - $200m)  maker 0.002%  taker 0.016%
	//   Tier 6   ($200m+)        maker 0.000%  taker 0.014%
	// 本 bot は $300 資本想定なので Tier 1 固定。Tier 動的更新は TODO。
	makerFeeBps: number;
	takerFeeBps: number;

	// ── トレンド・トキシック ──
	trendEmaPeriod: number;
	trendThresholdBps: number;
	toxicFlowThresholdPct: number;
	toxicFlowPauseMins: number;

	// ── スキュー ──
	skewStrength: number; // bps/unit
	maxSkewMult: number; // スプレッドの何倍までスキュー許容(PostOnly保護)

	// ── 時間帯 ──
	hourlySchedule: Record<number, HourlyConfig>;

	// ── 価格スムージング ──
	binanceSymbol: string;
	binanceMixAlpha: number; // Binance midの重み (0=Dangoのみ, 1=Binanceのみ)
	emaNoiseFactor: number;

	// ── シャットダウン ──
	shutdown: ShutdownConfig;

	// ── ファットフィンガーキャッチ (ワイドレイヤー) ──
	enableFatFingerCatch: boolean;
	fatFingerLayers: Array<{
		distancePct: number; // MIDからの距離 (%)
		sizeUsd: number;     // 注文サイズ (USD)
	}>;
}

/**
 * BTC-PERP 用デフォルト設定。
 * ユーザーは .env または起動時引数で個別パラメータを上書き可能。
 */
export function createDefaultBtcConfig(opts: {
	capitalUsd: number;
	leverage: number;
}): DangoMmConfig {
	const totalCapacity = opts.capitalUsd * opts.leverage;
	const reserveUsd = Math.max(20, opts.capitalUsd * 0.15);
	const maxPositionUsd = Math.floor(totalCapacity - reserveUsd);

	return {
		symbol: "BTC-PERP",

		// スプレッド: 5bps基本だがDango薄板用にminを引き上げ可能性あり
		spreadBps: 3, // ボリュームファーミング: 狭スプレッドで約定頻度を最大化
		spreadMult: 1.0,
		minSpreadBps: 4, // MarketRunner 起動時に makerFeeBps から再計算される
		maxSpreadBps: 60, // Dango薄板環境でも撤退するライン

		orderSizeUsd: 30, // 本稼働: $100×10x=$1000容量に対して適切な1注文サイズ
		maxBestSidePct: 0.8, // 0.15 → 0.8 (薄板環境で注文が 0 になるのを防ぐため大幅緩和)
		maxSlippageBps: 50, // 0.5% (Dango薄板環境用に緩和。1bpsだとスプレッドが広い時に発注できない)
		minOrderSizeUsd: 5,

		// DFBA対応: GitBook 公式情報では「0.2-0.5秒のバッチ清算」と明記。
		// Tendermintブロック時間が 0.5秒なので上限値、下限の高頻度バッチが 0.2秒。
		// refreshIntervalMs はその2-5倍を推奨(自分の発注が同一バッチで複数回処理されるのを避ける)。
		batchPeriodMs: 500, // 上限側を採用(保守側)
		refreshIntervalMs: 500, // ターボ・モード: 毎バッチ更新でボリューム最大化

		// ポジション
		maxPositionUsd,
		maxPositionAsOiPct: 0.002, // OIの0.2%まで(仕様要件: 0.05〜0.2%)
		positionTimeoutMins: 30,
		inventoryStopRatio: 0.8,
		inventoryReduceRatio: 0.5,
		inventorySpreadFactor: 5,
		exitGracePeriodMins: 5,
		exitDecayPeriodMins: 25,
		asymmetricSizeFactor: 0.2,

		// リスク (原資$100 × 10xレバレッジ)
		stopLossUsd: -5.0, // 本稼働: 原資の5%で強制停止
		softStopLossUsd: -3.0, // ハードストップ手前で新規停止
		marketStopLossBps: 70,

		// 手数料 — GitBook 公式 Tier 1 値(資本 $100 想定なので Tier 1 固定)
		makerFeeBps: 1.0, // 0.010% = 1.0bps
		takerFeeBps: 3.8, // 0.038% = 3.8bps

		// トレンド・トキシック
		trendEmaPeriod: 20,
		trendThresholdBps: 20,
		toxicFlowThresholdPct: 0.3, // 仕様より厳しめ
		toxicFlowPauseMins: 5,

		// スキュー (より強力に変更)
		skewStrength: 20.0,
		maxSkewMult: 0.9,

		// 時間帯(既存仕様完全踏襲)
		hourlySchedule: {
			0: { spreadMult: 1.05, sizeMult: 0.9 },
			1: { spreadMult: 1.05, sizeMult: 0.9 },
			2: { spreadMult: 1.05, sizeMult: 0.9 },
			3: { spreadMult: 1.05, sizeMult: 0.9 },
			4: { spreadMult: 1.05, sizeMult: 0.9 },
			5: { spreadMult: 1.05, sizeMult: 0.9 },
			6: { spreadMult: 1.0, sizeMult: 1.0 },
			7: { spreadMult: 1.0, sizeMult: 1.0 },
			8: { spreadMult: 1.0, sizeMult: 1.0 },
			9: { spreadMult: 1.0, sizeMult: 1.0 },
			10: { spreadMult: 1.0, sizeMult: 1.0 },
			11: { spreadMult: 1.0, sizeMult: 1.0 },
			12: { spreadMult: 1.0, sizeMult: 1.0 },
			13: { spreadMult: 1.0, sizeMult: 1.0 },
			14: { spreadMult: 1.0, sizeMult: 1.0 },
			15: { spreadMult: 1.05, sizeMult: 0.95 },
			16: { spreadMult: 1.05, sizeMult: 0.95 },
			17: { spreadMult: 1.1, sizeMult: 0.9 },
			18: { spreadMult: 1.1, sizeMult: 0.9 },
			19: { spreadMult: 1.1, sizeMult: 0.9 },
			20: { spreadMult: 1.05, sizeMult: 0.95 },
			21: { spreadMult: 1.0, sizeMult: 1.0 },
			22: { spreadMult: 1.05, sizeMult: 0.95 },
			23: { spreadMult: 1.05, sizeMult: 0.9 },
		},

		// Binance参照
		binanceSymbol: "btcusdt",
		binanceMixAlpha: 0.5, // 半々で混合(Dango単独だと薄板で動きすぎる)
		emaNoiseFactor: 0.3,

		shutdown: {
			closePositions: false, // 安全側: 起動者が手動で確認するまでクローズしない
			cancelOpenOrders: true,
		},

		// ファットフィンガーキャッチ (デフォルト有効)
		enableFatFingerCatch: true,
		fatFingerLayers: [
			{ distancePct: 0.03, sizeUsd: 50 },  // L1: 小さな波を高頻度キャッチ
			{ distancePct: 0.07, sizeUsd: 50 },  // L2: 中程度のヒゲキャッチ
			{ distancePct: 0.15, sizeUsd: 50 },  // L3: ファットフィンガー本命
		],
	};
}
