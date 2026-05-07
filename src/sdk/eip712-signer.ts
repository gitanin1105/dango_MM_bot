// ─────────────────────────────────────────────────────────────────────────
// EIP-712 Signer: MetaMask等のEthereum Walletの秘密鍵で
// Dango の signTx / signArbitrary を実行するための Signer 実装。
//
// Dango の Webアプリ (eip1193 connector) と同じ署名フォーマットを生成し、
// PrivateKeySigner の代わりに createSignerClient に渡して使う。
//
// 【仕組み】
//   Dango の account は KeyTag = "ethereum" でキーを保存している。
//   keyHash = sha256(utf8(ethereumAddressLowerCase)).toUpperCase()
//   署名は eth_signTypedData_v4 相当の EIP-712 署名を使い、
//   credential = { standard: { keyHash, signature: { eip712: { sig, typed_data } } } }
//   という形式で返す。
// ─────────────────────────────────────────────────────────────────────────

// @ts-expect-error — SDK はユーザー実機でのみ解決される
import { createKeyHash } from "@left-curve/dango";
// @ts-expect-error
import { encodeBase64, encodeUtf8, decodeHex } from "@left-curve/sdk/encoding";

import { privateKeyToAccount } from "viem/accounts";
import { signTypedData } from "viem/accounts";

import type { Hex } from "viem";

/**
 * Ethereum Wallet の秘密鍵を使って Dango の Signer インターフェースを実装する。
 *
 * Dango の UI 内部の eip1193 connector と同じ署名フロー:
 *   1. signDoc (TypedData) を JSON.stringify して signData を作る
 *   2. viem の signTypedData で EIP-712 署名を生成
 *   3. credential を { standard: { keyHash, signature: { eip712: { sig, typed_data } } } } に整形
 */
export class Eip712Signer {
	#account: ReturnType<typeof privateKeyToAccount>;
	#ethereumAddress: string;

	constructor(privateKeyHex: string) {
		// "0x" prefix を保証
		const key = (privateKeyHex.startsWith("0x") ? privateKeyHex : `0x${privateKeyHex}`) as Hex;
		this.#account = privateKeyToAccount(key);
		this.#ethereumAddress = this.#account.address.toLowerCase();
	}

	/** Ethereum アドレスを返す（デバッグ用） */
	get address(): string {
		return this.#ethereumAddress;
	}

	/**
	 * KeyHash を返す。
	 * Dango は ethereum キーの場合: sha256(utf8(address.toLowerCase())).toUpperCase()
	 */
	async getKeyHash(): Promise<string> {
		return createKeyHash(this.#ethereumAddress);
	}

	/**
	 * トランザクション署名。
	 * signDoc は composeTxTypedData() が返す EIP-712 TypedData 形式。
	 */
	async signTx(signDoc: any) {
		const signData = JSON.stringify(signDoc);

		// viem の signTypedData を使って EIP-712 署名を生成
		const signature = await this.#account.signTypedData({
			domain: signDoc.domain,
			types: signDoc.types,
			primaryType: signDoc.primaryType,
			message: signDoc.message,
		});

		// signature は "0x..." 形式の hex string
		const sigBytes = decodeHex(signature.slice(2));
		const eip712 = {
			sig: encodeBase64(sigBytes),
			typed_data: encodeBase64(encodeUtf8(signData)),
		};

		const keyHash = await this.getKeyHash();

		return {
			credential: {
				standard: {
					keyHash,
					signature: { eip712 },
				},
			},
			signed: signDoc,
		};
	}

	/**
	 * Arbitrary メッセージ署名（セッション作成等で使用）。
	 */
	async signArbitrary(payload: any) {
		// @ts-expect-error
		const { composeArbitraryTypedData } = await import("@left-curve/dango/utils");

		const typedData = composeArbitraryTypedData(payload);
		const signData = JSON.stringify(typedData);

		const signature = await this.#account.signTypedData({
			domain: typedData.domain,
			types: typedData.types,
			primaryType: typedData.primaryType,
			message: typedData.message,
		});

		const sigBytes = decodeHex(signature.slice(2));
		const eip712 = {
			sig: encodeBase64(sigBytes),
			typed_data: encodeBase64(encodeUtf8(signData)),
		};

		const keyHash = await this.getKeyHash();

		return {
			credential: {
				standard: {
					keyHash,
					signature: { eip712 },
				},
			},
			signed: payload,
		};
	}

	/**
	 * 生バイト署名（Signer I/F 互換用）
	 */
	async signBytes(bytes: Uint8Array): Promise<Uint8Array> {
		const sig = await this.#account.signMessage({ message: { raw: bytes } });
		return decodeHex(sig.slice(2));
	}
}
