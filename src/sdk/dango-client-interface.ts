// ─────────────────────────────────────────────────────────────────────────
// IDangoClient インターフェース
// ─────────────────────────────────────────────────────────────────────────
// dango-adapter.ts(DRY-RUN)と dango-live-client.ts(LIVE)の両方が
// 実装する共通契約。MarketRunner はこのインターフェースに依存して書く。
//
// CLAUDE.md「シンプルさ最優先」に沿って、最小限のシグネチャのみ定義。
// ─────────────────────────────────────────────────────────────────────────

import type {
	BBO,
	DangoMarketInfo,
	DisconnectCallback,
	FillCallback,
	OpenOrder,
	OrderbookCallback,
	OrderbookSnapshot,
	PerpPosition,
	PlaceOrderRequest,
} from "./dango-adapter.js";

export interface DangoClientConfig {
	rpcUrl: string;
	wsUrl: string;
	chainId: string;
	privateKey: string;
	username?: string;
	subaccountIndex: number;
	dryRun: boolean;
	/**
	 * LIVE モード時に必要な Smart Account のアドレス。
	 * Dango UI > Settings から確認可能。DRY-RUN モードでは不要。
	 */
	senderAddress?: string;
}

export interface IDangoClient {
	connect(): Promise<void>;
	disconnect(): Promise<void>;
	isConnected(): boolean;

	getMarketInfo(symbol: string): Promise<DangoMarketInfo>;

	subscribeOrderbook(symbol: string, cb: OrderbookCallback): Promise<void>;
	getOrderbookSnapshot(symbol: string): OrderbookSnapshot | null;
	getBBO(symbol: string): BBO | null;

	placeOrders(reqs: PlaceOrderRequest[]): Promise<{ orderId: string }[]>;
	cancelOrder(orderId: string): Promise<void>;
	cancelAll(symbol?: string): Promise<number>;
	getOpenOrders(symbol?: string): OpenOrder[];

	getPosition(symbol: string): PerpPosition | null;
	refreshAccount(): Promise<void>;

	onFill(cb: FillCallback): void;
	onDisconnect(cb: DisconnectCallback): void;

	// テスト/運用支援
	injectOrderbook(symbol: string, snapshot: OrderbookSnapshot): void;
	injectPosition(pos: PerpPosition): void;
	injectFill(fill: Parameters<FillCallback>[0]): void;
	injectDisconnect(): void;
}
