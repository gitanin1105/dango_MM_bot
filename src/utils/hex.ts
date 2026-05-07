// ─────────────────────────────────────────────────────────────────────────
// hex 文字列 ↔ Uint8Array 変換
// LIVE クライアントが秘密鍵を hex で受け取り SDK に Uint8Array で渡すため。
// CLAUDE.md「シンプルさ」に従い Buffer 不使用で書く。
// ─────────────────────────────────────────────────────────────────────────

export function hexToBytes(hex: string): Uint8Array {
	const clean = hex.replace(/^0x/, "");
	if (clean.length % 2 !== 0) {
		throw new Error("hexToBytes: hex 文字列の長さが奇数です");
	}
	const out = new Uint8Array(clean.length / 2);
	for (let i = 0; i < out.length; i++) {
		const byte = parseInt(clean.substr(i * 2, 2), 16);
		if (Number.isNaN(byte)) {
			throw new Error(`hexToBytes: 無効な hex 文字 at offset ${i * 2}`);
		}
		out[i] = byte;
	}
	return out;
}

export function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}
