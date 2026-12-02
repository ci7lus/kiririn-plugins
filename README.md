# kiririn-plugins

[kiririn](https://github.com/ci7lus/kiririn) で使えるプラグインです。サンプル実装もあります。

## プラグイン一覧

### example

サンプルの実装です。

[インストール (v0.2.0-)](https://ci7lus.github.io/kiririn-plugins/install.html?manifestID=io.github.ci7lus.kiririn-plugins.example)

[ダウンロード (v0.1.x)](https://github.com/ci7lus/kiririn-plugins/releases/download/202607031354/example.kppx)

### nicojk

実況コメントを表示するプラグインです。<br>
コメントソースとして[ニコニコ実況](https://jk.nicovideo.jp)、[NX-Jikkyo](https://nx-jikkyo.tsukumijima.net/)、[ニコニコ実況 過去ログ API](https://jikkyo.tsukumijima.net/)、ライブ視聴時の [5ch](https://5ch.io/) および録画再生時の [2ch（miteru）](https://miteru.digitiminimi.com/) を、レンダラーとして [niconicomments](https://xpadev-net.github.io/niconicomments/) を利用しています。

ライブ視聴時は、対応する実況板から5chの新着レスを取得し、映像とパネルに表示します。設定の「ライブ視聴時に5chの実況を取得する」は初期状態でオンです。録画では「録画再生時に2chの過去ログを取得する」を個別に設定できます。録画の過去ログを利用するにはモリタポの認証情報を入力してください。

[インストール (v0.2.0-)](https://ci7lus.github.io/kiririn-plugins/install.html?manifestID=io.github.ci7lus.kiririn-plugins.nicojk)

[ダウンロード (v0.1.x)](https://github.com/ci7lus/kiririn-plugins/releases/download/202607172043/nicojk.kppx)

## ライセンス

MIT
