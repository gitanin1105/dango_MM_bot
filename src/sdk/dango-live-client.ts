// ─────────────────────────────────────────────────────────────────────────
// Dango LIVE クライアント実装 (最終安定版)
// ─────────────────────────────────────────────────────────────────────────

import { createSignerClient, graphql } from "@left-curve/dango";
import { Eip712Signer } from "./eip712-signer.js";
import { mainnet } from "@left-curve/sdk/chains";
import { log } from "../utils/logger.js";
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
import type { IDangoClient, DangoClientConfig } from "./dango-client-interface.js";

export class DangoLiveClient implements IDangoClient {
	private signerClient: ReturnType<typeof createSignerClient> | null = null;
	private signer: Eip712Signer | null = null;
	private senderAddress: string | null = null;
	private perpsContractAddress: string | null = null;

	private orderbookCallbacks = new Map<string, OrderbookCallback>();
	private fillCallback: FillCallback | null = null;
	private disconnectCallback: DisconnectCallback | null = null;

	private marketInfoCache = new Map<string, DangoMarketInfo>();
	private orderbookCache = new Map<string, OrderbookSnapshot>();
	private positionsCache = new Map<string, PerpPosition>();
	private openOrdersCache: OpenOrder[] = [];

	private symbolToPairId = new Map<string, string>([
		["BTC-PERP", "perp/btcusd"],
		["ETH-PERP", "perp/ethusd"],
		["HYPE-PERP", "perp/hypeusd"],
		["SOL-PERP", "perp/solusd"],
	]);
	private pairIdToSymbol = new Map<string, string>(
		Array.from(this.symbolToPairId.entries()).map(([k, v]) => [v, k])
	);

	private orderbookPollTimer: NodeJS.Timeout | null = null;
	private connected = false;
	private wsActive = false;

	constructor(private readonly cfg: DangoClientConfig) {}

	async connect(): Promise<void> {
		if (this.connected) return;
		this.signer = new Eip712Signer(this.cfg.privateKey);
		this.senderAddress = (this.cfg.senderAddress ?? "").toLowerCase();
		
		const transport = graphql(this.cfg.rpcUrl ?? mainnet.urls.indexer);
		
		this.signerClient = createSignerClient({
			chain: mainnet, 
			transport, 
			signer: this.signer,
			account: { index: this.cfg.subaccountIndex, address: this.senderAddress, owner: 0 } as never,
		});

		const appConfig = await this.signerClient.getAppConfig();
		this.perpsContractAddress = appConfig.addresses.perps;

		this.connected = true;
		log.info(`[DangoLiveClient] LIVE 接続完了: sender=${this.senderAddress.slice(0, 10)}...`);
		this.startOrderbookPolling();
	}

	async disconnect(): Promise<void> {
		this.connected = false;
		if (this.orderbookPollTimer) clearInterval(this.orderbookPollTimer);
	}

	isConnected(): boolean { return this.connected; }

	async getMarketInfo(symbol: string): Promise<DangoMarketInfo> {
		const pairId = this.symbolToPairId.get(symbol);
		if (!pairId || !this.signerClient) throw new Error(`Market not found: ${symbol}`);
		const param = await this.signerClient.getPerpsPairParam({ pairId });
		const info = { symbol, marketId: pairId, tickSize: parseFloat(param.tickSize), lotSize: 0.0001, minOrderSizeUsd: 5 };
		this.marketInfoCache.set(symbol, info);
		return info;
	}

	async subscribeOrderbook(symbol: string, cb: OrderbookCallback): Promise<void> {
		this.orderbookCallbacks.set(symbol, (snap) => { this.orderbookCache.set(symbol, snap); cb(snap); });
		try { await this.subscribeOrderbookWS(symbol); } catch (e) {}
	}

	private async subscribeOrderbookWS(symbol: string): Promise<void> {
		if (!this.signerClient) return;
		const pairId = this.symbolToPairId.get(symbol);
		const request = { wasm_smart: { contract: this.perpsContractAddress!, msg: { liquidity_depth: { pair_id: pairId, bucket_size: "1", limit: 10 } } } };
		this.signerClient.queryAppSubscription({
			request, interval: 1,
			next: (data: any) => {
				let resp = data?.queryApp?.response;
				if (!resp) return;
				if (typeof resp === "string") resp = JSON.parse(Buffer.from(resp, "base64").toString("utf-8"));
				const snap = liquidityDepthToSnapshot(resp.wasmSmart || resp);
				this.orderbookCache.set(symbol, snap);
				this.orderbookCallbacks.get(symbol)?.(snap);
				this.wsActive = true;
			},
			error: () => { this.wsActive = false; }
		});
	}

	private startOrderbookPolling(): void {
		this.orderbookPollTimer = setInterval(async () => {
			if (!this.signerClient || this.wsActive) return;
			for (const [symbol, pairId] of this.symbolToPairId) {
				try {
					const depth = await this.signerClient!.getPerpsLiquidityDepth({ pairId, bucketSize: "1", limit: 20 });
					const snap = liquidityDepthToSnapshot(depth);
					if (snap.bids.length > 0 && snap.asks.length > 0) {
						this.orderbookCache.set(symbol, snap);
						this.orderbookCallbacks.get(symbol)?.(snap);
					}
				} catch (e) {}
			}
		}, 500);
	}

	getOrderbookSnapshot(symbol: string): OrderbookSnapshot | null { return this.orderbookCache.get(symbol) ?? null; }
	getBBO(symbol: string): BBO | null {
		const snap = this.orderbookCache.get(symbol);
		if (!snap || snap.bids.length === 0 || snap.asks.length === 0) return null;
		return { bestBid: snap.bids[0][0], bestAsk: snap.asks[0][0], bestBidSize: snap.bids[0][1], bestAskSize: snap.asks[0][1] };
	}

	async placeOrders(reqs: PlaceOrderRequest[]): Promise<{ orderId: string }[]> {
		if (!this.signerClient || !this.senderAddress) return [];
		const res: { orderId: string }[] = [];
		for (const req of reqs) {
			try {
				const info = this.marketInfoCache.get(req.symbol);
				const decimals = info ? (info.tickSize.toString().split(".")[1]?.length || 0) : 1;
				const priceStr = req.price.toFixed(decimals);
				const sizeStr = req.side === "buy" ? req.size.toString() : `-${req.size}`;

				log.info(`[DangoLiveClient] 発注署名開始: ${req.side} @ ${priceStr}`);
				
				// インデックス待機によるハングを防ぐため、5秒のタイムアウトを設定
				const txPromise = this.signerClient.submitPerpsOrder({
					sender: this.senderAddress,
					pairId: req.marketId,
					size: sizeStr,
					kind: { limit: { limitPrice: priceStr, timeInForce: "POST" } },
					reduceOnly: req.reduceOnly ?? false
				});

				const timeoutPromise = new Promise((_, reject) => 
					setTimeout(() => reject(new Error("TIMEOUT")), 5000)
				);

				let tx: any;
				try {
					tx = await Promise.race([txPromise, timeoutPromise]);
					log.info(`[DangoLiveClient] 発注完了: ${req.side} @ ${priceStr}`);
				} catch (e: any) {
					if (e.message === "TIMEOUT") {
						log.warn(`[DangoLiveClient] 発注タイムアウト(継続します): ${req.side} @ ${priceStr}`);
						tx = { hash: `pending-${Date.now()}` };
					} else {
						throw e;
					}
				}

				const hash = (tx as any).hash || (tx as any).txHash || `tx-${Date.now()}`;
				res.push({ orderId: hash });
				await new Promise(r => setTimeout(r, 1000));
			} catch (e: any) {
				const detail = JSON.stringify(e, Object.getOwnPropertyNames(e));
				log.error(`[DangoLiveClient] 発注失敗: ${detail}`);
			}
		}
		return res;
	}

	async updateOrdersBatch(symbol: string, toPlace: PlaceOrderRequest[]): Promise<void> {
		try {
			log.info(`[DangoLiveClient] バッチキャンセル開始: ${symbol}`);
			await this.cancelAll(symbol);
			await new Promise(r => setTimeout(r, 500));
		} catch (e: any) {
			log.warn(`[DangoLiveClient] バッチキャンセル失敗: ${e.message}`);
		}
		await this.placeOrders(toPlace);
	}

	async cancelOrder(orderId: string): Promise<void> {
		if (!this.signerClient || !this.senderAddress) return;
		await this.signerClient.cancelPerpsOrder({ sender: this.senderAddress, request: { one: orderId } });
	}

	async cancelAll(symbol?: string): Promise<number> {
		if (!this.signerClient || !this.senderAddress) return 0;
		
		// SDK の all: true が viem 内部でクラッシュするため、個別キャンセルのループに切り替え
		const toCancel = symbol 
			? this.openOrdersCache.filter(o => o.symbol === symbol)
			: this.openOrdersCache;
		
		if (toCancel.length === 0) return 0;

		log.info(`[DangoLiveClient] 個別キャンセルループ開始: ${toCancel.length}件`);
		let count = 0;
		for (const order of toCancel) {
			try {
				await this.cancelOrder(order.orderId);
				count++;
				// WASM 安定化のための待機
				await new Promise(r => setTimeout(r, 500));
			} catch (e: any) {
				log.warn(`[DangoLiveClient] キャンセル失敗(ID=${order.orderId}): ${e.message}`);
			}
		}
		
		await this.refreshAccount();
		return count;
	}

	getPosition(symbol: string): PerpPosition | null {
		const pos = this.positionsCache.get(symbol);
		if (!pos) return null;
		const bbo = this.getBBO(symbol);
		if (bbo) {
			const mid = (bbo.bestBid + bbo.bestAsk) / 2;
			pos.unrealizedPnlUsd = (mid - pos.entryPrice) * pos.baseSize;
		}
		return pos;
	}

	async refreshAccount(): Promise<void> {
		if (!this.signerClient || !this.senderAddress) return;
		try {
			const state = await this.signerClient.getPerpsUserState({ user: this.senderAddress });
			this.positionsCache.clear();
			for (const [pairId, p] of Object.entries(state.positions ?? {})) {
				const symbol = this.pairIdToSymbol.get(pairId) || pairId;
				const pos = p as any;
				if (parseFloat(pos.size) === 0) continue;
				this.positionsCache.set(symbol, {
					symbol,
					baseSize: parseFloat(pos.size),
					entryPrice: parseFloat(pos.entryPrice),
					unrealizedPnlUsd: 0, // getPosition で計算
				});
			}
			const orders = await this.signerClient.getPerpsOrdersByUser({ user: this.senderAddress });
			this.openOrdersCache = Object.entries(orders ?? {}).map(([oid, o]: any) => ({
				orderId: oid, symbol: this.pairIdToSymbol.get(o.pairId) || o.pairId, marketId: o.pairId,
				side: parseFloat(o.size) > 0 ? "buy" : "sell",
				price: parseFloat(o.limitPrice), size: Math.abs(parseFloat(o.size)), remainingSize: Math.abs(parseFloat(o.size)),
			}));
			if (this.openOrdersCache.length > 0) {
				log.info(`[DangoLiveClient] オープンオーダー確認: ${this.openOrdersCache.length}件`);
			}
		} catch (e) {}
	}

	onFill(cb: FillCallback): void { this.fillCallback = cb; }
	onDisconnect(cb: DisconnectCallback): void { this.disconnectCallback = cb; }
}

function liquidityDepthToSnapshot(depth: any): OrderbookSnapshot {
	// SDK は Record<price, { notional, size }> 形式で返す場合がある
	const parseLevels = (levels: any) => {
		if (!levels) return [];
		if (Array.isArray(levels)) {
			return levels.map((l: any) => [parseFloat(l.price), parseFloat(l.amount || l.size)]);
		}
		// Record 形式の場合
		return Object.entries(levels).map(([price, info]: [string, any]) => [
			parseFloat(price),
			parseFloat(info.size || info.amount)
		]);
	};

	const bids = parseLevels(depth.bids || depth.levels?.bids);
	const asks = parseLevels(depth.asks || depth.levels?.asks);
	
	return { 
		bids: bids.sort((a, b) => b[0] - a[0]), 
		asks: asks.sort((a, b) => a[0] - b[0]), 
		timestamp: Date.now() 
	};
}
