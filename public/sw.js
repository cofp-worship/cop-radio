// 홈 화면에 앱으로 추가할 수 있게 하는 최소한의 서비스 워커입니다. 방송 소리는 저장하지 않습니다.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
