# GCP 部署與維護

## 實際架構

```text
https://myradio-web-staging.bmhiamso1.workers.dev
  → https://proxy.myradio.com.tw/<目標 URL>
  → Cloudflare（Proxied）
  → GCP Nginx :443（Cloudflare Origin 憑證）
  → cors-anywhere 127.0.0.1:8081（PM2 cors-proxy）

http://player.myradio.com.tw
  → GCP Nginx :80（DNS only）
  → http-player :8080（PM2 hichannel-player）
```

- GCP project：`hichannel-server`
- VM：`zeabur-dev`，zone：`us-west1-a`
- 外部 IP：`34.168.48.97`
- 代理目錄：`/home/hsinhan/cors-proxy`
- 播放器目錄：`/home/hsinhan/myradio`，與代理分開管理

本文件記錄 2026-12-01 的部署。未修改播放器設定，未重啟播放器程序；不對播放器強制 HTTPS 轉址。兩個服務仍共用 VM 資源。

## PM2 與環境變數

`ecosystem.config.js` 設定：

- `HOST=127.0.0.1`
- `PORT=8081`
- `CORSANYWHERE_WHITELIST=https://myradio-web-staging.bmhiamso1.workers.dev,https://staging.myradio.com.tw,https://myradio.com.tw,https://www.myradio.com.tw`
- 單一 fork 程序、停用 watch、記憶體達 150 MB 時由 PM2 重啟（並非硬性記憶體上限）

白名單值是 Origin，不能加結尾 `/`。來源白名單不能作為身分驗證；非瀏覽器用戶端可以偽造 Origin。正式入口已加入目標端點限制與全域同時請求上限；尚未加入每位用戶的請求頻率限制。

```bash
cd /home/hsinhan/cors-proxy
pm2 start ecosystem.config.js
pm2 save
```

修改設定後：

```bash
cd /home/hsinhan/cors-proxy
pm2 restart ecosystem.config.js --update-env
pm2 save
```

不要使用 `pm2 restart all`。`pm2 save` 保存當前全部程序，因此保存前確認 `hichannel-player` 與 `cors-proxy` 都在清單中。既有 `pm2-hsinhan` systemd 服務已啟用，負責開機恢復；本次未重開主機測試。

## 從本機上傳部署（遠端不需要 Git）

在本機專案目錄打包，排除憑證、私鑰與本機依賴：

```bash
tar --exclude='.git' --exclude='node_modules' --exclude='._*' \
  --exclude='*.key' --exclude='*.pem' --exclude='*.log' \
  -czf /tmp/cors-proxy-deploy.tar.gz .
gcloud compute scp /tmp/cors-proxy-deploy.tar.gz zeabur-dev:~/ \
  --zone us-west1-a --project hichannel-server
gcloud compute ssh zeabur-dev --zone us-west1-a --project hichannel-server
```

首次部署在 VM 執行：

```bash
mkdir -p ~/cors-proxy
tar -xzf ~/cors-proxy-deploy.tar.gz -C ~/cors-proxy
cd ~/cors-proxy
npm install --omit=dev --no-audit --no-fund
pm2 start ecosystem.config.js
```

本次來源沒有 lockfile，使用 `npm install`，遠端產生的 lockfile 尚未納入 repo。未來更新應先備份原目錄，解壓到新目錄並驗證，再切換；不要直接清空正在服務的目錄。若日後納入 lockfile，改用 `npm ci --omit=dev`。

先測試 8081，通過後才啟用 Nginx：

```bash
curl -i --max-time 20 \
  -H 'Origin: https://myradio-web-staging.bmhiamso1.workers.dev' \
  http://127.0.0.1:8081/https://www.e-classical.com.tw/index.html
curl -i --max-time 20 -H 'Origin: https://unauthorized.example' \
  http://127.0.0.1:8081/https://www.e-classical.com.tw/index.html
```

預期為 200 與 403。受限制入口僅對允許來源回傳該 Origin 的 `Access-Control-Allow-Origin`；OPTIONS 也必須通過來源、目標與方法檢查。

## Cloudflare DNS 與 HTTPS

| 網域 | DNS | 代理模式 |
|---|---|---|
| proxy.myradio.com.tw | A → 34.168.48.97 | Proxied（橘雲） |
| player.myradio.com.tw | A → 34.168.48.97 | DNS only（灰雲，維持原狀） |

Cloudflare 提供瀏覽器端的 TLS；GCP 的 Origin 憑證負責 Cloudflare 到 Nginx 這段 TLS。Origin 憑證通常不受瀏覽器直接信任，proxy 應維持橘雲。

建議使用 Full (strict)。本次未讀取或修改 Cloudflare 帳號內的實際 SSL 模式；HTTPS 已經由 Cloudflare 實測成功，但不等於已確認 strict。修改全域 SSL 模式前，先檢查其他橘雲網域的回源支援狀態。

### 建立回源憑證

1. Cloudflare 選擇 `myradio.com.tw` → SSL/TLS → Origin Server → Create Certificate。
2. 選擇由 Cloudflare 產生私鑰，網域指定 `proxy.myradio.com.tw`，選擇有效期限。
3. 儲存 Origin Certificate 為 `proxy-origin.pem`、Private Key 為 `proxy-origin.key`。
4. 私鑰不要貼到對話、提交 Git 或放進一般部署包；兩個檔名已列入 `.gitignore`。
5. 本機執行 `chmod 600 proxy-origin.key`。

目前憑證 SAN 為 `proxy.myradio.com.tw`，到期時間為 **2041-11-26 16:48 UTC（台灣時間 2041-11-27 00:48）**。這是手動管理的 Origin 憑證，沒有自動續期，也尚未設定到期提醒。Cloudflare 目前不會寄送 Origin CA 到期通知，需自行記錄與監控。

本機檢查（不輸出私鑰）：

```bash
openssl x509 -in proxy-origin.pem -noout -subject -issuer -dates
openssl x509 -in proxy-origin.pem -noout -text
```

### 安裝／更新憑證

到期前建議至少預留 30 天，依相同步驟在 Cloudflare 建立新憑證，不必等到舊憑證到期。確認網域與私鑰配對後，再透過加密連線上傳：

```bash
gcloud compute scp proxy-origin.pem proxy-origin.key zeabur-dev:~/ \
  --zone us-west1-a --project hichannel-server
```

以下在 VM 執行。更新前先備份（將 `YYYYMMDD` 換成當天日期；首次安裝可略過）：

```bash
sudo install -d -m 700 /root/cors-proxy-tls-backup-YYYYMMDD
sudo cp -p /etc/nginx/ssl/cors-proxy/proxy-origin.pem /root/cors-proxy-tls-backup-YYYYMMDD/
sudo cp -p /etc/nginx/ssl/cors-proxy/proxy-origin.key /root/cors-proxy-tls-backup-YYYYMMDD/
```

安裝新憑證：

```bash
sudo install -d -m 700 /etc/nginx/ssl/cors-proxy
sudo install -m 644 ~/proxy-origin.pem /etc/nginx/ssl/cors-proxy/proxy-origin.pem
sudo install -m 600 ~/proxy-origin.key /etc/nginx/ssl/cors-proxy/proxy-origin.key
sudo nginx -t
```

只有檢查通過才執行：

```bash
sudo systemctl reload nginx
```

若檢查失敗，從備份恢復憑證與私鑰，重新執行 `nginx -t`；不要 reload 無效設定。reload 後驗證 HTTPS 與播放器 HTTP，成功後移除家目錄的上傳副本。確認新憑證運作正常後，才視需要在 Cloudflare 撤銷舊憑證。私鑰若洩漏，應立即更換並撤銷舊憑證。

檢查是否將於 30 天內到期：

```bash
sudo openssl x509 -in /etc/nginx/ssl/cors-proxy/proxy-origin.pem \
  -noout -checkend 2592000
```

exit code 0 表示未在該期間內到期；非 0 需檢查原因並安排更換。

## Nginx 實際設定

新增 `/etc/nginx/sites-available/z-cors-proxy`，並在 `sites-enabled` 建立同名符號連結：

```nginx
server {
    listen 80;
    listen 443 ssl;
    ssl_certificate /etc/nginx/ssl/cors-proxy/proxy-origin.pem;
    ssl_certificate_key /etc/nginx/ssl/cors-proxy/proxy-origin.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    server_name proxy.myradio.com.tw;

    set_real_ip_from 173.245.48.0/20;
    set_real_ip_from 103.21.244.0/22;
    set_real_ip_from 103.22.200.0/22;
    set_real_ip_from 103.31.4.0/22;
    set_real_ip_from 141.101.64.0/18;
    set_real_ip_from 108.162.192.0/18;
    set_real_ip_from 190.93.240.0/20;
    set_real_ip_from 188.114.96.0/20;
    set_real_ip_from 197.234.240.0/22;
    set_real_ip_from 198.41.128.0/17;
    set_real_ip_from 162.158.0.0/15;
    set_real_ip_from 104.16.0.0/13;
    set_real_ip_from 104.24.0.0/14;
    set_real_ip_from 172.64.0.0/13;
    set_real_ip_from 131.0.72.0/22;
    set_real_ip_from 2400:cb00::/32;
    set_real_ip_from 2606:4700::/32;
    set_real_ip_from 2803:f800::/32;
    set_real_ip_from 2405:b500::/32;
    set_real_ip_from 2405:8100::/32;
    set_real_ip_from 2a06:98c0::/29;
    set_real_ip_from 2c0f:f248::/32;
    real_ip_header CF-Connecting-IP;

    location / {
        proxy_pass http://127.0.0.1:8081;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 300s;
    }
}
```

Nginx 終止 TLS，再透過本機 HTTP 轉發，cors-anywhere 本身不需要憑證。停用 buffering，讓串流直接轉送；read timeout 是兩次讀取之間的逾時，不是串流總時長。

既有 `/etc/nginx/sites-available/myradio` 完全保留，仍由 port 80 轉發 `localhost:8080`。它使用 `server_name _`；新檔使用 `z-` 前綴，讓既有 myradio 在目前萬用字元載入順序中維持第一個 port 80 server，避免新增檔案搶走預設流量。未來新增其他 server 時需重新確認預設站台。

初次啟用：

```bash
sudo ln -s /etc/nginx/sites-available/z-cors-proxy /etc/nginx/sites-enabled/z-cors-proxy
sudo nginx -t
sudo systemctl reload nginx
```

只在 `nginx -t` 通過後 reload。沒有對播放器新增 HTTPS 轉址。

GCP 防火牆必須允許回源 443；本次測試已確認外部 Cloudflare 能連入，因此未新增防火牆規則。UFW 當時為 inactive。8081 僅綁定 loopback，不需要對外開放。

## 驗證與故障排查

```bash
pm2 list
systemctl is-enabled pm2-hsinhan
sudo nginx -t
ss -lnt
curl -i --max-time 20 \
  -H 'Origin: https://myradio-web-staging.bmhiamso1.workers.dev' \
  https://proxy.myradio.com.tw/https://www.e-classical.com.tw/index.html
curl -i --max-time 20 -H 'Origin: https://unauthorized.example' \
  https://proxy.myradio.com.tw/https://www.e-classical.com.tw/index.html
curl --max-time 10 -o /dev/null -w '%{http_code}\n' \
  http://player.myradio.com.tw/A0001
```

預期依序為 proxy 200、非白名單 403、播放器 200。部署時兩個程序皆 online，播放器 PID 維持不變。實際電台串流仍需由前端驗證。

- 521：先確認 Nginx 運行、443 監聽、防火牆以及 Cloudflare 回源模式。
- 526：檢查 Full (strict) 所用的回源憑證、網域、期限與信任鏈。
- 403：確認 Origin 完整匹配白名單（無結尾斜線）。
- 本機仍解析到 GCP，但公共 DNS 已指向 Cloudflare：可能是 DNS 快取。可用 `dig @1.1.1.1 proxy.myradio.com.tw` 比對，不應因此關閉 TLS 驗證。

Cloudflare Origin 憑證不受一般系統 CA 信任；直接測試原站時需使用對應 Origin CA 作信任驗證。不要將 `curl -k` 當成正式端到端 TLS 驗證。

## 回復／停用新服務

如需撤回代理，先停用新增站台連結，測試並 reload：

```bash
sudo unlink /etc/nginx/sites-enabled/z-cors-proxy
sudo nginx -t
sudo systemctl reload nginx
pm2 stop cors-proxy
pm2 save
```

這不會停止播放器。若要永久移除新程序，使用 `pm2 delete cors-proxy` 後再次 `pm2 save`。撤回後也應移除或調整 Cloudflare 的 proxy DNS 記錄。

既有設定備份在 `/home/hsinhan/deploy-backups/cors-proxy/`：`myradio.before` 是原播放器設定；`nginx.before-tls` 是新增 443 前的代理設定。

## 官方參考

- [cors-anywhere 設定](https://github.com/Rob--W/cors-anywhere#server)
- [Cloudflare Origin CA 建立與更新](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/)
- [Cloudflare Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/)
- [Cloudflare 521](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-521/)

## 只代理 API，串流由瀏覽器直連

2026-12-01 修正 proxy 專用 Nginx：只信任 Cloudflare 官方網段提供的 `CF-Connecting-IP`，由 real-IP 模組還原 `$remote_addr`，再以單一 `$remote_addr` 設定 `X-Forwarded-For`，不再附加 Cloudflare IP。非可信來源無法藉此標頭覆寫連線 IP。網段來自 https://www.cloudflare.com/ips-v4/ 與 https://www.cloudflare.com/ips-v6/，應定期比對更新；不新增自動更新程序。

POP GetHLS 的 API 經代理取得 token，後續 `hlsurl` 由同一用戶端直接連電台；不要在前端為這個串流的播放清單與音訊片段加上 proxy 前綴。本機驗證 API 回傳單一用戶 IP，接著直接向電台讀取 HLS 播放清單回應 200；本次未下載音訊片段，仍需瀏覽器確認 CORS、HTTPS／mixed content 與實際播放支援。若 API 與串流使用不同網路出口（例如 VPN 或 IPv4/IPv6 切換），token 仍可能失效。

本次只修改獨立 proxy 站台並 `nginx -t` 後 reload，沒有修改播放器或重啟 PM2。修改前代理設定備份為 `/home/hsinhan/deploy-backups/cors-proxy/nginx.before-realip`。以上為 2026-12-01 的歷史紀錄；2026-12-07 已在正式入口加入下述目標端點防護。

## 2026-12-07：目標 API 白名單防護

PM2 仍執行 `server.js`，但此入口改用 `lib/restricted-proxy.js`，不再以原本的通用轉發流程處理正式請求。原始 `lib/cors-anywhere.js` 作為上游函式庫保留，未修改；自行改用該函式庫啟動其他 server 不會自動取得這些限制。執行環境需 Node.js 20 以上；新入口只使用 Node 內建模組，沒有新增 npm 相依套件。

`allowed-targets.json` 是目標白名單，依 `web/lib/dynamicParser.js` 的 13 個端點建立。需同時符合 URL 協定、主機、有效 port、完整路徑、GET／POST 方法及 query 規則；沒有網域萬用字元、路徑前綴或使用者提供的任意 URL 參數。固定 query 值必須相符，`radio_id` 限 1–10 位數字；POST body 保持原前端 JSON／表單格式，這次沒有逐一限制 body 欄位值。需要變更端點時，修改 JSON、執行測試、上傳並只重啟 `cors-proxy`。

保留三個來源白名單及 Nginx 傳入的單一用戶 IP。代理不轉送 Cookie 或 Authorization；不回傳上游 Set-Cookie 或 Location，回應禁止快取。

每次向上游連線前解析 IPv4，拒絕私有、loopback、link-local、metadata 及特殊用途位址，並將驗證過的 DNS 位址固定到該連線，避免檢查後重新解析到內網。暫不連線 IPv6 上游，無 IPv4 時會拒絕。每次轉址重新比對白名單、方法與解析 IP，最多 3 次；不符合則回應 403，不將 Location 交給瀏覽器。301／302 的 POST 與 303 依一般轉址規則變成 GET，若目標僅允許 POST 就拒絕，不自動放寬。

限制值：

- 請求 body 最大 64 KiB，超過回應 413。
- 上游回應最大 2 MiB（完整暫存在記憶體，超過就中止，不持續轉送）。
- 整個請求最多 20 秒，涵蓋讀取 body、DNS、所有轉址及回應。
- 全域同時最多 32 個上游工作，超過回應 503；不是每 IP 的頻率限制。
- 非白名單 URL，包括串流 CDN／m3u8／音訊片段，一律 403；不是只用副檔名阻擋。
- `/` 首頁、缺少 Origin、白名單以外的方法與不允許的 OPTIONS 也回應 403，不能再用首頁 200 作健康檢查。

只代理小型 API／解析用 HTML。HTML 也被允許，因為古典音樂、廣播等解析器會從網頁擷取播放網址。回傳的串流網址仍由前端直接連電台，不把 CDN 加入白名單。這些限制減少任意轉送風險，但攻擊者仍可偽造 Origin 並重複呼叫允許端點；尚不提供硬性每日流量額度。

測試：

```bash
npm run test:security
```

涵蓋端點／方法、來源與預檢、URL 混淆、DNS 指向內網、連線固定、轉址逃逸／迴圈、POST body 相容、大小與逾時、全域同時請求限制。不存取外部上游；會在 loopback 啟動暫時測試 port。

部署前在 GCP 18081 獨立測試，13 個端點中舊版成功的 10 個在新版也成功；KISS 與 Pulse 的上游原本回應 403，復興廣播原本有 TLS 網域不符，新版仍拒絕無效憑證（回應 502）。不為這些既有上游錯誤放寬白名單或 TLS 驗證。本次未下載音訊。後續仍需前端逐台驗證。

例：允許 POST `http://pop.olis.com.tw:8080/pop_api/index.php/Basic/GetHLS`；GET 同一路徑、`https://example.com/`、`http://169.254.169.254/` 以及任何未列出的音訊目標均拒絕。原本測試用的 example.com 現在預期是 403。

### 本次部署備份與回復

2026-12-07 部署前版本備份：`/home/hsinhan/deploy-backups/cors-proxy/api-defense-20261207.wemcvss_`。包含原有啟動檔、package、文件與 manifest；只重啟 `cors-proxy`，沒有改 Nginx 或播放器，播放器 PID 仍是 785。28 項防護測試在本機與 GCP 均通過，公開 HTTPS 入口也確認 API 200、合法 OPTIONS 204、未允許目標與來源 403，API 仍取得單一用戶 IP。

如確認必須回到部署前版本，可在 VM 執行（這會暫時取消目標端點防護，僅用於回復故障）：

```bash
cd /home/hsinhan/cors-proxy
cp /home/hsinhan/deploy-backups/cors-proxy/api-defense-20261207.wemcvss_/server.js ./server.js
cp /home/hsinhan/deploy-backups/cors-proxy/api-defense-20261207.wemcvss_/package.json ./package.json
pm2 restart ecosystem.config.js --only cors-proxy --update-env
pm2 save
```

新模組與白名單檔案可以留在目錄，舊版入口不會載入；回復後應盡快修正並重新套用防護。

## 2026-12-07：cors-proxy 獨立使用 Node 26.14.0 LTS

Node 官方執行檔安裝在 `/home/hsinhan/.local/node-runtimes/node-v26.14.0-linux-x64`，下載後使用同一官方版本的 `SHASUMS256.txt` 校驗 SHA-256。沒有覆寫 `/usr/bin/node`，也沒有安裝 NVM。`.nvmrc` 僅提供開發時的版本提示，不代表主機已安裝 NVM。

Ubuntu 20.04 原本缺少 `libatomic.so.1`。使用 `apt-get download libatomic1` 從既有 Ubuntu 套件庫取得 `10.5.0-1ubuntu1~20.04` 套件，再以 `dpkg-deb -x` 解壓到新版 Node 的 `support-libs`。沒有執行 apt install 或升級系統套件。

PM2 的 `ecosystem.config.js` 只針對 cors-proxy 指定：

```js
interpreter: '/home/hsinhan/.local/node-runtimes/node-v26.14.0-linux-x64/bin/node',
// env 內：
LD_LIBRARY_PATH: '/home/hsinhan/.local/node-runtimes/node-v26.14.0-linux-x64/support-libs/usr/lib/x86_64-linux-gnu',
```

不要直接執行裸的新版 node 路徑而漏掉執行庫環境。手動測試：

```bash
cd /home/hsinhan/cors-proxy
env LD_LIBRARY_PATH=/home/hsinhan/.local/node-runtimes/node-v26.14.0-linux-x64/support-libs/usr/lib/x86_64-linux-gnu \
  /home/hsinhan/.local/node-runtimes/node-v26.14.0-linux-x64/bin/node --test test/restricted-proxy.test.js
```

已在 Node 26 通過 28 項測試，並在 loopback 暫時埠比較 13 個 API：原本成功的 10 個維持成功，另外 3 個既有上游錯誤未改變。切換時只重啟 cors-proxy，並 `pm2 save`。播放器、PM2 daemon 與 logrotate 仍使用原本 Node 20；這次升級不會解決它們的舊版 Node 維護問題。

後續維護需自行更新這套獨立執行檔；不會自動追蹤新版本。更新前校驗下載、測試、修改 interpreter 與對應執行庫路徑，再只重啟 cors-proxy，確認後 `pm2 save`。不要直接刪除目前 interpreter 指向的版本目錄，否則主機重開後服務會無法啟動。

### Node 版本回復

切換前 PM2 設定備份在 `/home/hsinhan/deploy-backups/cors-proxy/node26-20261207.61gkg1qs/ecosystem.config.js`。若必須暫時回到系統 Node，在目前設定將 `interpreter` 明確改成 `/usr/bin/node`，並將 `env.LD_LIBRARY_PATH` 改為空字串 `''`（不可只刪除，避免 PM2 保留舊環境值），然後：

```bash
cd /home/hsinhan/cors-proxy
pm2 restart ecosystem.config.js --only cors-proxy --update-env
pm2 save
```

確認 `pm2 describe cors-proxy` 顯示原版本，並重新驗證 API、防護及播放器。Node 20 已結束支援，回復只作短期故障處理。這次切換已驗證實際程序的 `/proc/<pid>/exe` 指向獨立 Node 26，不能只看 shell 的 `node -v`；shell 使用的 `/usr/bin/node` 仍會顯示 20.20.0。

### 正式站 www Origin

2026-12-07 確認正式頁面使用 `https://www.myradio.com.tw`。CORS Origin 會區分 www 與非 www，因此將此精確來源加入 PM2 的 CORSANYWHERE_WHITELIST，保留既有三個來源。未使用萬用字元、未放寬目標 API／方法／DNS 防護；POP JSON POST 的 OPTIONS 預檢也需使用這個相同 Origin。
