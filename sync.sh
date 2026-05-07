#!/bin/bash
# GitHub自動同期スクリプト

set -e  # エラー時即座に終了

cd "$(dirname "$0")"

# コミットメッセージ引数チェック
if [ -z "$1" ]; then
    echo "エラー: コミットメッセージが必要です"
    echo "使用例: ./sync.sh 'feat: 新機能追加'"
    exit 1
fi

# 仕様書・修正履歴の存在確認
echo "📋 ドキュメント確認中..."
if [ ! -f "仕様・設定.md" ]; then
    echo "⚠️  警告: 仕様・設定.md が見つかりません"
fi
if [ ! -f "修正履歴.md" ]; then
    echo "⚠️  警告: 修正履歴.md が見つかりません"
fi

# 型チェック
echo "🔍 型チェック中..."
if command -v tsc &> /dev/null; then
    tsc --noEmit -p . || {
        echo "❌ 型チェック失敗"
        exit 1
    }
    echo "✅ 型チェック通過"
else
    echo "⚠️  tsc が見つかりません。型チェックをスキップします"
fi

# テスト実行
echo "🧪 テスト実行中..."
if command -v node &> /dev/null; then
    node --experimental-strip-types --test tests/*.test.ts || {
        echo "❌ テスト失敗"
        exit 1
    }
    echo "✅ テスト通過"
else
    echo "⚠️  node が見つかりません。テストをスキップします"
fi

# Git操作
echo "📦 変更をステージング..."
git add -A

echo "💾 コミット中..."
git commit -m "$1"

echo "🚀 GitHub にプッシュ中..."
git push origin main

echo ""
echo "✅ GitHub反映完了!"
echo "   URL: https://github.com/YOUR_GITHUB_USERNAME/dango_MM"
