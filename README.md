# 香港家庭旅行

一家人一起收集景點、投票、排六天行程的網頁。目前是本機版。

## 開啟
雙擊 `start.bat`，瀏覽器會打開 http://127.0.0.1:5180 。關掉黑色視窗就停止。需要 Node 22.15 以上。

## 資料
- 行程存在 `data/trip.json`。每次啟動會另存一份當天的 `backup-日期.json`。
- 「準備」頁可以下載備份檔、從備份檔還原。

## 檔案
- `server.mjs`：存檔、即時同步、查地點／班次／匯率／天氣
- `public/logic.js`：時間推算、順路排序、分帳（測試：`npm test`）
- `public/app.js`、`style.css`：畫面
- `public/popular.js`：熱門景點清單

## 外部服務（都不用金鑰）
- 地圖與搜尋：OpenStreetMap、Nominatim
- 班次與路線：Transitous。它要求正式使用時公開原始碼、非商業用途，並附聯絡方式（`.env` 的 `APP_CONTACT`）
- 營業時間：OpenStreetMap，加入地點時自動帶入，查不到或看不懂就留白；自己填過的不會被蓋掉
- 匯率：ExchangeRate-API；天氣：香港天文台

## 上線（完整說明見 HANDOFF.md）
1. 接 Google 登入，並只允許家人的信箱。現在沒有任何驗證，所以伺服器只接受本機連線，偵測到 Cloud Run 會拒絕啟動。
2. 把 `data/trip.json` 換成 Firestore。Cloud Run 重啟後不會保留檔案。
