// ─────────────────────────────────────────────────────────────────────────
// CLI: Dango MM Bot エントリーポイント
//
// 使い方:
//   pnpm install
//   cp .env.example .env
//   # .env を編集して秘密鍵を設定
//   pnpm run mm:btc
//
// 重要:
//   2026-04-29 時点で @left-curve/dango SDK は npm 未公開かつライセンス未確定です。
//   そのため本コマンドは既定で DRY-RUN モード で起動し、発注は実行されません。
//   ライブ稼働するには、(1) sdk/dango-adapter.ts の TODO(SDK) 箇所を実装し、
//   (2) DANGO_LIVE_MODE=1 を設定する必要があります。
//
// Ctrl+C で安全に停止します(PostOnly指値のみ残し、成行決済はしません)。
// ─────────────────────────────────────────────────────────────────────────

import { config as loadEnv } from "dotenv";
import { DangoClient } from "../sdk/dango-adapter.js";
import type { IDangoClient } from "../sdk/dango-client-interface.js";
import { BinancePriceFeed } from "../pricing/binance.js";
import { MarketRunner } from "../bots/mm/market-runner.js";
import { VolumeRunner } from "../bots/mm/volume-runner.js";
import { createDefaultBtcConfig, type DangoMmConfig } from "../bots/mm/config.js";
import { log } from "../utils/logger.js";
import * as readline from "readline";
import { decrypt } from "./encrypt.js";

loadEnv();

async function main(): Promise<void> {
	const symbol = (process.argv[2] ?? process.env.MM_SYMBOL ?? "BTC").toUpperCase();
	if (symbol !== "BTC") {
		// 現状のデフォルト設定はBTC専用。ETH/SOL/HYPEを追加する際は config.ts に新関数を作る。
		log.error(`未対応シンボル: ${symbol}(現在は BTC のみ)`);
		process.exit(1);
	}

	const capitalUsd = parseFloat(process.env.MM_BASE_CAPITAL_USD ?? "50");
	const leverage = parseFloat(process.env.MM_LEVERAGE ?? "2");

	const baseConfig = createDefaultBtcConfig({ capitalUsd, leverage });
	const config: DangoMmConfig = {
		...baseConfig,
		spreadBps: parseFloat(process.env.MM_SPREAD_BPS ?? String(baseConfig.spreadBps)),
		refreshIntervalMs: parseInt(
			process.env.MM_REFRESH_INTERVAL_MS ?? String(baseConfig.refreshIntervalMs),
			10,
		),
	};

	// LIVE モード判定: DANGO_LIVE_MODE=1 のときのみ LIVE。それ以外は安全側で DRY-RUN。
	const dryRun = process.env.DANGO_LIVE_MODE !== "1";

	log.info(`=== Dango MM Bot 起動 ===`);
	log.info(`Mode: ${dryRun ? "DRY-RUN (発注は実行されません)" : "LIVE"}`);
	log.info(`Symbol: ${config.symbol}`);
	log.info(`Capital: $${capitalUsd}, Leverage: ${leverage}x`);
	log.info(`Max Position: $${config.maxPositionUsd}`);
	log.info(`Spread: base=${config.spreadBps}bps, range=[${config.minSpreadBps}, ${config.maxSpreadBps}]`);
	log.info(`Refresh: ${config.refreshIntervalMs}ms (batch period ≈ ${config.batchPeriodMs}ms)`);
	log.info(`Fees(assumed): maker=${config.makerFeeBps}bps, taker=${config.takerFeeBps}bps`);

	// LIVE モードでのみ秘密鍵チェック。DRY-RUN では未設定でも起動可能。
	let privateKey = process.env.DANGO_PRIVATE_KEY ?? "";
	const encryptedKey = process.env.DANGO_PRIVATE_KEY_ENCRYPTED ?? "";

	if (!dryRun) {
		if (!privateKey && !encryptedKey) {
			log.error("DANGO_PRIVATE_KEY または DANGO_PRIVATE_KEY_ENCRYPTED が未設定です(LIVE モード時は必須)");
			process.exit(1);
		}

		if (encryptedKey && !privateKey) {
			const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
			const password = await new Promise<string>((resolve) => {
				rl.question("🔒 秘密鍵の復号パスワードを入力してください (DANGO_PRIVATE_KEY_ENCRYPTED): ", (pwd) => {
					rl.close();
					resolve(pwd);
				});
			});
			try {
				privateKey = decrypt(encryptedKey, password);
				log.info("✅ 秘密鍵の復号に成功しました。");
			} catch (err) {
				log.error("❌ パスワードが間違っているか、暗号化データが不正です。");
				process.exit(1);
			}
		}
	}

	// Dangoクライアント初期化(dryRun に応じて DRY-RUN / LIVE を切替)
	const clientConfig = {
		rpcUrl: process.env.DANGO_RPC_URL ?? "https://api-mainnet.dango.zone",
		wsUrl: process.env.DANGO_WS_URL ?? "wss://api-mainnet.dango.zone/ws",
		chainId: process.env.DANGO_CHAIN_ID ?? "dango-1",
		privateKey,
		username: process.env.DANGO_USERNAME,
		subaccountIndex: parseInt(process.env.DANGO_SUBACCOUNT_INDEX ?? "1", 10),
		senderAddress: process.env.DANGO_SENDER_ADDRESS,
		dryRun,
	};

	let client: IDangoClient;
	if (dryRun) {
		client = new DangoClient(clientConfig);
	} else {
		// LIVE: SDK 実装を dynamic import(SDK 不在環境でも DRY-RUN は動く構造)
		try {
			const { DangoLiveClient } = await import("../sdk/dango-live-client.js");
			client = new DangoLiveClient(clientConfig);
		} catch (err) {
			if (err instanceof Error && /Cannot find package '@left-curve/.test(err.message)) {
				log.error(
					"LIVE モード起動失敗: @left-curve/dango SDK がインストールされていません。\n" +
						"  下記いずれかの方法で SDK を取得してください:\n" +
						"    1. monorepo を clone してビルド:\n" +
						"       git clone https://github.com/left-curve/left-curve.git ../left-curve\n" +
						"       cd ../left-curve && pnpm install && NODE_OPTIONS='--max-old-space-size=8192' pnpm build:sdk\n" +
						"    2. dango-mm-bot/package.json の dependencies に local link を追加:\n" +
						'       "@left-curve/dango": "link:../left-curve/sdk/typescript/dango"\n' +
						'       "@left-curve/sdk":   "link:../left-curve/sdk/typescript/grug"\n' +
						"    3. pnpm install を再実行\n" +
						"  詳細は README.md「LIVE モードへの差し替え手順」を参照",
				);
				process.exit(1);
			}
			throw err;
		}
	}

	await client.connect();
	const marketInfo = await client.getMarketInfo("BTC-PERP");

	// Binance参照feed
	const binanceFeed = new BinancePriceFeed(config.binanceSymbol);
	binanceFeed.connect();

	// Orderbook購読(キーは symbol で統一)
	// 内部でキャッシュ更新も行うので、外側コールバックは空でよい
	await client.subscribeOrderbook(marketInfo.symbol, () => {});

	// MarketRunner または VolumeRunner の選択
	const useVolumeRunner = process.env.DANGO_VOLUME_MODE === "1";
	const runner = useVolumeRunner
		? new VolumeRunner(marketInfo, client, binanceFeed, config)
		: new MarketRunner(marketInfo, client, binanceFeed, config);

	if (useVolumeRunner) {
		log.info("Runner: VolumeRunner (Optimized for Volume/Profit)");
	} else {
		log.info("Runner: MarketRunner (Standard Adaptive)");
	}

	// Graceful shutdown(SIGINT/SIGTERM でも、ハードストップ自然終了でも同じ片付けを通す)
	let shuttingDown = false;
	const shutdown = async (reason: string) => {
		if (shuttingDown) return;
		shuttingDown = true;
		log.warn(`\n[shutdown:${reason}] 安全に停止します`);
		await runner.stop();
		binanceFeed.close();
		await client.disconnect();
	};

	process.on("SIGINT", () => {
		void shutdown("SIGINT").then(() => process.exit(0));
	});
	process.on("SIGTERM", () => {
		void shutdown("SIGTERM").then(() => process.exit(0));
	});

	// 開始 — runner.start() はメインループ。終了したら自然な片付けを通す。
	await runner.start();
	await shutdown(runner.hasHardStopped() ? "HARD_STOP" : "natural");
	process.exit(runner.hasHardStopped() ? 1 : 0);
}

main().catch((err) => {
	log.error("起動失敗:", err);
	process.exit(1);
});
