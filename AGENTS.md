# Kiririn プラグインの開発ルール

## コミットとドキュメント

- コミットの件名は Conventional Commits に従い、`type(scope): 日本語の要約` とする。本文を付ける場合も日本語で書く。
- `type` は変更内容に合わせる。機能追加は `feat`、不具合修正は `fix`、文書のみの変更は `docs` を使う。
- 特定のプラグインに対する変更では、`src/plugins/` 直下のディレクトリ名を `scope` に使う（例：`feat(nicojk): コメント一覧に検索機能を追加`）。特定のプラグインに属さない変更では省略する（例：`docs: 開発ルールを整理`）。
- エージェントはコミットごとに、実際に変更に参加した共同著者の名前とメールアドレスを判断する。共同著者ごとに `git commit` の `--trailer 'Co-authored-by: 名前 <メールアドレス>'` を指定し、コミット後に表記と重複の有無を確認する。
- ドキュメントには、変更後の仕様や手順を、その文書だけで利用できる形で書く。作業の途中経過は記載しない。

## プラグインの実装

- Kiririn 固有の操作には `window.kiririn` を使う。その他の処理には標準の WebExtension API とブラウザー API を使う。[プラグイン仕様](src/vendor/Plugin.md)・[ブリッジの型定義](src/vendor/Plugin.d.ts)
- [プラグイン定義](scripts/plugins-manifest.json)の `entries` に、使用する表示領域（`overlay`、`panel`、`options`）の HTML を指定する。ビルドすると各 HTML はバンドルの直下に配置され、`dist/<プラグインID>.kppx` が生成される。
- 表示領域は `window.kiririn.getRuntimeInfo().displayAreaType` で判定する。`getRuntimeInfo().playerID` を取得できるのはオーバーレイだけ。パネルでフォーカス中のプレイヤーを追跡するには、`getFocusedPlayerID()` で初期値を取得し、`onFocusedPlayerIDChange()` で切り替えを受け取る。
- 各ページは独立して動作する。ページ間で状態を共有するには、ストレージ、`BroadcastChannel`、ブリッジのコールバックを使う。
- 保存先の指定がない限り、プラグインのデータは `browser.storage.local` に保存する。外部 API を `fetch` で呼ぶときは、プラグイン定義の `manifest.hostPermissions` に接続先を指定する。

## ローカルでの検証

- コードを変更したら、`pnpm biome check --fix`、`pnpm type`, `direnv exec . pnpm build` の順に実行する。
- GitHub Packages の認証設定はユーザーの `~/.npmrc` に置く。`.envrc` のトークンは `//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGE_TOKEN}` で参照する。
- Codex Desktop で `node` が見つからない場合は、`load_workspace_dependencies` が返す Node.js と補助コマンドのディレクトリを `PATH` の先頭に加える。`tsx` のソケット作成が `listen EPERM` で失敗した場合は、サンドボックス外での実行許可を申請し、同じビルドコマンドを再実行する。
