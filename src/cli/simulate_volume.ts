import { MarketRunner } from "../bots/mm/market-runner.js";
import { VolumeRunner } from "../bots/mm/volume-runner.js";
import { createDefaultBtcConfig } from "../bots/mm/config.js";

// ─── Mock ───

class MockExchange {
    public position: any = null;
    public orders: any[] = [];
    public fills: any[] = [];
    public currentMid = 100000;
    public tickSize = 0.5;
    public lotSize = 0.0001;
    public imbalance = 0; // -1.0 〜 +1.0

    async refreshAccount() {}
    getPosition(symbol: string) { return this.position; }
    
    // インバランスを反映したオーダーブック
    getOrderbookSnapshot(symbol: string) {
        const baseSize = 10;
        // インバランスに応じて板の厚みを変える
        const bidSize = baseSize * (1 + this.imbalance);
        const askSize = baseSize * (1 - this.imbalance);
        
        return {
            bids: [[this.currentMid - 0.5, bidSize], [this.currentMid - 1.0, bidSize * 1.5]],
            asks: [[this.currentMid + 0.5, askSize], [this.currentMid + 1.0, askSize * 1.5]],
            timestamp: Date.now()
        };
    }
    
    async cancelAll() { this.orders = []; }
    async placeOrders(orders: any[]) { this.orders.push(...orders); }
    onFill(cb: any) { this.fillCb = cb; }
    private fillCb: any = null;

    async getMarketInfo() { 
        return { symbol: "BTC-PERP", tickSize: this.tickSize, lotSize: this.lotSize, marketId: "btc" }; 
    }
    
    updatePrice(newMid: number) {
        this.currentMid = newMid;
        const remaining: any[] = [];
        for (const o of this.orders) {
            let filled = false;
            if (o.side === "buy" && newMid <= o.price) filled = true;
            if (o.side === "sell" && newMid >= o.price) filled = true;

            if (filled) {
                const fill = { symbol: o.symbol, side: o.side, price: o.price, size: o.size, feeRole: "maker" as const };
                this.fills.push(fill);
                this.updatePosition(fill);
                if (this.fillCb) this.fillCb(fill);
            } else {
                remaining.push(o);
            }
        }
        this.orders = remaining;
    }

    private updatePosition(fill: any) {
        if (!this.position) this.position = { baseSize: 0, entryPrice: 0, unrealizedPnlUsd: 0 };
        const oldSize = this.position.baseSize;
        const change = fill.side === "buy" ? fill.size : -fill.size;
        const newSize = oldSize + change;
        if (oldSize === 0) {
            this.position.entryPrice = fill.price;
        } else if (newSize !== 0 && Math.sign(oldSize) === Math.sign(change)) {
            this.position.entryPrice = (Math.abs(oldSize) * this.position.entryPrice + fill.size * fill.price) / Math.abs(newSize);
        }
        this.position.baseSize = newSize;
        this.position.unrealizedPnlUsd = (this.currentMid - this.position.entryPrice) * this.position.baseSize;
    }
}

async function runBacktest(RunnerClass: any, name: string, steps = 300) {
    const config = createDefaultBtcConfig({ capitalUsd: 1000, leverage: 10 });
    config.refreshIntervalMs = 0;
    config.spreadBps = 5;
    config.orderSizeUsd = 200;

    const exchange = new MockExchange();
    const market = await exchange.getMarketInfo();
    const feed = { onPrice: null } as any;
    const runner = new RunnerClass(market, exchange as any, feed, config);
    (runner as any).isRunning = true;

    let price = 100000;
    let trend = 0;

    for (let i = 0; i < steps; i++) {
        // トレンドとインバランスを同期させる (インバランスが先行指標になるように)
        trend = 0.7 * trend + 0.3 * (Math.random() - 0.5);
        exchange.imbalance = trend * 5; // 板に偏りを作る
        if (exchange.imbalance > 1) exchange.imbalance = 1;
        if (exchange.imbalance < -1) exchange.imbalance = -1;

        // 価格更新 (インバランスの方向に動きやすくする)
        price *= (1 + (trend * 0.001) + (Math.random() - 0.5) * 0.0005);
        
        await (runner as any).quoteCycle();
        exchange.updatePrice(price);
    }

    const totalVol = exchange.fills.reduce((s, f) => s + f.price * f.size, 0);
    const pnl = (exchange.position?.unrealizedPnlUsd ?? 0);
    const fees = totalVol * 0.0001; // 1bps
    
    console.log(`\nResult [${name}]:`);
    console.log(`  Total Volume: $${totalVol.toFixed(0)}`);
    console.log(`  Fills count : ${exchange.fills.length}`);
    console.log(`  Net PnL (inc fees): $${(pnl - fees).toFixed(2)}`);
    
    return { totalVol, pnl: pnl - fees, fills: exchange.fills.length };
}

async function main() {
    console.log("=== Smart-Alpha MM Comparison Backtest ===");
    
    const marketResults = await runBacktest(MarketRunner, "MarketRunner (Standard)", 500);
    const volumeResults = await runBacktest(VolumeRunner, "VolumeRunner (Smart-Alpha)", 500);

    console.log("\n=== Summary Comparison ===");
    console.log(`Volume Diff: ${((volumeResults.totalVol / marketResults.totalVol - 1) * 100).toFixed(1)}%`);
    console.log(`Net PnL Diff: $${(volumeResults.pnl - marketResults.pnl).toFixed(2)}`);
}

main().catch(console.error);
