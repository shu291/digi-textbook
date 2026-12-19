// Firebase（Google ログイン + Firestore）との接続。設定が無ければ何もしない。
// SDK は同期を使うときだけ gstatic から読み込む（アプリ本体を軽く保つ）。
import { firebaseConfig } from './firebase-config.js';

const V = '11.10.0';
const BASE = `https://www.gstatic.com/firebasejs/${V}/`;
let sdkPromise = null;
let sdkReady = null; // 読み込みが終わったら入る。ログインボタンで「押した直後に同期的に」使うため

export const cloudConfigured = () => !!(firebaseConfig && firebaseConfig.apiKey && firebaseConfig.projectId);

function load() {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      const [app, auth, fs] = await Promise.all([
        import(BASE + 'firebase-app.js'),
        import(BASE + 'firebase-auth.js'),
        import(BASE + 'firebase-firestore.js'),
      ]);
      const fapp = app.initializeApp(firebaseConfig);
      const a = auth.getAuth(fapp);
      // 社内LANやプロキシ越しでも動くように、必要なら自動で long-polling に切り替える
      const db = fs.initializeFirestore(fapp, { experimentalAutoDetectLongPolling: true });
      return (sdkReady = { auth, fs, a, db });
    })().catch(e => { sdkPromise = null; throw e; });
  }
  return sdkPromise;
}

// 設定画面を開いた時点で先に読み込んでおく（ログインボタンを押した瞬間に待たされないように）
export function preloadCloud() { if (cloudConfigured()) load().catch(() => {}); }

// ログイン状態が決まるのを待って、ユーザー（なければ null）を返す
export async function waitUser() {
  const s = await load();
  await s.a.authStateReady();
  return s.a.currentUser;
}

// 注意: iPhone は「ボタンを押した直後」にしかポップアップを開かせない。
// 読み込み済みなら await を挟まずにそのまま開く（preloadCloud で先に読んでおく）。
export async function signIn() {
  const s = sdkReady || await load();
  const provider = new s.auth.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    await s.auth.signInWithPopup(s.a, provider);
  } catch (e) {
    if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') {
      await s.auth.signInWithRedirect(s.a, provider); // ページが離れる。戻ってきたら waitUser で復元される
      return;
    }
    if (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') return;
    throw e;
  }
}

export async function signOut() {
  const s = await load();
  await s.auth.signOut(s.a);
}

// 同期ロジック(sync.js)に渡す保存先。データは users/{uid}/books/{key} の下だけに置く
export async function makeBackend() {
  const s = await load();
  const user = await waitUser();
  if (!user) throw new Error('ログインしていません');
  const { fs, db } = s;
  const books = fs.collection(db, 'users', user.uid, 'books');
  const strokes = key => fs.collection(db, 'users', user.uid, 'books', key, 'strokes');
  const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  return {
    async listBooks() {
      const snap = await fs.getDocs(books);
      return new Map(snap.docs.map(d => [d.id, d.data()]));
    },
    async setBook(key, data) {
      const d = clean(data);
      // mergeFields: 渡した項目は丸ごと置き換える（strokeAt の古い項目が残らないように）
      await fs.setDoc(fs.doc(books, key), d, { mergeFields: Object.keys(d) });
    },
    async getStroke(key, pageNo) {
      const snap = await fs.getDoc(fs.doc(strokes(key), String(pageNo)));
      return snap.exists() ? snap.data() : null;
    },
    async setStroke(key, pageNo, { list, updatedAt }) {
      await fs.setDoc(fs.doc(strokes(key), String(pageNo)), { pageNo, list, updatedAt });
    },
    async getMiss(key, id) {
      const snap = await fs.getDoc(fs.doc(fs.collection(db, 'users', user.uid, 'books', key, 'miss'), id));
      return snap.exists() ? snap.data() : null;
    },
    async setMiss(key, id, data) {
      await fs.setDoc(fs.doc(fs.collection(db, 'users', user.uid, 'books', key, 'miss'), id), clean(data));
    },
    async deleteStrokes(key) {
      const snap = await fs.getDocs(strokes(key));
      await Promise.all(snap.docs.map(d => fs.deleteDoc(d.ref)));
    },
  };
}
