// Firebase の設定（Firebase コンソール → プロジェクトの設定 → マイアプリ → ウェブアプリ の firebaseConfig）
// ここに入れる値は公開されても問題ない種類のもの（データは Firestore のルールで守る）。
// サービスアカウントの秘密鍵は絶対にここへ入れないこと。
// null にすると、同期の機能は出ない（いままでどおり端末の中だけで動く）。
//
// 例:
// export const firebaseConfig = {
//   apiKey: '...', authDomain: 'xxx.firebaseapp.com', projectId: 'xxx',
//   storageBucket: 'xxx.firebasestorage.app', messagingSenderId: '...', appId: '...',
// };
export const firebaseConfig = {
  apiKey: 'AIzaSyBHyyUr8vRYiygSD7N-uzUR6A2hKfdq8lc',
  authDomain: 'study-60e2d.firebaseapp.com',
  projectId: 'study-60e2d',
  storageBucket: 'study-60e2d.firebasestorage.app',
  messagingSenderId: '46776868107',
  appId: '1:46776868107:web:cde6390b3b34419b7d560e',
};
