// ショートのページ(/shorts/...)を開いたら YouTube のホームに置き換える
const isShorts = (path) => path === '/shorts' || path.startsWith('/shorts/');

function leaveShorts() {
  if (isShorts(location.pathname)) location.replace('/');
}

leaveShorts(); // URL を直接開いたとき
// YouTube はページを読み直さずに画面を切り替えるので、切り替えのたびに確認する
document.addEventListener('yt-navigate-start', leaveShorts);
document.addEventListener('yt-navigate-finish', leaveShorts);
window.addEventListener('popstate', leaveShorts);
