# OpenCode Go Limits

リポジトリ: <https://github.com/natu079/opencode-go-limits>

GNOME Shell のトップバー左側（Activities の隣）に、OpenCode Go の
5時間 / 週間 / 月間の使用率を表示する非公式の個人用拡張です。

## スクリーンショット

![トップバー左側](docs/panel.png)

*トップバー左側（Activities の隣）に表示*

![ポップアップメニュー](docs/menu.png)

*ポップアップメニュー（横向き棒グラフ）*

パネルのアイコンをクリックすると、本家コンソール風の横向き棒グラフで
各ウィンドウの使用率・残り・リセット日時を表示します。

## 機能

- OpenCode のターミナルマーク（symbolic SVG）をパネルに表示
- 5 分ごとに `opencode api GET /api/experimental/usage/limits` を実行
- ポップアップに横向き棒グラフを表示
  - 使用率・残り・リセット日時
  - 70% 以上で黄色、90% 以上または上限到達で赤色
- 設定メニュー
  - 更新頻度: 1分 / 5分 / 10分 / 30分
  - パネル表示: すべて / 最大値のみ
  - コンソールを開く
  - ターミナルで `opencode auth login` を実行

## 必要環境

- GNOME Shell 51
- `opencode` CLI がインストール済みで、OpenCode Go にログイン済みであること
- シェルから次が JSON を返すこと:

```bash
opencode api GET /api/experimental/usage/limits
```

## インストール

```bash
./install.sh
```

`install.sh` は以下を行います。

- 拡張ディレクトリへのシンボリックリンク作成
- `schemas/gschemas.compiled` の生成
- `org.gnome.shell enabled-extensions` への追加

Wayland では実行中の GNOME Shell に新しい拡張を読み込ませられないため、
**一度ログアウトしてログインし直してください**（Xorg なら Alt+F2 → `r`）。

## 設定

ポップアップメニューの「設定」から変更できます。設定値は GSettings
（`org.gnome.shell.extensions.opencode-go-limits`）に保存されます。

CLI から変更する場合（拡張のローカルスキーマを指定）:

```bash
SCHEMA_DIR="$HOME/.local/share/gnome-shell/extensions/opencode-go-limits/schemas"

# 更新頻度（秒）
GSETTINGS_SCHEMA_DIR="$SCHEMA_DIR" \
  gsettings set org.gnome.shell.extensions.opencode-go-limits refresh-interval 300

# パネル表示（all / highest）
GSETTINGS_SCHEMA_DIR="$SCHEMA_DIR" \
  gsettings set org.gnome.shell.extensions.opencode-go-limits panel-display highest
```

## セキュリティ / プライバシー

- API キーや認証情報の保存・読み取りは行いません。認証は既存の
  `opencode` CLI に任せています。
- 拡張自身は直接ネットワーク通信しません。ローカルの `opencode api` を
  実行し、その JSON を表示するだけです。
- ブラウザで開く URL は `https://opencode.ai` のみに制限しています。
- 外部コマンドはシェルを介さず、固定の argv で実行します。
- 設定はローカルの GSettings に保存されます。テレメトリはありません。
- 本拡張は OpenCode の公式拡張ではありません。アイコンも本拡張用に
  作成したものです。

## 公開について

GitHub では公開しています。extensions.gnome.org への投稿は、`opencode` CLI と
OpenCode Go のアカウントが必須で、レビュー時に同じ環境を用意してもらうのが
難しいため、現状は難しい可能性があります。必要ならデモモード付きの投稿用
ビルドを用意できます。

## アンインストール

```bash
gnome-extensions disable opencode-go-limits
rm ~/.local/share/gnome-shell/extensions/opencode-go-limits
```

## メモ

- 表示しているのは「使用済み」の割合です（残量ではありません）。
- リセット日時はローカルタイムゾーンで表示します。
- データ取得に失敗した場合はメニューにエラーが出ます。パネルは最後に
  取得できた値を保持します。
- コード変更は GNOME Shell の ES モジュールキャッシュの関係で、
  ログアウト → ログイン後に反映されます。
