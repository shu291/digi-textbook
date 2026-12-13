// Firebase の設定（Firebase コンソール → プロジェクトの設定 → マイアプリ → ウェブアプリ の firebaseConfig）
// ここに入れる値は公開されても問題ない種類のもの（データは Firestore のルールで守る）。
// サービスアカウントの秘密鍵は絶対にここへ入れないこと。
// null のままなら、同期の機能は出ない（いままでどおり端末の中だけで動く）。
//
// 例:
// export const firebaseConfig = {
//   apiKey: '...', authDomain: 'xxx.firebaseapp.com', projectId: 'xxx',
//   storageBucket: 'xxx.firebasestorage.app', messagingSenderId: '...', appId: '...',
// };
export const firebaseConfig = null;
