# Fork: đa profile trình duyệt

> Số dòng trong tài liệu này đo trên cây làm việc sau T13a/T13b (so với commit `Init`). Khi số dòng lệch, tin vào `grep -rn "Fork addition: browser profiles" packages extensions`.

Viết tắt: `P/` = `packages/browser/bridge-browser/`, `E/` = `extensions/dsh-browser/`.

## 1. Mục đích

dsh-browser (plugin) mở Chromium theo từng profile, mỗi profile có listener bridge riêng trên `127.0.0.1:<port>`. dsh-extension trong browser đó tự định danh bằng `POST /ext/profile/resolve` trên webServer chính, nhận URL bridge của profile, rồi nối WebSocket tới đó. Chỉ hỗ trợ luồng tự động (browser do dsh-browser mở). Browser người dùng tự mở: chưa triển khai (test để `it.todo`).

## 2. Biến môi trường

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `DSH_BROWSER_PROFILES` | (trống) | `off` → đúng hành vi upstream. JSON inline (bắt đầu `[` hoặc `{`) hoặc đường dẫn file catalog. Trống → `<dsh-home>/browser-profiles.json` → `<dsh-home>/browserprofile/browser-profiles.json` (tạo mới với profile `default` có `userDataDir` là `<dsh-home>/browserprofile/default`, flag `wx`) |
| `DSH_BROWSER_PROFILE_PORTS` | `61000-64999` | Dải port listener profile, dạng `a-b` |
| `DSH_BROWSER_KILL_EXTERNAL` | (trống) | `1` cho phép kill process ngoài đang giữ profile, CHỈ dùng khi harness không có service `sandboxPolicy` hoặc lời gọi tool không có agent |
| `DSH_BROWSER_EXTENSION_IDS` | (trống) | Id extension bổ sung được phép (phân tách dấu phẩy, mỗi id `[a-p]{32}`). Id mặc định tính từ `realpath(DSH_BROWSER_EXTENSION_DIR)` |
| `DSH_BROWSER_TRUSTED_HOSTS` | (trống) | Authority được phép trong Host khi gọi `/ext/profile/resolve` ngoài loopback, LUÔN kèm token hợp lệ. Không áp cho `/ext/bridge` (Host domain trên `/ext/bridge` giữ fence upstream). Đặt giống `--trusted-host` của `dsh web` |
| `DSH_BROWSER_AUTHORIZED_HOSTS` | (trống) | Host được phép xử lý CAPTCHA/JS challenge (section guidance) |
| `DSH_BROWSER_BIN`, `DSH_BROWSER_EXTENSION_DIR` | như launch-tool | Dùng lại từ `P/src/launch-tool.ts:27-28` (khai báo), `:99-100` (đọc env) |

Gốc mọi đường dẫn `<dsh-home>` (mặc định `~/.dsh`) do `dshHomePath` của package `@deepseek-ai/dsh-home-paths` quyết định. Fork không tự đọc biến home.

Profile `default` nằm ở `<dsh-home>/browserprofile/default`, không trỏ vào `~/.config/chromium`. Catalog cũ có `default` trỏ vào `~/.config/chromium` cần chạy `node scripts/migrate-profile-catalog.mjs` (mặc định dry-run, thêm `--apply` để ghi). Script CHỈ viết lại entry `default` trong catalog. Script không đọc, không chép, không xoá dữ liệu trong `~/.config/chromium`, và không tạo thư mục profile.

### Template profile (PLAN.md D9)

- dsh-browser giữ đúng MỘT template trắng ở `<dsh-home>/browserprofile/_template`. Template là file thật nằm trong repo tại `packages/browser/bridge-browser/profile-template/` (`Default/Preferences` bật developer mode, chặn trang chào và first-run; `First Run` rỗng) và KHÔNG được sinh bằng code. Runtime chép nguyên byte các file này vào `_template`, kèm `.template-meta.json` (đường dẫn tuyệt đối của dsh-extension, version manifest và `sourceHash` sha256 của các file nguồn). Thư mục nguồn nằm trong `files` của package.json nên đi cùng bản đóng gói. Template không có cookie, phiên, lịch sử hay cache, và không bao giờ được launch.
- Template được dựng lại tự động khi version dsh-extension đổi, đường dẫn extension đổi, `sourceHash` đổi (sửa file trong repo là `_template` được làm mới ở lần dùng kế tiếp), hoặc template có file lạ. Thiếu hoặc không đọc được file nguồn thì báo lỗi `template-invalid` và không để lại `_template` dở dang.
- Muốn đổi cấu hình mặc định của profile mới: sửa file trong `profile-template/`, không sửa code. Profile đã tồn tại không bị đổi.
- MỌI thư mục profile mới, kể cả `default`, được tạo bằng cách chép từ template: `browser_create_profile` tạo ngay (không mở browser), `browser_launch` tạo khi `userDataDir` chưa tồn tại (ví dụ `default` lần đầu hoặc sau migrate). dsh-browser KHÔNG BAO GIỜ chép từ profile `default`, từ profile khác hay từ `~/.config/chromium`.
- `_template` là tên dành riêng, không dùng được làm tên profile. `userDataDir` đã tồn tại (catalog tự viết) được dùng nguyên, không chép gì.
- dsh-extension được nạp bằng `--load-extension=<đường dẫn tuyệt đối>` ở mọi lần launch.

`DSH_BROWSER_PROFILE` (launch-tool, `P/src/launch-tool.ts:29`, `:101`) chỉ có tác dụng khi `DSH_BROWSER_PROFILES=off`.

### Tên và avatar Chromium theo profile

- Mỗi `--user-data-dir` là một bản Chromium riêng nên mặc định đều hiện "Your Chromium" cùng avatar generic, không phân biệt được Bob với Alice. `P/src/profile-identity.ts` đặt tên hiển thị (đúng tên trong catalog, ví dụ `bob`) và avatar tính từ băm FNV-1a của tên (chỉ số 0-25, không bao giờ 26 là avatar generic), nên mỗi profile giữ một icon ổn định.
- Profile mới (`browser_create_profile`, hoặc `browser_launch` khi thư mục chưa có): sau khi chép từ template, ghi `profile.{name,avatar_index,using_default_name,using_default_avatar}` vào `Default/Preferences` của thư mục MỚI. Chromium tự dựng `Local State` từ đó. File trong `_template` và trong repo không bị sửa.
- Profile đã chạy (ví dụ bob, alice có sẵn): trước mỗi lần launch, nếu không có browser nào giữ profile (SingletonLock không sống và dsh không sở hữu process), sửa `Local State` `profile.info_cache.<profileDirectory hoặc Default>` và `Preferences` cho khớp. Chỉ thay tên khi `is_using_default_name` chưa là `false`, chỉ thay avatar khi `is_using_default_avatar` chưa là `false` và avatar hiện là generic 26 hoặc đúng avatar của dsh. Tên hoặc avatar người dùng tự đổi trong Chromium không bị ghi đè.
- Ghi theo kiểu đọc, gộp, ghi nguyên tử, giữ mọi key khác. JSON không đọc được thì bỏ qua và ghi một dòng log; lỗi ghi cũng chỉ log, không chặn launch. Phải làm lúc Chromium chưa chạy, nếu không Chromium ghi đè khi thoát.
- Cờ `--class=dsh-<tên>` được thêm vào cả hai pha launch (browser và panel) để mỗi profile là một mục taskbar riêng (WM_CLASS). Spike xác nhận cờ này đổi class mà không ảnh hưởng singleton của user-data-dir.
- Không làm: màu theme. Spike cho thấy chỉ áp dụng một phần và không ổn định trên thư mục đã chạy, nên bỏ.
- Lần launch đầu của thư mục mới còn hiện chip "Sign in to Chromium?" cạnh avatar, lần thứ hai biến mất. Đây là hành vi của Chromium.

## 3. Hợp đồng REST `POST /ext/profile/resolve`

- Vị trí: webServer chính của dsh-harness (mặc định `http://127.0.0.1:3080`, hoặc origin http(s) suy ra từ `bridgeUrl` của extension: `ws→http`, `wss→https`).
- Route đăng ký `kind: 'exact'` (không khớp `/ext/profile/resolve/<gì đó>`).
- Header: `Origin: chrome-extension://<id>`, `Content-Type: application/json`, `X-Dsh-Bridge-Token: <token>`. Token chỉ bỏ được khi đủ bốn điều kiện: remote loopback, Host loopback (`127.0.0.1`, `localhost`, `[::1]`), Origin hợp lệ, KHÔNG có header chuyển tiếp (`Forwarded`, `Via`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP`). Host trusted luôn bắt buộc token.
- Request: `{ "protocolVersion": 1, "installId": "<uuid>", "profileHint": "<name>", "extensionId": "<id>", "extensionVersion": "<x.y.z>" }`. Body ≤ 4096 byte.
- Response 200: `{ "protocolVersion": 1, "profile": { "id", "name", "userDataDir", "profileDirectory"?, "description", "useFor"? }, "bridge": { "port", "url": "ws://127.0.0.1:<port>/ext/bridge" }, "active", "launchedByDsh" }`.
- Lỗi: body `{ "protocolVersion": 1, "error": { "code", "message" } }`.

| Status | code | Khi nào |
|---|---|---|
| 204 | – | OPTIONS với Origin hợp lệ |
| 400 | bad-request | body quá lớn, JSON hỏng, sai schema |
| 401 | unauthorized | Origin/Host/token sai, `extensionId` khác Origin |
| 404 | unknown-profile | `profileHint` không có trong catalog |
| 405 | method-not-allowed | method khác POST/OPTIONS |
| 409 | locked-external | profile đang bị process ngoài (không do dsh mở) giữ |
| 503 | port-unavailable | không cấp/bind được port |

Resolve chỉ mở listener và gắn `installId` với profile (tối đa 256 binding, dành cho luồng tự mở sau này). Không spawn, không kill, không đổi profile active. Browser dsh đang mở dở (pending) hoặc đã mở (owned) không bị trả 409.

Phía extension: hint profile chỉ lấy từ URL panel hiện tại (`?profile=`), giữ trong bộ nhớ service worker, KHÔNG lưu `chrome.storage`. Chỉ chấp nhận `bridge.url` qua `isLoopbackBridgeUrl` (`P/src/protocol.ts:361`). Lỗi mạng, timeout, 503 được thử lại tối đa 2 lần cách 500 ms. Hết lượt, hoặc 400/401/404/409, hoặc URL không loopback → quay về bridge chính, panel hiện cảnh báo ở topbar.

## 4. CORS

- Áp CHÍNH XÁC cho `/ext/bridge` (upgrade, GET) và `/ext/profile/resolve` (POST, OPTIONS). Mọi route khác không đổi.
- Origin phải bằng (`===`) một `chrome-extension://<id>` trong allowlist. Không wildcard, không `Access-Control-Allow-Credentials`.
- Header trả: `Access-Control-Allow-Origin: <origin>`, `Vary: Origin`. Preflight thêm `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: content-type, x-dsh-bridge-token`, `Access-Control-Max-Age: 600`.
- Vai trò thật của header CORS: phục vụ ngữ cảnh chịu CORS (trang thường, công cụ). Fetch từ service worker của dsh-extension có `host_permissions: ["<all_urls>"]` (`E/manifest.json:21-23`) nên KHÔNG chịu CORS, WebSocket cũng không có CORS. Đường đi của SW chỉ bị chặn bởi CSP `connect-src` (`E/manifest.json:52-54`) và fence phía server. dsh-extension chỉ gọi `127.0.0.1`, nên fork KHÔNG sửa CSP. Runtime đích là dsh-harness build từ source; trên bản này, lỗi domain được hiểu là fence chặn Origin `chrome-extension://`, và allowlist đúng 2 endpoint là cách sửa (PLAN.md mục 13, D1, D2).
- Harness có fence (bản source có sự kiện `webserver/authorize`, `deepseek-harness/packages/host/webserver/src/index.ts:60`): route khai báo `auth` dạng hàm, trả `anonymous` chỉ cho request extension hợp lệ; listener `webserver/authorize` đăng ký `prepend` trả `allow` cho đúng điều kiện đó, còn lại để `rpc-host` quyết như cũ. Với `/ext/bridge`, "hợp lệ" đòi Host loopback và không có header chuyển tiếp: Host domain luôn `required` như upstream, vì `BridgeServer` bỏ token với remote loopback (`P/src/server.ts:322-326`) nên sau reverse proxy fence là lớp chặn duy nhất.
- Harness không fence (npm 0.2.2-rc.1/rc.5): hai lớp trên vô hại; handler resolve vẫn tự kiểm Origin/Host/token.
- Xác thực thật không đổi: `/ext/bridge` vẫn qua frame `hello` của `BridgeServer` (`P/src/server.ts:312-328`).
- Kết quả SP1 (Chromium 156 headless, service worker của dsh-extension, fetch POST và `new WebSocket`):
  - (a) Tới `dsh.test:3999` (ánh xạ về 127.0.0.1): KHÔNG tới server. CSP chặn, `violatedDirective: connect-src` cho cả `http://dsh.test:3999/ext/profile/resolve` (fetch: `Failed to fetch`) và `ws://dsh.test:3999/ext/bridge` (WebSocket: `error`). Chính sách: `script-src 'self'; object-src 'self'; connect-src ws://127.0.0.1:* http://127.0.0.1:* https://raw.githubusercontent.com`. Theo D1 fork không sửa CSP.
  - (b) Request tới `127.0.0.1:3999` mang `Origin: chrome-extension://<id>` cho cả POST và UPGRADE. POST có `sec-fetch-site: none`, `sec-fetch-mode: cors`, `sec-fetch-dest: empty`. UPGRADE không có `sec-fetch-*`. Vì vậy `sec-fetch-site` không dùng làm điều kiện.
  - (c) KHÔNG có request `OPTIONS` (service worker có `host_permissions: <all_urls>` nên không preflight). Fork vẫn giữ nhánh OPTIONS cho ngữ cảnh chịu CORS.
  - (d) Request tới `127.0.0.1` tới server: POST nhận 204 từ server giả, UPGRADE tới (server đóng socket nên WebSocket báo `error`).
- Kết quả SP4 (dsh-harness build từ source, bản sao clone rc.5, `dsh web --port 3999 --public-url https://x.test --trusted-host x.test`, chưa có fork): `POST /ext/profile/resolve` với Origin `chrome-extension://<id>` nhận 403 `forbidden`. `GET /ext/bridge` upgrade với Origin extension nhận 403 `forbidden`. Đối chứng không Origin: POST nhận 405, upgrade nhận 401. Fence build source không có dòng log từ chối, bằng chứng là hai status 403 đối chiếu hai status đối chứng. Kết quả xác nhận fence chặn Origin `chrome-extension://` (D1, D2).
- Cách nạp plugin vào bản build source (dùng lại cho T15): trong plugin chạy `pnpm --filter @yuxianglin/dsh-bridge-browser run build`, rồi `DSH_HOME=<dsh-home-tạm> node <harness>/apps/cli/lib/bin.js plugin --profile web add -w "@yuxianglin/dsh-bridge-browser@link:<repo>/packages/browser/bridge-browser"`, rồi chạy `DSH_HOME=<dsh-home-tạm> node <harness>/apps/cli/lib/bin.js web --port <port> --no-open`. `<harness>` là bản build từ source (script `.artifacts/spikes/sp4.sh`).

## 5. Điểm đấu nối và Gỡ fork

Không sửa file nào trong deepseek-harness. Mỗi dòng sửa trong file có sẵn mang comment `// Fork addition: browser profiles`.

Số dòng đo sau T13a/T13b, so với commit `Init`. Cột "Marker" là số dòng chứa `Fork addition: browser profiles` (kiểm bằng `grep -c`), dòng sửa mà không mang marker (đổi tên biến, đổi kiểu) nằm trong ô "Vị trí".

| File | Marker | Vị trí | Thay đổi | Gỡ |
|---|---|---|---|---|
| `P/src/index.ts` | 8 | `:31` | import `BridgeServer, type BridgeServerDeps` | về `import { BridgeServer }` |
| `P/src/index.ts` | | `:58-59` | import `mountProfiles`, kiểu `ExtAuthRule` | xoá 2 dòng |
| `P/src/index.ts` | | `:253-268` | tách `bridgeDeps` rồi `new BridgeServer(bridgeDeps)` | gộp lại object literal |
| `P/src/index.ts` | | `:269-275` | `const profiles = mountProfiles(...)` | xoá |
| `P/src/index.ts` | | `:276-277` | `const bridgeView = profiles?.view ?? server` | xoá, thay `bridgeView` bằng `server` |
| `P/src/index.ts` | | `:279`, `:282-283` | kiểu route có `auth?`, `auth: profiles.extAuthRule` khi bật | về `WebUpgradeRoute`, xoá spread |
| `P/src/index.ts` | | `:288-292` | effect `mountRoutes` + `dispose` | xoá khối |
| `P/src/index.ts` | | `:328`, `:333`, `:349`, `:352` | `server` → `bridgeView` (không marker) | đổi lại `server` |
| `P/src/index.ts` | | `:336-337` | ternary `registerBrowserLaunchTool` / `profiles.registerTools` | về `registerBrowserLaunchTool(ctx, server)` |
| `P/src/tools.ts` | 2 | `:44`, `:118` | `BridgeServer` → `Pick<BridgeServer, 'requestTool'>` | đổi lại (tuỳ chọn, chỉ là kiểu) |
| `P/src/screenshot-tools.ts` | 1 | `:50` | như trên | như trên |
| `E/src/background/index.ts` | 8 | `:53-56` | import resolve client + panel reload | xoá |
| `E/src/background/index.ts` | | `:528-533` | biến `panelProfileHint`, `profileWarning` (bộ nhớ) | xoá |
| `E/src/background/index.ts` | | `:558`, `:566-567` | `profileWarning` trong `statusPayload` | xoá kiểu và spread |
| `E/src/background/index.ts` | | `:1698-1699` | `profileWarning = undefined` | xoá |
| `E/src/background/index.ts` | | `:1712-1727` | gọi `resolveProfileBridge`, đổi `url` hoặc đặt `profileWarning`, nằm trước `connectedAddress = url` (`:1728`) | xoá khối |
| `E/src/background/index.ts` | | `:1884-1886` | `panelProfileHint = profileHintFromUrl(port.sender?.url, …)`, sau `panelPorts.add(port)` (`:1883`) | xoá |
| `E/src/background/index.ts` | | `:2428-2437` | `registerPanelReload(...)`, sau `disarmBridgeKeepalive()` (`:2423`) | xoá |
| `E/src/panel/api.ts` | 1 | `:77`, `:186-187`, `:242`, `:304` | tham số `profileWarning` của `onStatus` (một marker ở `:186`) | xoá tham số |
| `E/src/panel/strings.ts` | 1 | `:9-11`, `:294`, `:603` | khoá `profileWarning` trong `PanelCopy`, `EN`, `ZH` (một marker ở `:9`) | xoá khoá |
| `E/src/panel/App.tsx` | 3 | `:965-966`, `:1007`, `:1012-1013`, `:2879-2880` | state, tham số mới của `api.onStatus`, `<small className="profile-warning" role="alert">` | xoá |

Kiểm tổng marker: `grep -c "Fork addition: browser profiles"` cho `P/src/index.ts` = 8, `P/src/tools.ts` = 2, `P/src/screenshot-tools.ts` = 1, `E/src/background/index.ts` = 8, `E/src/panel/api.ts` = 1, `E/src/panel/strings.ts` = 1, `E/src/panel/App.tsx` = 3.

File mới (xoá cả file khi gỡ): `P/src/profile-catalog.ts`, `profile-store.ts`, `profile-lock.ts`, `profile-template.ts`, `profile-identity.ts`, `profile-bridge.ts`, `profile-resolve.ts`, `ext-cors.ts`, `profile-launch.ts`, `profile-tools.ts`, `browser-status.ts`, `browser-guidance.ts`, `profile-wiring.ts`; `E/src/background/profile-resolve.ts`, `panel-reload.ts`; test tương ứng; `scripts/smoke-profiles.mjs`, `scripts/smoke-navigate.mjs`, `E/tests/background-first-navigate.spec.ts`, `scripts/migrate-profile-catalog.mjs`, `scripts/tests/migrate-profile-catalog.test.mjs` (ba file script do task T15 tạo; chưa có ở thời điểm viết tài liệu này).

Gỡ tạm thời không sửa code: đặt `DSH_BROWSER_PROFILES=off`. Khi đó plugin chạy đúng đường upstream (gồm `launch-tool.ts` của fork): không route resolve, không `auth` thêm cho `/ext/bridge`, không listener authorize, không tool profile. Extension có hint sẽ nhận 404 từ resolve rồi quay về bridge chính.

### `browser_close` theo profile và gắn tab lần đầu

- `browser_close {profile?}`: có `profile` thì chỉ đóng browser của profile đó (`closeOneProfile`, `closeOne`, `closeTool`), profile khác và active giữ nguyên. Không tham số: đóng tất cả như trước. Tên lạ: `unknown-profile`. Profile không có browser do dsh mở: báo rõ, không đóng gì.
- Gắn tab lần đầu (`E/src/background/index.ts`, `tab-affinity.ts`, marker `Fork addition`): phiên agent chưa có tab và chưa từng mất tab được gắn vào tab đang active ở lần gọi công cụ đầu tiên, nên `browser_navigate` ngay sau `browser_launch` chạy được. Phiên đã mất tab vẫn báo "The controlled tab was closed". Gỡ fork: bỏ nhánh `canAutoBindSession` trong `resolveToolTab`/`ensureInitialTabBinding`, `retireSession` trong `restoreTabAffinity`, và hai method cùng `retiredSessions` trong `tab-affinity.ts`.

## 6. Rebase upstream (install.sh, launch-tool.ts, index.ts)

1. Trước rebase: `grep -rn "Fork addition: browser profiles" packages extensions > .artifacts/fork-points.txt` (file nhỏ, tránh `/tmp`) để có danh sách điểm.
2. `P/src/launch-tool.ts`: fork không sửa file này. Xung đột chỉ xảy ra nếu upstream đổi chữ ký export mà `profile-launch.ts` dùng (`LaunchDeps`, `LaunchSettings`, `SpawnedProcess`, `defaultLaunchDeps`, `launchSettingsFromEnv`, `startArgs`, `panelUrl`, `extensionIdFromPath`, `BROWSER_LAUNCH_TOOL`, `BROWSER_CLOSE_TOOL`). Kiểm: `pnpm --filter @yuxianglin/dsh-bridge-browser typecheck`. Nếu upstream xoá launch-tool, chép các hàm cần dùng vào `profile-launch.ts` và đánh dấu nguồn.
3. `scripts/install.sh`: fork không sửa. Điều kiện fork cần: rsync extension vào `<dsh-home>/browser-extension` (`scripts/install.sh:292`) rồi viết lại `install-info.json` (`:298-299`). Sau rebase kiểm hai dòng này còn; id extension mặc định phụ thuộc đường dẫn đó.
4. `P/src/index.ts`: xung đột thường gặp nhất. Giải: giữ code upstream, áp lại từng điểm ở bảng mục 5 theo danh sách grep. Chạy `pnpm --filter @yuxianglin/dsh-bridge-browser exec vitest run tests/profile-wiring.spec.ts tests/index.spec.ts`.
5. `E/src/background/index.ts`: tìm lại ba mốc theo nội dung thay vì số dòng: `panelPorts.add(port)` (`:1883`), `connectedAddress = url` (`:1728`, khối resolve chèn ngay trước), `disarmBridgeKeepalive()` ở phần Boot (`:2423`).
6. Harness: nếu bản mới export API trusted hosts hoặc thêm cơ chế CORS chính thức, thay `DSH_BROWSER_TRUSTED_HOSTS`/listener authorize bằng API đó và xoá `ext-cors.ts` tương ứng. Kiểm sự kiện còn tồn tại (bản npm rc.5 hiện tại không in gì vì không có fence, bản source có tại `deepseek-harness/packages/host/webserver/src/index.ts:60`): `grep -n "'webserver/authorize'" node_modules/.pnpm/@deepseek-ai+dsh-host-webserver@*/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js`.
7. Sau rebase: `pnpm test && pnpm typecheck` ở gốc repo, rồi `node scripts/smoke-profiles.mjs`.

## 7. Rủi ro đã biết

- Sau reverse proxy cùng máy, `/ext/bridge` trên webServer chính thấy remote `127.0.0.1` nên `BridgeServer` bỏ token với Origin extension (Origin giả được bằng curl). Đây là hành vi upstream. Fork không nới: trên harness có fence, Host domain hoặc header chuyển tiếp trên `/ext/bridge` vẫn `required`.
- `resolve` sau proxy không đặt header chuyển tiếp nào và viết lại Host thành loopback thì vẫn bỏ token. Khuyến nghị: cấu hình proxy luôn đặt `X-Forwarded-For` (nginx `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). Với `resolve`, hậu quả là lộ tên/đường dẫn profile và mở listener loopback. Chưa có env bắt buộc token ở `resolve` (PLAN.md Q11, D5).
- Kill process ngoài: profile `default` mới ở `<dsh-home>/browserprofile/default` nên không đụng trình duyệt hằng ngày. Rủi ro còn lại khi catalog chưa migrate (migrate chỉ viết lại catalog) hoặc tự viết vẫn trỏ vào `~/.config/chromium` và phiên có quyền `danger-full-access`: kill có thể đóng trình duyệt hằng ngày (PLAN.md Q5, D3). Chạy migrate trước khi dùng. Trước SIGKILL luôn kiểm lại SingletonLock và starttime của pid để tránh giết nhầm process khác sau khi pid được tái dùng.
- Rò dữ liệu phiên giữa profile: tránh bằng cách chỉ chép từ template trắng (PLAN.md D9, mục 9.8a). Nếu sửa catalog tay để trỏ `userDataDir` vào thư mục đã dùng, thư mục đó được dùng nguyên.
- CSP `connect-src` của extension chỉ cho `127.0.0.1`. Người dùng quyết định không sửa vì dsh-extension chỉ gọi `127.0.0.1` (PLAN.md Q1, D1). `/ext/bridge` qua domain không được mở (Q12, D7).
- **RỦI RO ĐÃ BIẾT, NGƯỜI DÙNG SẼ SỬA SAU: Cloudflare tunnel vào 3080 (PLAN.md mục 9.4, D6).** Traffic public đi qua Cloudflare tunnel vào cổng 3080. `cloudflared` chạy cùng máy nên remote luôn là `127.0.0.1`. Nếu tunnel đặt `httpHostHeader` là loopback (ví dụ `127.0.0.1:3080`) thì Host cũng loopback. Quy tắc hiện tại coi request là cục bộ khi Host loopback và không có `Forwarded`, `Via`, `X-Forwarded-*`, `X-Real-IP`; danh sách này KHÔNG có `Cf-Connecting-IP`, `Cf-Ray`. Khi đó request từ internet có thể được coi là cục bộ: `resolve` bỏ token, và lớp authorize của fork cho `/ext/bridge` đi qua với Origin extension giả. Fork hiện giữ nguyên quy tắc, chưa xử lý header `Cf-*`. Trong lúc chờ sửa: không đặt `httpHostHeader` loopback cho tunnel.
