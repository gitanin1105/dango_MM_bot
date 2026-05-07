// ─────────────────────────────────────────────────────────────────────────
// Binance Futures 価格フィード
// ─────────────────────────────────────────────────────────────────────────
//
// Dangoの薄板環境では「真のmid」を独自に得る必要があるため、
// 既存01Exchange版と同様に Binance bookTicker を参照する。
// EMA合成用とATR計算用に price.mid を流す。
//
// ─────────────────────────────────────────────────────────────────────────

import WebSocket from "ws";
import { log } from "../utils/logger.js";

export interface BinancePrice {
	mid: number;
	bid: number;
	ask: number;
	timestamp: number;
}

export type PriceCallback = (p: BinancePrice) => void;

export class BinancePriceFeed {
	private ws: WebSocket | null = null;
	private reconnectTimer: NodeJS.Timeout | null = null;
	private isClosing = false;
	public onPrice: PriceCallback | null = null;

	constructor(private readonly symbol: string) {} // "btcusdt"

	connect(): void {
		const url = `wss://fstream.binance.com/ws/${this.symbol.toLowerCase()}@bookTicker`;
		this.ws = new WebSocket(url);

		this.ws.on("open", () => {
			log.info(`[BinanceFeed] 接続成功: ${this.symbol}`);
		});

		this.ws.on("message", (raw) => {
			try {
				const data = JSON.parse(raw.toString());
				const bid = parseFloat(data.b);
				const ask = parseFloat(data.a);
				if (!isFinite(bid) || !isFinite(ask) || bid <= 0 || ask <= 0) return;
				const p: BinancePrice = {
					mid: (bid + ask) / 2,
					bid,
					ask,
					timestamp: Date.now(),
				};
				this.onPrice?.(p);
			} catch (e) {
				log.warn(`[BinanceFeed] パース失敗: ${e}`);
			}
		});

		this.ws.on("close", () => {
			if (this.isClosing) return;
			log.warn("[BinanceFeed] 切断 — 3秒後に再接続");
			this.reconnectTimer = setTimeout(() => this.connect(), 3000);
		});

		this.ws.on("error", (err) => {
			log.error(`[BinanceFeed] エラー: ${err.message}`);
		});
	}

	close(): void {
		this.isClosing = true;
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		this.ws?.close();
	}
}
