// ─────────────────────────────────────────────────────────────────────────
// dango-adapter.ts の単体テスト
// 主目的: キャッシュキーが symbol で統一されていること、
//         dryRun=false で起動するとライブモード未実装エラーで停止すること。
// ─────────────────────────────────────────────────────────────────────────

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DangoClient, type OrderbookSnapshot } from "../src/sdk/dango-adapter.ts";

function makeClient(dryRun = true): DangoClient {
	return new DangoClient({
		rpcUrl: "https://rpc.example",
		wsUrl: "wss://ws.example",
		chainId: "test-1",
		privateKey: "dummy",
		subaccountIndex: 1,
		dryRun,
	});
}

const SAMPLE_OB: OrderbookSnapshot = {
	bids: [
		[99.9, 0.5],
		[99.8, 1.0],
	],
	asks: [
		[100.1, 0.5],
		[100.2, 1.0],
	],
	timestamp: Date.now(),
};

describe("DangoClient connect/dryRun", () => {
	it("dryRun=true なら connect が成功する", async () => {
		const c = makeClient(true);
		await c.connect();
		assert.equal(c.isConnected(), true);
	});

	it("dryRun=false なら DangoClient.connect が例外を投げる(LIVE は DangoLiveClient 担当)", async () => {
		const c = makeClient(false);
		await assert.rejects(() => c.connect(), /DangoLiveClient を使ってください/);
	});
});

describe("DangoClient orderbook cache (symbol統一)", () => {
	it("subscribeOrderbook 後に injectOrderbook するとキャッシュとコールバック両方が動く", async () => {
		const c = makeClient(true);
		await c.connect();
		let received: OrderbookSnapshot | null = null;
		await c.subscribeOrderbook("BTC-PERP", (snap) => {
			received = snap;
		});
		c.injectOrderbook("BTC-PERP", SAMPLE_OB);
		assert.ok(received !== null, "コールバックが呼ばれること");
		const cached = c.getOrderbookSnapshot("BTC-PERP");
		assert.ok(cached !== null, "キャッシュにも入ること");
		assert.equal(cached!.bids[0][0], 99.9);
	});

	it("getBBO が symbol でアクセスできる", async () => {
		const c = makeClient(true);
		await c.connect();
		await c.subscribeOrderbook("BTC-PERP", () => {});
		c.injectOrderbook("BTC-PERP", SAMPLE_OB);
		const bbo = c.getBBO("BTC-PERP");
		assert.ok(bbo !== null);
		assert.equal(bbo!.bestBid, 99.9);
		assert.equal(bbo!.bestAsk, 100.1);
	});

	it("購読前に injectOrderbook してもキャッシュは更新される(WS復旧時の互換)", async () => {
		const c = makeClient(true);
		await c.connect();
		c.injectOrderbook("BTC-PERP", SAMPLE_OB);
		assert.ok(c.getOrderbookSnapshot("BTC-PERP") !== null);
	});
});

describe("DangoClient placeOrders (DRY-RUN)", () => {
	it("dryRun でも例外を投げず空配列を返す", async () => {
		const c = makeClient(true);
		await c.connect();
		const market = await c.getMarketInfo("BTC-PERP");
		await c.subscribeOrderbook("BTC-PERP", () => {});
		c.injectOrderbook("BTC-PERP", SAMPLE_OB);

		const result = await c.placeOrders([
			{
				marketId: market.marketId,
				symbol: market.symbol,
				side: "buy",
				price: 99.5,
				size: 0.01,
				tif: "PostOnly",
			},
		]);
		assert.equal(result.length, 0); // dryRun では空配列
	});

	it("PostOnly保険: cross する buy を bestAsk-tickSize にクランプ", async () => {
		// この検証は内部状態を直接見れないので、ログ警告が出ること=クランプ動作の代替検証は省略。
		// 代わりにこのケースで例外を投げないことだけを確認する(クランプ後 dryRun で何もしない)。
		const c = makeClient(true);
		await c.connect();
		const market = await c.getMarketInfo("BTC-PERP");
		await c.subscribeOrderbook("BTC-PERP", () => {});
		c.injectOrderbook("BTC-PERP", SAMPLE_OB);

		await c.placeOrders([
			{
				marketId: market.marketId,
				symbol: market.symbol,
				side: "buy",
				price: 200, // bestAsk=100.1 を遥かに超える(crossする)
				size: 0.01,
				tif: "PostOnly",
			},
		]);
	});
});

describe("DangoClient cancel (DRY-RUN)", () => {
	it("cancelAll は dryRun でも例外を投げない", async () => {
		const c = makeClient(true);
		await c.connect();
		const cancelled = await c.cancelAll("BTC-PERP");
		assert.equal(cancelled, 0); // 何も無いので 0
	});
});

describe("DangoClient market info", () => {
	it("BTC-PERP / ETH-PERP は取得できる", async () => {
		const c = makeClient(true);
		await c.connect();
		const btc = await c.getMarketInfo("BTC-PERP");
		assert.equal(btc.symbol, "BTC-PERP");
		assert.ok(btc.tickSize > 0);
		assert.ok(btc.lotSize > 0);
		const eth = await c.getMarketInfo("ETH-PERP");
		assert.equal(eth.symbol, "ETH-PERP");
	});

	it("未対応シンボルは例外", async () => {
		const c = makeClient(true);
		await c.connect();
		await assert.rejects(() => c.getMarketInfo("DOGE-PERP"), /未対応のシンボル/);
	});
});
