// ─────────────────────────────────────────────────────────────────────────
// Dango SDK アダプタ層
// ─────────────────────────────────────────────────────────────────────────
//
// 【設計理由】
// 2026-04-29時点での実調査結果:
//   - @left-curve/dango SDK は npm 未公開
//   - GitHub リポジトリは "All rights reserved / No license granted" の
//     プロプライエタリライセンス → 法的に商用利用不可
//   - Dango の公開 REST/WS API ドキュメントは未公開
//   - Perp 機能は 2025-05 時点で WIP PR、2026-04 にライブ報道あるも
//     パブリック API 仕様は流動的
//
// 結論: 公開情報だけで実発注ロジックを実装するのは不可能。
// CLAUDE.md「不明点を隠さない / 推測による実装は行わない」に従い、
// 本アダプタは「DRY-RUN モード」(発注を実行せずログのみ)を既定とし、
// ライブモードに切り替えるには明示的に DANGO_LIVE_MODE=1 + 実装済みの
// 内部実装が必要になる構造とする。
//
// 【利用方法】
// 1. dryRun=true で起動 → 価格購読・状態管理・サイズ計算は動く。
//    placeOrders/cancel は「実行されたフリ」をするのではなく、何も発行しない。
// 2. SDK 仕様確定後、本ファイル内の TODO(SDK) 箇所を実装すれば、
//    DANGO_LIVE_MODE=1 を渡すだけでライブ稼働できる。
//
// ─────────────────────────────────────────────────────────────────────────

import { log } from "../utils/logger.js";

// ─── 型定義 ───

export interface DangoMarketInfo {
	/** "BTC-PERP" など。アダプタの内部キャッシュは全て symbol でキーを統一する */
	symbol: string;
	/** Dango内部のマーケット識別子(数値orハッシュ。SDK仕様確定後に決定) */
	marketId: string;
	/** 価格の最小刻み(例: 0.1 USD)*/
	tickSize: number;
	/** サイズの最小刻み(例: 0.0001 BTC)*/
	lotSize: number;
	/** 最小注文サイズ(USD換算) */
	minOrderSizeUsd: number;
}

export interface BBO {
	bestBid: number;
	bestAsk: number;
	bestBidSize: number; // Base token単位
	bestAskSize: number;
}

export interface OrderbookSnapshot {
	bids: [number, number][]; // [price, size] の配列、降順
	asks: [number, number][]; // [price, size] の配列、昇順
	timestamp: number;
}

export interface PerpPosition {
	symbol: string;
	/** signed: 正=ロング、負=ショート、0=フラット */
	baseSize: number;
	entryPrice: number;
	unrealizedPnlUsd: number;
}

export interface FillEvent {
	orderId: string;
	symbol: string;
	side: "buy" | "sell";
	size: number;
	price: number;
	/** 実際に約定した役割。DFBAでは結果として決まる */
	feeRole: "maker" | "taker";
	timestamp: number;
}

export type Side = "buy" | "sell";

/**
 * 注文の Time-In-Force 指定。
 * [推測] DFBAではPostOnlyの意味が連続CLOBと異なる可能性があるため、
 * SDKがそれを直接サポートしないなら "Limit + 内側に置かない" 方法でMaker担保する。
 */
export type Tif = "GTC" | "IOC" | "PostOnly";

export interface PlaceOrderRequest {
	/** 内部識別子。アダプタは symbol で逆引きしてマーケット情報(tickSize等)を取得する */
	marketId: string;
	/** "BTC-PERP" など。アダプタは marketId と symbol の両方を受け取る */
	symbol: string;
	side: Side;
	price: number; // 指値
	size: number; // Base token単位
	tif: Tif;
	reduceOnly?: boolean;
	clientOrderId?: string;
}

export interface OpenOrder {
	orderId: string;
	symbol: string;
	marketId: string;
	side: Side;
	price: number;
	size: number;
	remainingSize: number;
	clientOrderId?: string;
}

// ─── コールバック ───
export type OrderbookCallback = (snapshot: OrderbookSnapshot) => void;
export type FillCallback = (fill: FillEvent) => void;
export type DisconnectCallback = () => void;

// ─────────────────────────────────────────────────────────────────────────
// アダプタ本体
// ─────────────────────────────────────────────────────────────────────────

export interface DangoClientConfig {
	rpcUrl: string;
	wsUrl: string;
	chainId: string;
	privateKey: string;
	username?: string;
	subaccountIndex: number;
	/**
	 * ライブモード。true で実発注を試みる(SDK 実装済みの場合のみ動作)。
	 * false (既定) では発注ログを出すだけで実 RPC 呼び出しはしない。
	 *
	 * 2026-04-29 時点では SDK の正式ライセンス・公開 API が未確定のため、
	 * dryRun=false で起動すると connect() で例外を投げて停止する。
	 */
	dryRun: boolean;
	/**
	 * LIVE モード時に必要な Smart Account のアドレス(DRY-RUN では未使用)。
	 */
	senderAddress?: string;
}

export class DangoClient {
	private connected = false;
	private orderbookCallbacks = new Map<string, OrderbookCallback>(); // key=symbol
	private fillCallback: FillCallback | null = null;
	private disconnectCallback: DisconnectCallback | null = null;

	// 内部状態キャッシュ — すべて symbol をキーに統一する
	private marketInfoCache = new Map<string, DangoMarketInfo>();
	private orderbookCache = new Map<string, OrderbookSnapshot>();
	private positionsCache = new Map<string, PerpPosition>();
	private openOrdersCache: OpenOrder[] = [];

	constructor(private readonly cfg: DangoClientConfig) {}

	async connect(): Promise<void> {
		if (this.connected) return;

		if (!this.cfg.dryRun) {
			// LIVE モード:
			// このクラスは DRY-RUN 専用。LIVE は dango-live-client.ts の
			// DangoLiveClient が処理する。cli/mm.ts で適切に切り替えるため、
			// ここまで来た時点で何らかの設計ミス。
			throw new Error(
				"[DangoClient] LIVE モードでは DangoLiveClient を使ってください。\n" +
					"  cli/mm.ts が dryRun フラグを正しく読んでいるか確認してください。",
			);
		}

		log.warn(
			"[DangoClient] DRY-RUN モードで起動します。発注は実行されません(ログ出力のみ)。",
		);
		log.info(
			`[DangoClient] config: rpc=${this.cfg.rpcUrl} ws=${this.cfg.wsUrl} chain=${this.cfg.chainId} subaccount=${this.cfg.subaccountIndex}`,
		);

		this.connected = true;
	}

	async disconnect(): Promise<void> {
		this.connected = false;
		log.info("[DangoClient] 切断します");
		// TODO(SDK): WebSocketと内部リソースを解放
	}

	isConnected(): boolean {
		return this.connected;
	}

	// ─── マーケット情報取得 ───

	/**
	 * BTC-PERP などのマーケットメタ情報を取得し、内部キャッシュに保存。
	 * tickSize/lotSize/minOrderSizeUsd は注文サイズ計算で必須。
	 */
	async getMarketInfo(symbol: string): Promise<DangoMarketInfo> {
		// TODO(SDK): GET /api/v1/markets/{symbol} 相当。
		// SDK確定までは BTC-PERP / ETH-PERP の暫定値をハードコード。
		// [推測] tickSize=0.1USD, lotSize=0.00001BTC, minOrder=$5
		// 実際の値は dango.exchange のUI または API レスポンスで確認すること。
		let info: DangoMarketInfo;
		if (symbol === "BTC-PERP") {
			info = {
				symbol: "BTC-PERP",
				marketId: "btc-perp", // [推測]
				tickSize: 0.1,
				lotSize: 0.00001,
				minOrderSizeUsd: 5,
			};
		} else if (symbol === "ETH-PERP") {
			info = {
				symbol: "ETH-PERP",
				marketId: "eth-perp",
				tickSize: 0.01,
				lotSize: 0.0001,
				minOrderSizeUsd: 5,
			};
		} else {
			throw new Error(`未対応のシンボル: ${symbol}`);
		}
		this.marketInfoCache.set(symbol, info);
		return info;
	}

	// ─── Orderbook 購読 ───

	/**
	 * Orderbookの差分更新をWebSocket経由で購読。
	 * キーは symbol で統一。コールバックは getOrderbookSnapshot のキャッシュ更新も兼ねる。
	 */
	async subscribeOrderbook(symbol: string, cb: OrderbookCallback): Promise<void> {
		// 内部キャッシュ更新 + 外部コールバック呼び出しの両方を行うラッパーを保存
		this.orderbookCallbacks.set(symbol, (snapshot) => {
			this.orderbookCache.set(symbol, snapshot);
			cb(snapshot);
		});
		// TODO(SDK): wsClient.subscribe({ method: "orderbook", params: { symbol } })
		log.info(`[DangoClient] Orderbook購読開始: ${symbol}`);
	}

	getOrderbookSnapshot(symbol: string): OrderbookSnapshot | null {
		return this.orderbookCache.get(symbol) ?? null;
	}

	getBBO(symbol: string): BBO | null {
		const snap = this.orderbookCache.get(symbol);
		if (!snap || snap.bids.length === 0 || snap.asks.length === 0) return null;
		return {
			bestBid: snap.bids[0][0],
			bestAsk: snap.asks[0][0],
			bestBidSize: snap.bids[0][1],
			bestAskSize: snap.asks[0][1],
		};
	}

	// ─── 注文発行 ───

	/**
	 * 複数注文をアトミックに発行。
	 * DangoはCosmosベースのため、複数MsgExecuteを1Txにまとめられるはず[推測]。
	 *
	 * 重要: PostOnlyの扱い
	 * - DFBAでは「Maker order」は意図ベース。SDKがpostOnlyフラグを持つなら使う。
	 * - 持たない場合: bidは bestAsk - tickSize 以下、askは bestBid + tickSize 以上に必ず置く。
	 *
	 * dryRun=true のときは何も発行せず、ログだけ出して空配列を返す。
	 */
	async placeOrders(reqs: PlaceOrderRequest[]): Promise<{ orderId: string }[]> {
		if (reqs.length === 0) return [];

		// Maker担保: bidならbestAsk未満、askならbestBidより上、にprice をクランプ
		// (SDKがPostOnlyフラグを直接サポートしない場合の保険)
		const safeReqs = reqs.map((r) => this.enforceMakerPlacement(r));

		if (this.cfg.dryRun) {
			log.info(
				`[DangoClient][DRY-RUN] ${safeReqs.length}件の注文を発行する予定: ` +
					safeReqs.map((r) => `${r.side}@${r.price}×${r.size}`).join(", "),
			);
			// dryRun では openOrdersCache に積まない(キャンセル対象を作らない)。
			return [];
		}

		// TODO(SDK): wallet.signAndBroadcast([msgPlaceOrder × N])
		throw new Error(
			"[DangoClient] placeOrders DRY-RUN 専用クラスです。LIVE は DangoLiveClient を使ってください。",
		);
	}

	/**
	 * Maker担保のための価格クランプ。
	 * DFBAでも「明らかにcrossする位置」は基本的にtakerになるため、最低限の保険。
	 */
	private enforceMakerPlacement(req: PlaceOrderRequest): PlaceOrderRequest {
		const bbo = this.getBBO(req.symbol);
		const market = this.marketInfoCache.get(req.symbol);
		// マーケット情報が無い段階ではクランプ不能 → そのまま通す(致命ではない)。
		if (!bbo || !market) return req;

		const tickSize = market.tickSize;

		if (req.side === "buy" && req.price >= bbo.bestAsk) {
			const clamped = bbo.bestAsk - tickSize;
			log.warn(
				`[DangoClient] PostOnly保険: buy ${req.price} → ${clamped} (bestAsk=${bbo.bestAsk})`,
			);
			return { ...req, price: clamped };
		}
		if (req.side === "sell" && req.price <= bbo.bestBid) {
			const clamped = bbo.bestBid + tickSize;
			log.warn(
				`[DangoClient] PostOnly保険: sell ${req.price} → ${clamped} (bestBid=${bbo.bestBid})`,
			);
			return { ...req, price: clamped };
		}
		return req;
	}

	// ─── 注文キャンセル ───

	async cancelOrder(orderId: string): Promise<void> {
		if (this.cfg.dryRun) {
			this.openOrdersCache = this.openOrdersCache.filter((o) => o.orderId !== orderId);
			log.debug(`[DangoClient][DRY-RUN] cancel: ${orderId}`);
			return;
		}
		// TODO(SDK): msgCancelOrder
		throw new Error(
			"[DangoClient] cancelOrder DRY-RUN 専用クラスです。LIVE は DangoLiveClient を使ってください。",
		);
	}

	async cancelAll(symbol?: string): Promise<number> {
		const targets = symbol
			? this.openOrdersCache.filter((o) => o.symbol === symbol)
			: this.openOrdersCache.slice();
		if (targets.length === 0) return 0;

		if (this.cfg.dryRun) {
			this.openOrdersCache = symbol
				? this.openOrdersCache.filter((o) => o.symbol !== symbol)
				: [];
			log.info(
				`[DangoClient][DRY-RUN] ${targets.length}件キャンセル完了 (symbol=${symbol ?? "all"})`,
			);
			return targets.length;
		}

		// TODO(SDK): SDKがbulk cancel APIを持つなら使う。なければ並列でキャンセル。
		throw new Error(
			"[DangoClient] cancelAll DRY-RUN 専用クラスです。LIVE は DangoLiveClient を使ってください。",
		);
	}

	getOpenOrders(symbol?: string): OpenOrder[] {
		return symbol
			? this.openOrdersCache.filter((o) => o.symbol === symbol)
			: this.openOrdersCache.slice();
	}

	// ─── ポジション ───

	getPosition(symbol: string): PerpPosition | null {
		return this.positionsCache.get(symbol) ?? null;
	}

	/**
	 * ユーザーの口座情報(ポジション・注文・残高)を最新化。
	 * SDKの fetchInfo / refreshAccount に相当。
	 */
	async refreshAccount(): Promise<void> {
		if (this.cfg.dryRun) {
			// DRY-RUN ではポジションは常に空。
			return;
		}
		// TODO(SDK): GET /api/v1/account 相当。SDK仕様確定後に実装。
		throw new Error(
			"[DangoClient] refreshAccount DRY-RUN 専用クラスです。LIVE は DangoLiveClient を使ってください。",
		);
	}

	// ─── 約定イベント購読 ───

	onFill(cb: FillCallback): void {
		this.fillCallback = cb;
	}

	onDisconnect(cb: DisconnectCallback): void {
		this.disconnectCallback = cb;
	}

	// ─── テスト・運用支援用注入 API ───

	/**
	 * Orderbookスナップショットを外部から注入する。
	 * 用途:
	 *   - 単体テストで決定的に板情報を流し込む
	 *   - 将来的に WebSocket 受信ロジックがここを呼ぶ
	 * 本番では WS 購読が自動的にこのメソッドを呼んで orderbookCache を更新する。
	 */
	injectOrderbook(symbol: string, snapshot: OrderbookSnapshot): void {
		const cb = this.orderbookCallbacks.get(symbol);
		if (cb) cb(snapshot);
		else this.orderbookCache.set(symbol, snapshot); // 購読前でもキャッシュは更新
	}

	/** テスト用: ポジションを直接注入 */
	injectPosition(pos: PerpPosition): void {
		this.positionsCache.set(pos.symbol, pos);
	}

	/** テスト用: 約定イベントを発火 */
	injectFill(fill: FillEvent): void {
		this.fillCallback?.(fill);
	}

	/** テスト用: 切断イベントを発火 */
	injectDisconnect(): void {
		this.disconnectCallback?.();
	}
}
