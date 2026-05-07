import { MarketRunner } from "../bots/mm/market-runner.js";
import { createDefaultBtcConfig } from "../bots/mm/config.js";
import { BinancePriceFeed } from "../pricing/binance.js";

// Mock Client
class MockClient {
    private position: any = null;
    public fillCallback: any = null;

    async connect() {}
    async disconnect() {}
    async refreshAccount() {}
    getPosition() { return this.position; }
    setPosition(p: any) { this.position = p; }
    getOrderbookSnapshot() {
        return {
            bids: [[78000, 1], [77990, 2]],
            asks: [[78100, 1], [78110, 2]],
            timestamp: Date.now()
        };
    }
    async cancelAll() {}
    async placeOrders(orders: any[]) {
        console.log(`   [Orders] ${orders.map(o => `${o.side} ${o.size.toFixed(4)}@${o.price} ${o.reduceOnly ? "(Close)" : ""}`).join(', ')}`);
    }
    onFill(cb: any) { this.fillCallback = cb; }
    onDisconnect() {}
    async subscribeOrderbook() {}
    async getMarketInfo() { return { symbol: "BTC-PERP", tickSize: 0.1, lotSize: 0.0001, marketId: "btc" }; }
}

async function simulate() {
    console.log("=== MM Optimization Logic Simulation ===\n");

    const config = createDefaultBtcConfig({ capitalUsd: 200, leverage: 10 });
    config.spreadBps = 10; // わかりやすく10bps(約78ドル)
    config.skewStrength = 20.0;
    config.exitGracePeriodMins = 5;
    config.exitDecayPeriodMins = 25;
    config.asymmetricSizeFactor = 0.2;

    const mockClient = new MockClient() as any;
    const mockFeed = { onPrice: null } as any;
    const market = { symbol: "BTC-PERP", tickSize: 0.1, lotSize: 0.0001, marketId: "btc" } as any;

    const runner = new MarketRunner(market, mockClient, mockFeed, config);
    (runner as any).lastBinanceMid = 78050; // Mid = 78050
    (runner as any).lastBinanceMidTime = Date.now();
    (runner as any).smoothedMid = 78050;

    // ─── テスト1: 在庫なし (Normal) ───
    console.log("Scenario 1: No Position (Inventory 0%)");
    mockClient.setPosition(null);
    await (runner as any).quoteCycle();

    // ─── テスト2: 大量在庫 (Short 75%) ───
    console.log("\nScenario 2: Heavy Short Position ($1500 / $2000)");
    const entryPrice = 78000;
    const size = 1500 / entryPrice; // 0.0192 BTC short
    mockClient.setPosition({ baseSize: -size, entryPrice, unrealizedPnlUsd: -1.0 });

    console.log(" > T=0m (Grace Period)");
    (runner as any).positionEntryTime = Date.now();
    await (runner as any).quoteCycle();

    console.log(" > T=15m (Decay Active)");
    (runner as any).positionEntryTime = Date.now() - 15 * 60_000;
    await (runner as any).quoteCycle();

    console.log(" > T=30m (Max Decay - Fee Protection Active)");
    (runner as any).positionEntryTime = Date.now() - 35 * 60_000;
    await (runner as any).quoteCycle();

    console.log("\nSimulation Finished.");
}

simulate().catch(console.error);
