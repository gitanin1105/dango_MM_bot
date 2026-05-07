import { randomBytes, createCipheriv, createDecipheriv, createHash } from "crypto";
import * as readline from "readline";

const ALGORITHM = "aes-256-gcm";

export function encrypt(text: string, password: string): string {
	const key = createHash("sha256").update(password).digest();
	const iv = randomBytes(12);
	const cipher = createCipheriv(ALGORITHM, key, iv);
	let encrypted = cipher.update(text, "utf8", "hex");
	encrypted += cipher.final("hex");
	const authTag = cipher.getAuthTag().toString("hex");
	
	return `${iv.toString("hex")}:${authTag}:${encrypted}`;
}

export function decrypt(encryptedData: string, password: string): string {
	const key = createHash("sha256").update(password).digest();
	
	const parts = encryptedData.split(":");
	if (parts.length !== 3) throw new Error("Invalid encrypted format");
	
	const iv = Buffer.from(parts[0], "hex");
	const authTag = Buffer.from(parts[1], "hex");
	const encryptedText = parts[2];
	
	const decipher = createDecipheriv(ALGORITHM, key, iv);
	decipher.setAuthTag(authTag);
	
	let decrypted = decipher.update(encryptedText, "hex", "utf8");
	decrypted += decipher.final("utf8");
	
	return decrypted;
}

// CLI usage
if (process.argv[1] && process.argv[1].endsWith("encrypt.ts")) {
	const rl = readline.createInterface({
		input: process.stdin,
		output: process.stdout
	});

	console.log("==================================================");
	console.log("🔐 Dango 秘密鍵 暗号化セットアップツール");
	console.log("==================================================\n");

	rl.question("1️⃣  あなたの秘密鍵（平文）を貼り付けてEnterを押してください:\n> ", (privateKey) => {
		if (!privateKey.trim()) {
			console.error("❌ エラー: 秘密鍵が入力されていません。");
			process.exit(1);
		}

		rl.question("\n2️⃣  この秘密鍵をロックするための【パスワード】を決めて入力してください\n（※今後botを起動するたびにこのパスワードを聞かれます）:\n> ", (password) => {
			if (!password) {
				console.error("❌ エラー: パスワードは空にできません。");
				process.exit(1);
			}
			
			try {
				const encrypted = encrypt(privateKey.trim(), password);
				
				// .env ファイルを自動更新する
				const fs = require("fs");
				const path = require("path");
				const envPath = path.resolve(process.cwd(), ".env");
				
				let envContent = "";
				if (fs.existsSync(envPath)) {
					envContent = fs.readFileSync(envPath, "utf-8");
				}

				// 古い平文キーをコメントアウトまたは削除
				envContent = envContent.replace(/^DANGO_PRIVATE_KEY=.*$/m, "# DANGO_PRIVATE_KEY= (暗号化されたため削除済み)");
				
				// すでに暗号化キーがあれば置換、なければ末尾に追加
				if (/^DANGO_PRIVATE_KEY_ENCRYPTED=/m.test(envContent)) {
					envContent = envContent.replace(/^DANGO_PRIVATE_KEY_ENCRYPTED=.*$/m, `DANGO_PRIVATE_KEY_ENCRYPTED=${encrypted}`);
				} else {
					envContent += `\n# 暗号化された秘密鍵\nDANGO_PRIVATE_KEY_ENCRYPTED=${encrypted}\n`;
				}

				fs.writeFileSync(envPath, envContent);

				console.log("\n==================================================");
				console.log("✅ 暗号化が完了しました！");
				console.log("✅ .env ファイルを自動的に更新し、安全な状態にしました。");
				console.log("==================================================");
				console.log("\n今後は bot を起動（npm run mm:btc）した際に、先ほど決めたパスワードを入力するだけでOKです！");
			} catch (err) {
				console.error("\n❌ 暗号化処理に失敗しました:", err);
			}
			
			rl.close();
		});
	});
}
