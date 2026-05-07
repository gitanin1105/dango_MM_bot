// ─────────────────────────────────────────────────────────────────────────
// 簡易ロガー
// 既存の01Exchange版から踏襲。ログレベルとボリューム記録を扱う。
// CLAUDE.md 「シンプルさ最優先」に従い winston 等は使わない。
// ─────────────────────────────────────────────────────────────────────────

import fs from "node:fs";
import path from "node:path";

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
	debug: 0,
	info: 1,
	warn: 2,
	error: 3,
};

const currentLevel: LogLevel = (process.env.MM_LOG_LEVEL as LogLevel) || "info";

// ─── 取引ボリューム記録(Dangoポイント予測用) ───
// CSV追記方式。1行 = 1 fill。ファイルが大きくなったらユーザー側でlogrotateに任せる。
const VOLUME_LOG_DIR = path.resolve("logs");
const VOLUME_LOG_FILE = path.join(VOLUME_LOG_DIR, "volume.csv");

function ensureLogDir(): void {
	if (!fs.existsSync(VOLUME_LOG_DIR)) {
		fs.mkdirSync(VOLUME_LOG_DIR, { recursive: true });
	}
	if (!fs.existsSync(VOLUME_LOG_FILE)) {
		fs.writeFileSync(VOLUME_LOG_FILE, "ts_iso,symbol,side,size,price,notional_usd,fee_role\n");
	}
}

function shouldLog(level: LogLevel): boolean {
	return LEVEL_ORDER[level] >= LEVEL_ORDER[currentLevel];
}

function fmt(level: LogLevel, args: unknown[]): string {
	const ts = new Date().toISOString();
	const msg = args
		.map((a) => {
			if (typeof a === "string") return a;
			if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
			return JSON.stringify(a);
		})
		.join(" ");
	return `${ts} [${level.toUpperCase()}] ${msg}`;
}

export const log = {
	debug: (...args: unknown[]) => {
		if (shouldLog("debug")) console.log(fmt("debug", args));
	},
	info: (...args: unknown[]) => {
		if (shouldLog("info")) console.log(fmt("info", args));
	},
	warn: (...args: unknown[]) => {
		if (shouldLog("warn")) console.warn(fmt("warn", args));
	},
	error: (...args: unknown[]) => {
		if (shouldLog("error")) console.error(fmt("error", args));
	},

	/**
	 * 約定ボリュームを記録する。Dangoポイント予測やレポート出力に使用。
	 * @param feeRole "maker" | "taker" — 実際にどちらで約定したか
	 */
	recordVolume(params: {
		symbol: string;
		side: "buy" | "sell";
		size: number;
		price: number;
		feeRole: "maker" | "taker";
	}): void {
		ensureLogDir();
		const notional = params.size * params.price;
		const line = [
			new Date().toISOString(),
			params.symbol,
			params.side,
			params.size,
			params.price,
			notional.toFixed(4),
			params.feeRole,
		].join(",");
		fs.appendFileSync(VOLUME_LOG_FILE, line + "\n");
	},
};
