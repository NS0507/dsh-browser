# PLAN: đa profile trình duyệt cho fork dsh-browser (luồng tự động + định danh REST)

Đường dẫn viết tắt: `P/` = `packages/browser/bridge-browser/`, `E/` = `extensions/dsh-browser/`, `H/` = `/home/johan/VinSOC/deepseek-harness/packages/`, `NM/` = `node_modules/.pnpm/` của dsh-browser. Số dòng đọc tại commit `7178d8f Init` (dsh-browser) và `d5a8dc64 Init` (deepseek-harness). Cách gọi: dsh-extension = `E/`, dsh-browser = `P/`, dsh-harness = deepseek-harness.

## 0. Hiện trạng đã xác minh (đính chính tài liệu trước)

Baseline chạy ngày lập plan:

```
$ pnpm --filter @yuxianglin/dsh-bridge-browser test
 Test Files  17 passed (17)
      Tests  217 passed (217)
$ pnpm --filter @yuxianglin/dsh-bridge-browser typecheck
$ tsc -b --pretty false        (exit=0)
$ pnpm --filter dsh-browser-extension test
 Test Files  77 passed (77)
      Tests  666 passed (666)
$ pnpm --filter dsh-browser-extension typecheck
$ tsc -p tsconfig.json --noEmit   (exit 0)
$ git status --short            (rỗng sau cả bốn lệnh)
$ pnpm --filter @yuxianglin/dsh-bridge-browser exec vitest run tests/token.spec.ts
 Test Files  1 passed (1)
      Tests  6 passed (6)
```

Phát hiện quan trọng, LỆCH với `investigation.md`:

1. **Có ba phiên bản harness khác nhau, chỉ một bản có "fence".**
   - Source `H/host/webserver/src/index.ts` (ghi version `0.2.2-rc.5`, chưa phát hành) có sự kiện `'webserver/authorize'` (`:60`), `'webserver/request'` (`:68`), `'webserver/upgrade'` (`:78`), trường `auth?` trên route (`:124`, `:142`, `:155`), `authorize()` (`:784-795`). Listener duy nhất ở `H/client/connection/src/rpc-host.ts:87-95` gọi `isTrustedApiRequest` (`H/client/connection/src/api-request-trust.ts:121-151`), nhánh Origin chỉ chấp nhận http(s) cùng authority (`:160-176`). Bản này từ chối mọi Origin `chrome-extension://`.
   - Bản npm `0.2.2-rc.5` mà dsh-browser biên dịch và test (`NM/@deepseek-ai+dsh-host-webserver@0.2.2-rc.5_…/lib/index.js:459-471` và `:509-540`) KHÔNG có authorize, KHÔNG có trường `auth`, route plugin gọi thẳng handler. Kiểm: `grep -c "webserver/authorize" …/lib/index.js` → `0`. Fence chỉ áp cho route `/api` của chính connection (`NM/@deepseek-ai+dsh-client-connection@0.2.2-rc.5_…/lib/index.js:1044-1058`).
   - Runtime đang chạy thật (`~/.dsh/deploy-web.log:2` ghi "dsh 0.2.2-rc.1") nằm ở `~/.npm/_npx/1e7f6d9597241db0/node_modules/@deepseek-ai/dsh-host-webserver` (version `0.2.2-rc.1`), `grep -c "webserver/authorize"` → `0`.
   - (Ghi nhận lịch sử, ĐÃ ĐƯỢC THAY bằng quyết định D1/D2 ở dòng dưới và mục 13: runtime đích là bản source, dsh-extension chỉ gọi 127.0.0.1, không sửa CSP. H1/H2 chỉ còn là thứ SP1 quan sát.) Hệ quả cũ: giả thuyết "403 do fence" của investigation CHỈ đúng với bản source chưa phát hành. Trên runtime rc.1 khi đó, nguyên nhân lỗi khi chạy domain là **CHƯA XÁC MINH**. Giả thuyết mạnh nhất (H1): CSP của extension `connect-src ws://127.0.0.1:* http://127.0.0.1:* https://raw.githubusercontent.com` (`E/manifest.json:52-54`, bản cài `~/.dsh/browser-extension/manifest.json:52-53` giống hệt) chặn mọi kết nối tới `wss://iamdead.men`. Giả thuyết phụ (H2): `bridgeConfigPayload` luôn trả `ws://127.0.0.1:<port>/ext/bridge` (`P/src/protocol.ts:343-354`) và `parseBridgeConfigPayload` từ chối URL không loopback (`P/src/protocol.ts:360-373`, `:383-386`). Spike SP1 kiểm cả hai.
   - **Quyết định người dùng (D1, D2, mục 13):** runtime đích là dsh-harness build từ source (bản clone rc.5 tại `/home/johan/VinSOC/deepseek-harness`). Trên runtime này, nguyên nhân lỗi domain được hiểu là fence chặn Origin `chrome-extension://`. Cách sửa là CORS/authorize allowlist đúng 2 endpoint `/ext/bridge` và `/ext/profile/resolve`. KHÔNG sửa CSP `connect-src` của dsh-extension, vì dsh-extension chỉ gọi `127.0.0.1`. H1 chỉ còn là điều SP1 ghi nhận. CSP chỉ được xem lại nếu SP1 chứng minh cần (Q1, không thành task).
2. Thiết kế CORS vì vậy phải chạy đúng trên CẢ HAI loại harness: có fence (source, runtime đích) và không fence (npm rc.1/rc.5, dsh-browser đang biên dịch và test với bản này). Không sửa repo deepseek-harness. Spike SP4 chạy harness build từ source là BẮT BUỘC (D2).
3. Catalog cũ `~/.dsh/browser-profiles.json` có dạng `{ "profiles": [...] }`, `useFor` là MẢNG chuỗi, port 3101-3104, profile `default` trỏ vào `~/.config/chromium` (profile hằng ngày của người dùng). Parser phải nhận `useFor: string | string[]`. Theo D3, profile `default` mới nằm ở `~/.dsh/browserprofile/default`. Theo D9, script migrate (T15) CHỈ viết lại entry `default` trong catalog sang đường dẫn này, chế độ mặc định là dry-run. Script không đọc, không chép, không xoá dữ liệu trong `~/.config/chromium`. Thư mục `~/.dsh/browserprofile/default` được dựng từ template `~/.dsh/browserprofile/_template` khi lần đầu cần tới.
4. `isBeaconHost` (`P/src/discovery-beacon.ts:87-94`) đã có sẵn để kiểm Host loopback theo port. Tái dùng, không viết lại.
5. `isLoopbackBridgeUrl` (`P/src/protocol.ts:360-373`) kiểm đúng điều kiện "ws:, host 127.0.0.1/localhost/[::1], path `/ext/bridge`". dsh-extension đã import từ protocol.ts (`E/src/background/index.ts:51`). Tái dùng cho kiểm `bridge.url`.
6. `BridgeServer.deps` là `private readonly` (`P/src/server.ts:168`). Router dùng composition, không kế thừa.
7. dsh-extension hiện không có `onStartup`/`onInstalled` (grep rỗng trong `E/src/background/index.ts`). Token chỉ đi trong frame `hello` (`E/src/background/bridge.ts:160`), chưa có header token.

## 1. Quy tắc project

1. Không `;` cuối dòng, nháy đơn, thụt 2 space: `P/vitest.config.ts:1-8`, `P/src/tools.ts:15-19`, `E/src/background/index.ts:430-438`.
2. `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`: `P/tsconfig.json:6-9`. Trường optional không gán `undefined` tường minh, dùng spread có điều kiện như `P/src/protocol.ts:350-352`.
3. `noUnusedLocals`, `noUnusedParameters`: `P/tsconfig.json:11-12`.
4. Import tương đối có đuôi `.ts`: `P/tsconfig.json:17-18`, ví dụ `P/src/index.ts:31-36`.
5. Header đầu file giải thích VÌ SAO, kết bằng `@module`: `P/src/launch-tool.ts:1-32`, `P/src/index.ts:1-18`.
6. Tool tạo bằng `defineTool`: `P/src/launch-tool.ts:39`, `:331-362`.
7. `ctx.tools.register(definition, options?)` trả `() => void`: `NM/@deepseek-ai+dsh-tools@…/lib/types/index.d.ts:50`. `options.when?` trả `boolean | Promise<boolean>`: `…/contracts.d.ts:110-118`.
8. Mọi `register*` trả disposer: `P/src/launch-tool.ts:317-321`, `:373-378`.
9. Side effect gom vào `*Deps` + `default*Deps()`: `P/src/launch-tool.ts:87-94`, `:164-195`; extension `E/src/background/discovery.ts:107-119` (`fetchImpl` inject).
10. Cấu hình đọc từ env tại lúc execute: `P/src/launch-tool.ts:97-103`, `:356`.
11. Đường dẫn dưới dsh home qua `dshHomePath()` (tôn trọng `DSH_HOME`): `P/src/launch-tool.ts:99`, `P/src/index.ts:74`; env `DSH_HOME` ở `NM/@deepseek-ai+dsh-home-paths@…/lib/types/index.d.ts:11`.
12. Section prompt `systemPrompt.section({name, order, text})` trả disposer: `P/src/launch-tool.ts:366-372`; kiểu `NM/@deepseek-ai+dsh-system-prompt@…/lib/types/index.d.ts:256`.
13. Order đang dùng: 107 (`P/src/index.ts:356-358`), 108 (`P/src/launch-tool.ts:368-369`). 109, 110 còn trống.
14. Lỗi bridge dùng `BridgeToolError(code, msg)`, `requestTool` ném ĐỒNG BỘ khi chưa kết nối: `P/src/server.ts:74-82`, `:202`.
15. Vòng đời qua `ctx.effect(...)`: `P/src/index.ts:268`, `:270`, `:305-320`.
16. Kiểm token: bỏ token chỉ khi remote loopback VÀ Origin `chrome-extension://`: `P/src/server.ts:322-328`. Không nới.
17. So token bằng `verifyToken` (thời gian hằng): `P/src/token.ts:36`.
18. Ghi file nguyên tử: tmp rồi `rename`: `P/src/token.ts:68-77`.
19. Listener phụ bind `127.0.0.1` và kiểm Host: `P/src/discovery-beacon.ts:143-145`, `:190`.
20. Đọc service tuỳ chọn qua `ctx.get(...)` rồi ép kiểu hẹp có kiểm runtime: `P/src/index.ts:141-148`.
21. Test plugin: vitest, `vi.fn`, ctx giả `{tools:{register}, get, on, effect, logger, webServer}`: `P/tests/index.spec.ts:30-58`, `P/tests/launch-tool.spec.ts:1-38`.
22. Test extension dùng jsdom thì dòng 1 là `// @vitest-environment jsdom`: `E/tests/background-discovery.spec.ts:1`; harness chrome giả: `E/tests/background-bridge-lifecycle.spec.ts:5-60`.
23. Test nằm ở `tests/**/*.spec.ts`: `P/vitest.config.ts:6`, `E/vitest.config.ts:4-8`.
24. Script `test: vitest run`, `typecheck: tsc -b --pretty false` (`P/package.json` scripts); extension `tsc -p tsconfig.json --noEmit`.
25. Smoke dùng playwright-core + Chromium thật: `scripts/smoke-browser.mjs:18`, `:183-188`.

## 2. Kết quả spike

### 2.1 Spike đã xác minh (dùng lại từ kế hoạch cũ)

| Spike | Kết quả | Bằng chứng |
|---|---|---|
| S1 `--load-extension` + `--user-data-dir` mới | PASS (headless=new và headed trên DISPLAY thật). Headed qua Xvfb: CHƯA XÁC MINH | Chromium 156 Debian. `"type": "service_worker", "url": "chrome-extension://kcnh.../sw.js"` |
| S2 ghi `developer_mode` trước vào Preferences | PASS trên profile mới. Profile đã có MAC, Chrome branded: CHƯA XÁC MINH | `Preferences extensions.ui = {'developer_mode': True}`, giữ sau lần chạy 2 |
| S3 SingletonLock | PASS. Dạng `<host>-<pid>`, tách ở `-` cuối. Sau `kill -9` lock mồ côi, Chromium chiếm lại | `SingletonLock -> kali-735490` … `kali-735892` |
| S4 `browser_list_tabs` | PASS: trả MỌI tab (`E/src/background/tools.ts:1045`), có `active`. Cần approval (`:1042-1044`), kết quả có thể bị cắt | đọc code |
| S5 onCapsChange nhiều server | PASS có điều kiện: `syncDevToolsTools`/`devToolsCall` gắn cứng `server` (`P/src/index.ts:326-329`). Router sửa được. Kiểm bằng test T05 `syncs devtools from active server only` | đọc code |
| Phụ | `/usr/bin/chromium` là wrapper shell: PID con khác PID trình duyệt. PID thật lấy từ SingletonLock | ps |
| Phụ | `port.sender.url` của panel giữ nguyên query (đã kiểm thực tế với `?bridge=` ở lần trước) | old-PLAN "Final stage" |

### 2.2 API dsh-harness đã xác minh trong .d.ts (bản npm rc.5 mà dsh-browser biên dịch)

| API | Bằng chứng | Dùng cho |
|---|---|---|
| `ctx.webServer.register(route): () => void`, `registerUpgrade(route): () => void` | `NM/@deepseek-ai+dsh-host-webserver@0.2.2-rc.5_…/lib/types/index.d.ts:193`, `:200` | route resolve |
| `WebRoute.handler(req, res)`, không lọc method, server không parse body | `…/index.d.ts:39-45`; `…/lib/index.js:459-471` | handler tự kiểm method, tự đọc body, tự trả OPTIONS |
| Trường `auth` và sự kiện `webserver/authorize` | KHÔNG có trong npm rc.5/rc.1; CÓ trong source `H/host/webserver/src/index.ts:60`, `:108`, `:124`, `:155`, `:784-795` | khai báo kiểu cục bộ, chạy được cả hai bản |
| `ctx.on(name, listener, { prepend: true })` | `NM/@deepseek-ai+cordis@4.1.0…/lib/types/events.d.ts:88`, `:101-106` | chạy trước rpc-host |
| Bail: listener đầu tiên trả giá trị khác `undefined` thắng | `H/host/webserver/src/index.ts:56-60` (`@mode bail`), `:787-788` | allow cho đúng 2 path |
| `auth` có thể là hàm `(request) => policy` | `H/host/webserver/src/index.ts:108` | chỉ request extension hợp lệ mới thành `anonymous` |
| `sandboxPolicy.resolve({ session }).mode` | `NM/@deepseek-ai+dsh-sandbox-policy@0.2.2-rc.5_…/lib/types/index.d.ts:60-65`, `:98`; `SandboxMode` ở `NM/@deepseek-ai+dsh-sandbox@…/lib/types/index.d.ts:19` | chính sách kill |
| `exec.agent?.session` | `ToolRunContext.agent` ở `NM/@deepseek-ai+dsh-tools@…/lib/types/contracts.d.ts:176`; `Agent.session` ở `NM/@deepseek-ai+dsh-agent@…/lib/types/runtime-types.d.ts:164-168` | chính sách kill |
| `isTrustedApiRequest` | Chỉ có trong `src/` của gói npm rc.5 (export `./src/*`), KHÔNG có trong rc.1. Không export từ entry `.` | KHÔNG dùng. Tự kiểm Host |

Theo D2, runtime đích là bản build từ source. Khi `.d.ts` của npm rc.5 và source `H/` khác nhau, mọi đối chiếu API ưu tiên source `H/`. Code vẫn phải biên dịch được với `.d.ts` npm rc.5 (khai báo kiểu cục bộ cho phần chỉ có ở source, như trường `auth`).

Kết luận API quyền: dsh-harness KHÔNG có API "quyền workspace", chỉ có mode sandbox theo session. Plan định nghĩa "full permission" = `sandboxPolicy.resolve({ session: exec.agent.session }).mode === 'danger-full-access'`. Khi service `sandboxPolicy` vắng hoặc `exec.agent` vắng thì dùng env `DSH_BROWSER_KILL_EXTERNAL=1`.

### 2.3 Spike mới cần chạy (task SP1-SP4, trước T07, T12 và T15)

Mọi script spike đặt trong `/home/johan/VinSOC/dsh-browser/.artifacts/spikes/` (đã gitignore, `.gitignore:9`), user-data-dir tạm trong `$HOME/.artifacts-dsh-spike/`, xoá sau khi chạy. Không động vào `~/.dsh` ngoài việc ĐỌC `~/.dsh/browser-extension`.

**SP1 – Header và CSP khi extension gọi domain không loopback.**
- Lệnh:
  1. Server ghi header: `node -e "require('node:http').createServer((q,s)=>{console.log(JSON.stringify({m:q.method,u:q.url,h:q.headers}));s.writeHead(204);s.end()}).on('upgrade',(q,so)=>{console.log(JSON.stringify({m:'UPGRADE',u:q.url,h:q.headers}));so.destroy()}).listen(3999,'127.0.0.1')"` chạy nền, PID ghi lại.
  2. `.artifacts/spikes/sp1.mjs`: playwright-core `chromium.launchPersistentContext($HOME/.artifacts-dsh-spike/sp1, {headless:true, args:['--load-extension=<realpath ~/.dsh/browser-extension>', '--host-resolver-rules=MAP dsh.test 127.0.0.1']})`, lấy service worker, `sw.evaluate` chạy `fetch('http://dsh.test:3999/ext/profile/resolve',{method:'POST',headers:{'content-type':'application/json','x-dsh-bridge-token':'t'},body:'{}'})` rồi `new WebSocket('ws://dsh.test:3999/ext/bridge')`, rồi cùng hai lệnh với `127.0.0.1:3999`. Bắt `console` và lỗi của SW.
  3. Dừng server bằng `kill <PID>` (PID từ `ss -ltnp 'sport = :3999'`).
- Tiêu chí: PASS khi có đủ output cho 4 câu hỏi: (a) request tới `dsh.test` có tới server không (dòng log có `h.host === 'dsh.test:3999'`) hay bị CSP chặn (lỗi chứa `Content Security Policy`); (b) giá trị `origin` và `sec-fetch-site` của POST và UPGRADE; (c) có request `OPTIONS` hay không; (d) request tới `127.0.0.1` có tới. FAIL khi script không lấy được service worker.
- Quyết định theo kết quả: (a) bị CSP chặn với host không loopback → ghi output thô vào Q1 như một ghi nhận. Không tạo task sửa CSP (D1): dsh-extension chỉ gọi `127.0.0.1`, nên CSP hiện tại đủ cho luồng đã chọn. Plan KHÔNG sửa manifest. (c) không có OPTIONS → vẫn giữ nhánh OPTIONS (yêu cầu D7c của requirements.md). (b) dán nguyên giá trị vào docs.
- **SP1 là CỔNG BẮT BUỘC trước T07** (góp ý cố vấn #2). Lý do: `E/manifest.json:21-23` có `host_permissions: ["<all_urls>"]`, nên fetch từ service worker có host permission không chịu CORS, còn WebSocket thì không có CORS. Vậy với SW, chỉ CSP `connect-src` (`E/manifest.json:52-54`) và fence phía server mới chặn được. Quy tắc cổng:
  1. Chưa có output SP1 đủ 4 câu (a)-(d) thì KHÔNG giao T07.
  2. SP1 FAIL (không lấy được SW) → leo thang người dùng, không giao T07.
  3. SP1 cho thấy (a) bị CSP chặn → ghi output thô vào Q1. T07 VẪN được giao. Theo D1, CSP không phải việc của lần này, vì dsh-extension chỉ gọi `127.0.0.1`.
  4. Cổng T07 gồm cả SP4 (dưới đây).

**SP4 (BẮT BUỘC theo D2) – fence thật trên harness build từ source.** Runtime đích là bản build từ source của dsh-harness (clone rc.5, `/home/johan/VinSOC/deepseek-harness`).
- Lệnh: `cp -a /home/johan/VinSOC/deepseek-harness $HOME/.artifacts-dsh-spike/harness`, rồi build trong bản sao (không build, không tạo worktree trong repo deepseek-harness). Chạy `dsh web --port 3999 --public-url https://x.test --trusted-host x.test` từ bản build, rồi `curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Origin: chrome-extension://<id>' -H 'content-type: application/json' --data '{}' http://127.0.0.1:3999/ext/profile/resolve` khi chưa có fork (route chưa có). Thêm một lần `curl -i -N -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGVzdA==' -H 'Origin: chrome-extension://<id>' http://127.0.0.1:3999/ext/bridge`. Dừng server bằng PID từ `ss -ltnp 'sport = :3999'`.
- Tiêu chí: PASS khi có (a) status thật và dòng log từ chối của hai request, để xác nhận giả thuyết fence chỉ suy từ đọc code (`H/client/connection/src/rpc-host.ts:87-95`); (b) cách nạp plugin dsh-browser (bản trong repo này) vào bản build source, ghi thành lệnh dùng lại được cho T15. FAIL khi không build hoặc không chạy được `dsh web` từ bản build.
- Quyết định: SP4 FAIL → leo thang người dùng, không giao T07 và T15. SP4 PASS mà status không phải từ chối → ghi Q2, leo thang (giả thuyết fence sai, D1 cần xem lại).

**SP2 – URL của tab panel đang ở `chrome-error://`.**
- Lệnh: `.artifacts/spikes/sp2.mjs` mở Chromium (headless=new) với `--load-extension=<ext>` và URL dòng lệnh `chrome-extension://<id>/panel/index.html?profile=sp2` ngay lần đầu (tái tạo lỗi đăng ký chậm), chờ 3 s, `sw.evaluate(() => chrome.tabs.query({}))`, in `{id,url,pendingUrl,status}`.
- Tiêu chí: PASS khi in được danh sách tab. Ghi lại tab lỗi có `url` hoặc `pendingUrl` bắt đầu bằng `chrome-extension://<id>/panel/index.html?profile=` hay không. Nếu KHÔNG (chỉ thấy `chrome-error://chromewebdata/`) thì T12 dùng phương án dự phòng: so khớp `tab.url === 'chrome-error://chromewebdata/'` KHÔNG được phép (quá rộng), thay vào đó T08b giữ cơ chế 2 pha của launch-tool (`P/src/launch-tool.ts:262-271`) và reload chỉ áp cho tab có URL panel. Ghi kết quả vào mục Câu hỏi mở Q3.

**SP3 – `ctx.on('webserver/authorize', fn, {prepend:true})` trên runtime không có sự kiện đó.**
- Lệnh: `pnpm --filter @yuxianglin/dsh-bridge-browser exec node --input-type=module -e "import {Context} from '@deepseek-ai/cordis'; const c=new Context(); const off=c.on('webserver/authorize',()=>({kind:'allow'}),{prepend:true}); console.log(typeof off, c.bail('webserver/authorize',{},'required')); off(); console.log(c.bail('webserver/authorize',{},'required'))"`
- Tiêu chí: PASS khi in `function { kind: 'allow' }` rồi `undefined`, không ném lỗi. FAIL → T07 bọc `ctx.on` trong `try`, ghi log một dòng và tiếp tục (không có fence thì không cần listener).

## 3. Thiết kế module

### 3.1 Quyết định chính

1. GIỮ NGUYÊN `P/src/launch-tool.ts` và `P/src/server.ts`. Module mới dùng lại export của launch-tool: `LaunchDeps`, `LaunchSettings`, `SpawnedProcess`, `defaultLaunchDeps`, `launchSettingsFromEnv`, `startArgs`, `panelUrl`, `extensionIdFromPath`, `BROWSER_LAUNCH_TOOL`, `BROWSER_CLOSE_TOOL` (`P/src/launch-tool.ts:43-46`, `:71-112`, `:123-131`, `:164`).
2. Bật mặc định. `DSH_BROWSER_PROFILES=off` → `mountProfiles` trả `undefined`, index.ts chạy đúng đường upstream (`registerBrowserLaunchTool(ctx, server)`, không route resolve, không thêm `auth` cho `/ext/bridge`, không listener authorize).
3. Không I/O lúc `apply`: catalog, store, template chỉ nạp lần đầu một tool profile hoặc resolve cần tới. Lý do: `P/tests/index.spec.ts` chạy `apply` với `process.env` thật, không được chạm `~/.dsh`.
4. Router dùng composition: `ProfileRouter` giữ `main: BridgeServer` và map profile → `BridgeServer` riêng. Router hiện thực `BridgeLike` để `registerBrowserTools`, `registerScreenshotTool`, devtools dùng chung.
5. Listener profile chỉ phục vụ upgrade `/ext/bridge` với Host `127.0.0.1:<port>`/`localhost:<port>`. HTTP khác → 404, Host lạ → 403. Không còn `/ext/bridge-config` trên listener profile (không cần nữa vì định danh qua resolve).
6. Định danh qua `POST /ext/profile/resolve` trên webServer chính. Token đi trong header `x-dsh-bridge-token`. Bỏ token chỉ khi ĐỦ BỐN điều kiện: remote loopback, hostname trong Host là loopback (`127.0.0.1`, `localhost`, `[::1]`), Origin là id extension được phép, và request KHÔNG có header chuyển tiếp nào trong `FORWARDING_HEADERS` (`forwarded`, `via`, `x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto`, `x-real-ip`). Chặt hơn `P/src/server.ts:322-324`, không nới. Host thuộc `DSH_BROWSER_TRUSTED_HOSTS` KHÔNG BAO GIỜ được bỏ token (góp ý cố vấn #1).
7. CORS: module `ext-cors.ts` trong dsh-browser, 0 file upstream. Ba lớp: (a) hàm `auth` của route trả `anonymous` chỉ khi request extension hợp lệ, còn lại `required` như upstream; (b) listener `webserver/authorize` prepend trả `allow` chỉ cho cùng điều kiện; (c) handler resolve tự trả OPTIONS và gắn `Access-Control-Allow-Origin` đúng origin. Trên harness không fence, (a) và (b) vô hại, (c) vẫn chạy.
   - Với `/ext/bridge`, "request extension hợp lệ" đòi thêm Host loopback VÀ không có header chuyển tiếp (`isDirectLoopback`). Lý do: xác thực thật của `/ext/bridge` nằm trong frame `hello`, mà `BridgeServer` bỏ token khi remote loopback + Origin `chrome-extension://` (`P/src/server.ts:322-324`). Sau reverse proxy cùng máy, remote luôn là loopback và Origin giả được bằng curl. Nếu fork cho `anonymous` + `allow` với Host domain thì sẽ gỡ fence upstream và mở quyền điều khiển browser ra internet. Vì vậy Host domain trên `/ext/bridge` luôn trả `required` (giữ nguyên upstream). Luồng tự động không cần `/ext/bridge` qua domain, vì bridge profile luôn là `ws://127.0.0.1:<port>`.
8. Id extension được phép: `extensionIdFromPath(realpath(extensionDir))` (`P/src/launch-tool.ts:106-115`) cộng danh sách env `DSH_BROWSER_EXTENSION_IDS` (phân tách dấu phẩy, mỗi id khớp `/^[a-p]{32}$/`). So sánh bằng `===`.
9. Host được phép cho webServer chính: hostname loopback (`127.0.0.1`, `localhost`, `[::1]`), hoặc bằng bind host của webServer, hoặc nằm trong env `DSH_BROWSER_TRUSTED_HOSTS` (authority chính xác, người dùng đặt giống `--trusted-host`). Lý do: `trustedHosts` của connection là private (`H/client/connection/src/index.ts:113-121`). Host không loopback (bind host hoặc trusted host) chỉ được dùng cho `resolve` KÈM token hợp lệ, không dùng cho `/ext/bridge`. Lưu ý: `isBeaconHost` (`P/src/discovery-beacon.ts:48`, `:87-94`) chỉ nhận `127.0.0.1`/`localhost`, không nhận `[::1]`. `isLoopbackHostHeader` của T07 là hàm riêng có `[::1]`.
10. Khoá lock theo `realpath(userDataDir)` (SingletonLock nằm ở cấp user-data-dir), khoá trạng thái theo `profileKey = realpath(userDataDir) + '\0' + (profileDirectory ?? '')`.
11. Template profile (D9). Có đúng MỘT template trắng nhưng dùng được, nằm ở `<dshHome>/browserprofile/_template` (hằng `TEMPLATE_DIR_NAME = '_template'`, đường dẫn tính bằng `templateDirFor(dshHome)`). Template chỉ chứa đúng tập file `TEMPLATE_FILES` (`Default/Preferences` với developer mode và pref chặn first-run, file `First Run`) cộng `.template-meta.json`. Template không có cookie, phiên, lịch sử hay cache, và KHÔNG BAO GIỜ được launch (launch sẽ sinh `Cookies`, `History`). Extension dsh-extension nạp được nhờ `--load-extension=<extensionDir tuyệt đối>` ở mọi lần launch, meta ghi `extensionDir` tuyệt đối và version manifest để biết khi nào dựng lại.
    - MỌI thư mục profile mới, kể cả `default`, chỉ được tạo bằng `materializeProfile`, hàm duy nhất có quyền chép file, và nguồn chép luôn là `templateDirFor(dshHome)`. Không có tham số nguồn để truyền thư mục khác vào. KHÔNG BAO GIỜ chép từ profile `default`, từ profile khác, hay từ `~/.config/chromium`.
    - Hai đường gọi `materializeProfile`: `browser_create_profile` (qua `createProfileFromTemplate`, tạo thư mục ngay, không spawn) và `openProfile` (qua `prepareProfileDir`, khi `userDataDir` chưa tồn tại, ví dụ `default` lần đầu hoặc sau migrate).
    - Tên `_template` là tên dành riêng: `isValidProfileName('_template') === false`. `openProfile` và `materializeProfile` ném `template-invalid` nếu `userDataDir` của profile trỏ vào template.
    - `userDataDir` đã tồn tại (ví dụ catalog tự viết trỏ vào thư mục có sẵn) thì dùng nguyên, không chép gì.

### 3.2 Mã lỗi chung

```ts
// P/src/profile-catalog.ts
export type ProfileErrorCode =
  | 'invalid-name' | 'exists' | 'unknown-profile' | 'catalog-invalid' | 'template-invalid'
  | 'locked-external' | 'kill-refused' | 'port-unavailable' | 'launch-failed' | 'bridge-closed'
export class ProfileError extends Error {
  readonly code: ProfileErrorCode
  constructor(code: ProfileErrorCode, message: string)
}
```

### 3.3 Chữ ký từng module (mỗi module một file `P/src/<name>.ts` + một file `P/tests/<name>.spec.ts`)

```ts
// ---- P/src/profile-catalog.ts (T01)
export const PROFILE_NAME_PATTERN: RegExp               // /^[a-z0-9_-]{1,64}$/
export const PROFILES_ENV = 'DSH_BROWSER_PROFILES'
export const PROFILES_OFF = 'off'
export const PROFILE_ROOT_DIR = 'browserprofile'
export const LEGACY_CATALOG_FILE = 'browser-profiles.json'
export const CATALOG_FILE = 'browser-profiles.json'       // trong <dshHome>/browserprofile/ (D4); cùng tên file với LEGACY_CATALOG_FILE nhưng khác thư mục
export const DEFAULT_PROFILE_NAME = 'default'
export const TEMPLATE_DIR_NAME = '_template'             // D9: tên dành riêng, isValidProfileName trả false
export interface BrowserProfile {
  name: string
  description: string
  userDataDir: string
  profileDirectory?: string
  useFor?: readonly string[]
  default?: boolean
  port?: number
}
export type CatalogSource = { kind: 'inline' } | { kind: 'file'; path: string }
export interface Catalog { profiles: BrowserProfile[]; source: CatalogSource }
export interface CatalogDeps {
  env: NodeJS.ProcessEnv
  dshHome: string
  readFile(path: string): string | undefined
  createExclusive(path: string, body: string): boolean   // flag 'wx'; false khi đã tồn tại
  mkdirp(path: string): void
  warnOnce(message: string): void                         // mặc định khử trùng bằng Set trong closure
}
export function profilesDisabled(env: NodeJS.ProcessEnv): boolean
export function isValidProfileName(name: string): boolean // khớp PROFILE_NAME_PATTERN VÀ khác TEMPLATE_DIR_NAME
export function profileDirFor(dshHome: string, name: string): string  // ném invalid-name; kết quả nằm trong <dshHome>/browserprofile
export function parseCatalog(text: string, source: CatalogSource, warnOnce: (m: string) => void): Catalog // nhận mảng hoặc {profiles}; useFor string|string[]; entry thiếu field → bỏ + warnOnce; ném catalog-invalid khi JSON hỏng
export function validateProfiles(list: readonly BrowserProfile[]): void // ném catalog-invalid: trùng name, trùng (path.resolve(userDataDir), profileDirectory ?? ''), name sai pattern
export function serializeCatalog(profiles: readonly BrowserProfile[]): string // '{\n  "profiles": [...]\n}\n'
export function loadCatalog(deps?: CatalogDeps): Catalog
export function defaultCatalogDeps(env?: NodeJS.ProcessEnv): CatalogDeps

// ---- P/src/profile-store.ts (T02)
export interface PortRange { readonly min: number; readonly max: number }
export const DEFAULT_PORT_RANGE: PortRange             // { min: 61000, max: 64999 }
export const PORTS_ENV = 'DSH_BROWSER_PROFILE_PORTS'   // "a-b"
export interface StoreDeps {
  readFile(path: string): string | undefined
  writeFile(path: string, body: string): void
  rename(from: string, to: string): void
  canBind(port: number): Promise<boolean>              // net.Server.listen(port,'127.0.0.1') rồi close
  log(message: string): void
  pid: number
}
export function parsePortRange(env: NodeJS.ProcessEnv): PortRange // sai định dạng → ném catalog-invalid
export class ProfileStore {
  constructor(catalog: Catalog, deps: StoreDeps, range: PortRange)
  list(): readonly BrowserProfile[]
  get(name: string): BrowserProfile | undefined
  defaultProfile(): BrowserProfile | undefined          // default:true, rồi phần tử đầu
  assignPort(name: string): Promise<number>             // giữ port cũ nếu trong dải và bind được; không thì quét từ min, bỏ port profile khác VÀ port đang đặt chỗ; đổi port → log đúng một dòng + persist; hết port → ném port-unavailable
                                                        // tuần tự hoá: mọi lời gọi xếp vào một chuỗi Promise nội bộ của store (private `#portQueue`), nên hai lời gọi đồng thời (resolve ngoài `state.exclusive` + openProfile) không bao giờ ra cùng port
  addProfile(profile: BrowserProfile): void             // ném invalid-name | exists; persist
  persist(): void                                       // inline: no-op; file: đọc lại, merge theo name (giữ field lạ), ghi `${path}.${pid}.tmp` rồi rename
}
export function defaultStoreDeps(): StoreDeps

// ---- P/src/profile-lock.ts (T03)
export type LockState =
  | { kind: 'none' }
  | { kind: 'orphan' }
  | { kind: 'alive'; pid: number }
export interface LockDeps {
  readlink(path: string): string | undefined
  hostname(): string
  pidAlive(pid: number): boolean                        // process.kill(pid, 0)
  procComm(pid: number): string | undefined             // /proc/<pid>/comm, trim
  procUid(pid: number): number | undefined              // statSync('/proc/<pid>').uid
  procStartTime(pid: number): string | undefined        // starttime trong /proc/<pid>/stat: tách phần sau dấu ')' CUỐI, lấy trường thứ 20 của phần đó (trường 22 tổng); chống PID reuse
  uid(): number
  kill(pid: number, signal: NodeJS.Signals): void
  sleep(ms: number): Promise<void>
  log(message: string): void
}
export const CHROMIUM_COMMS: ReadonlySet<string>       // 'chromium', 'chrome', 'chromium-browse'
export const KILL_GRACE_MS = 5_000
export const KILL_POLL_MS = 200
export function readSingletonLock(userDataDir: string, deps: LockDeps): LockState // tách ở '-' cuối; host khác → orphan; pid chết → orphan
export function profileKey(realUserDataDir: string, profileDirectory?: string): string
export type KillCheck = { ok: true; startTime: string } | { ok: false; reason: 'other-uid' | 'not-chromium' | 'gone' }
export function verifyKillTarget(pid: number, deps: LockDeps): KillCheck
export function terminateExternal(userDataDir: string, pid: number, deps: LockDeps): Promise<'terminated' | 'killed'>
// verify (ghi startTime) → SIGTERM → chờ KILL_GRACE_MS → TRƯỚC SIGKILL kiểm lại: readSingletonLock(userDataDir) vẫn alive đúng pid,
// verifyKillTarget(pid) ok và startTime không đổi; sai bất kỳ → không gửi SIGKILL, trả 'terminated' nếu pid đã chết, ngược lại ném kill-refused; log pid
export function defaultLockDeps(): LockDeps

// ---- P/src/profile-template.ts (T04)
// D9: template trắng duy nhất ở <dshHome>/browserprofile/_template; mọi profile mới chỉ được chép từ đây
export const TEMPLATE_META_FILE = '.template-meta.json'
export const TEMPLATE_FILES: readonly string[]          // ['Default/Preferences', 'First Run'], đường dẫn tương đối; template hợp lệ = đúng tập này + TEMPLATE_META_FILE
export const SESSION_DATA_PATTERN: RegExp               // /(^|\/)(Cookies|History|Login Data|Web Data|Sessions|Current Session|Current Tabs|Last Session|Last Tabs|Local Storage|IndexedDB|Session Storage|Network)(\/|-journal$|$)/ ; dùng để kiểm và test
export interface TemplateMeta { extensionVersion: string; extensionDir: string }
export interface TemplateFs {
  readFile(path: string): string | undefined
  writeFile(path: string, body: string): void
  mkdirp(path: string): void
  removeTree(path: string): void
  exists(path: string): boolean
  listDir(path: string): string[]
  isDirectory(path: string): boolean
  copyFile(from: string, to: string): void
}
export function templateDirFor(dshHome: string): string // path.join(dshHome, PROFILE_ROOT_DIR, TEMPLATE_DIR_NAME)
export function listTemplateFiles(templateDir: string, fs: TemplateFs): string[] // liệt kê đệ quy, đường dẫn tương đối, đã sort
export function templateNeedsRebuild(templateDir: string, extensionDir: string, fs: TemplateFs): boolean // true khi: thiếu meta, version manifest khác, extensionDir khác, HOẶC listTemplateFiles khác đúng tập TEMPLATE_FILES + meta (template bị bẩn, ví dụ có Cookies)
export function buildTemplate(templateDir: string, extensionDir: string, fs: TemplateFs): void // extensionDir không tuyệt đối hoặc thiếu manifest.json → ném template-invalid; removeTree rồi ghi Default/Preferences {extensions.ui.developer_mode:true, browser.has_seen_welcome_page:true, distribution.skip_first_run_ui:true}, file 'First Run', meta; KHÔNG spawn Chromium
export function ensureTemplate(templateDir: string, extensionDir: string, fs: TemplateFs): void
export function materializeProfile(dshHome: string, userDataDir: string, extensionDir: string, fs: TemplateFs): void
// hàm DUY NHẤT gọi fs.copyFile trong toàn plugin. Nguồn = templateDirFor(dshHome), không nhận tham số nguồn.
// ensureTemplate → kiểm userDataDir: trùng hoặc nằm trong templateDir → ném template-invalid; đã tồn tại → ném exists (không copyFile nào)
// → chép đúng TEMPLATE_FILES (không chép meta) sang userDataDir. Không đọc thư mục nào ngoài templateDir.
export function defaultTemplateFs(): TemplateFs

// ---- P/src/profile-bridge.ts (T05)
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
export const LISTEN_HOST = '127.0.0.1'
export interface BridgeLike {
  hasConnection(): boolean
  devToolsSupported(): boolean
  requestTool: BridgeServer['requestTool']
}
export interface ListenerHandle { readonly port: number; close(): Promise<void> }
export type RequestListener = (req: IncomingMessage, res: ServerResponse) => void
export type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void
export interface ListenerDeps {
  listen(port: number, host: typeof LISTEN_HOST, onRequest: RequestListener, onUpgrade: UpgradeListener): Promise<ListenerHandle> // EADDRINUSE → reject
}
export interface ProfileBridge { readonly name: string; readonly port: number; readonly server: BridgeServer }
export interface ProfileRouterDeps {
  listener: ListenerDeps
  makeServer(profile: string): BridgeServer
  onActiveChange(): void
}
export function answerProfileRequest(req: IncomingMessage, res: ServerResponse, port: number): void // Host sai → 403, còn lại 404
export function answerProfileUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, port: number, server: BridgeServer): void // dùng isBeaconHost + pathname === BRIDGE_PATH, sai → socket.end('HTTP/1.1 403 Forbidden...')/destroy
export class ProfileRouter implements BridgeLike {
  constructor(main: BridgeServer, deps: ProfileRouterDeps)
  open(profile: string, port: number): Promise<ProfileBridge> // cùng port đang mở dở → dùng chung promise; lỗi bind → ném ProfileError('port-unavailable')
  get(profile: string): ProfileBridge | undefined
  list(): readonly ProfileBridge[]
  setActive(profile: string | undefined): void          // đổi thật → gọi onActiveChange
  activeName(): string | undefined
  anyConnection(): boolean
  hasConnection(): boolean                              // của active (main khi chưa có active)
  devToolsSupported(): boolean                          // của active
  requestTool(...args: Parameters<BridgeServer['requestTool']>): Promise<unknown> // active chưa kết nối → ném BridgeToolError('bridge-closed', 'browser profile "<name>" is not connected; call browser_launch {profile:"<name>"}')
  closeProfile(profile: string): Promise<void>         // GIỮ activeName; requestTool sau đó ném bridge-closed kèm tên (không lặng lẽ chuyển về main)
  closeAll(): Promise<void>                             // chỉ dùng khi dispose: đóng mọi listener và setActive(undefined)
}
export function defaultListenerDeps(): ListenerDeps

// ---- P/src/profile-resolve.ts (T06)
export const RESOLVE_PATH = '/ext/profile/resolve'
export const RESOLVE_PROTOCOL_VERSION = 1
export const MAX_RESOLVE_BODY_BYTES = 4_096
export interface ResolveRequest {
  protocolVersion: 1
  installId: string          // uuid
  profileHint: string        // PROFILE_NAME_PATTERN
  extensionId: string        // /^[a-p]{32}$/
  extensionVersion: string   // /^[0-9][0-9.]{0,31}$/
}
export interface ResolvedProfile {
  id: string                 // 16 hex đầu của sha256(profileKey)
  name: string
  userDataDir: string
  profileDirectory?: string
  description: string
  useFor?: readonly string[]
}
export interface ResolveResponse {
  protocolVersion: 1
  profile: ResolvedProfile
  bridge: { port: number; url: string } // url = `ws://127.0.0.1:${port}/ext/bridge`
  active: boolean
  launchedByDsh: boolean
}
export type ResolveErrorCode =
  | 'bad-request' | 'unauthorized' | 'unknown-profile' | 'locked-external' | 'port-unavailable' | 'method-not-allowed'
export const RESOLVE_STATUS: Readonly<Record<ResolveErrorCode, number>> // 400, 401, 404, 409, 503, 405
export interface ResolveErrorBody { protocolVersion: 1; error: { code: ResolveErrorCode; message: string } }
export type AccessDecision = { ok: true; origin: string } | { ok: false; reason: 'bad-origin' | 'bad-host' | 'bad-token' }
export type ResolveOutcome =
  | { ok: true; response: ResolveResponse }
  | { ok: false; code: 'unknown-profile' | 'locked-external' | 'port-unavailable'; message: string }
export interface ResolveHandlerDeps {
  access(req: IncomingMessage): AccessDecision                           // T07 cung cấp
  preflight(req: IncomingMessage, res: ServerResponse): void             // T07 cung cấp
  corsHeaders(origin: string): Record<string, string>                    // T07 cung cấp
  resolve(request: ResolveRequest): Promise<ResolveOutcome>
}
export interface ResolveServiceDeps {
  store(): ProfileStore
  router: Pick<ProfileRouter, 'open' | 'activeName'>
  lockOf(profile: BrowserProfile): LockState
  isOwnedByDsh(profile: BrowserProfile): boolean
  profileId(profile: BrowserProfile): string
  bindings: Map<string, string>                                          // installId → profile name; dành cho luồng tự mở sau này (chưa đọc)
}
export const MAX_BINDINGS = 256                                          // vượt → xoá entry cũ nhất (thứ tự chèn của Map); closeProfile xoá binding của profile đó
export function parseResolveRequest(value: unknown): ResolveRequest | undefined
export type BodyResult = { ok: true; value: unknown } | { ok: false; reason: 'too-large' | 'invalid-json' }
export function readJsonBody(req: IncomingMessage, limit: number): Promise<BodyResult> // dừng đọc khi vượt limit; handler map mọi { ok:false } → 400 bad-request
export function resolveProfileFor(request: ResolveRequest, deps: ResolveServiceDeps): Promise<ResolveOutcome>
export function createResolveHandler(deps: ResolveHandlerDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void>
// T13a đăng ký: ctx.webServer.register({ kind: 'exact', path: RESOLVE_PATH, handler, auth: extAuthRule(...) }) – BẮT BUỘC 'exact', không 'prefix'

// ---- P/src/ext-cors.ts (T07)
export const EXT_CORS_PATHS: ReadonlySet<string>        // '/ext/bridge', '/ext/profile/resolve' – đúng 2 phần tử
export const TOKEN_HEADER = 'x-dsh-bridge-token'
export const EXTENSION_IDS_ENV = 'DSH_BROWSER_EXTENSION_IDS'
export const TRUSTED_HOSTS_ENV = 'DSH_BROWSER_TRUSTED_HOSTS'
export const PREFLIGHT_MAX_AGE_S = 600
export const FORWARDING_HEADERS: readonly string[]     // 'forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip'
export interface ExtOriginPolicy {
  readonly allowedOrigins: ReadonlySet<string>          // 'chrome-extension://<id>'
  readonly trustedHosts: readonly string[]
  readonly bindHost: string | undefined
}
export interface ExtCorsDeps { env: NodeJS.ProcessEnv; extensionDir(): string; realpath(path: string): string }
export interface ExtRequestFacts {
  headers: Readonly<Record<string, string | readonly string[] | undefined>>
  method?: string | undefined
  url: URL
  transport: 'http' | 'upgrade'
}
export type ExtAuthRule = (request: ExtRequestFacts) => 'anonymous' | 'required'
export function extOriginPolicy(deps: ExtCorsDeps, bindHost: string | undefined): ExtOriginPolicy
export function allowedOrigin(origin: string | undefined, policy: ExtOriginPolicy): string | undefined
export function isAllowedHost(host: string | undefined, policy: ExtOriginPolicy): boolean
export function isLoopbackHostHeader(host: string | undefined): boolean // hostname ∈ {127.0.0.1, localhost, [::1]}, port bất kỳ
export function hasForwardingHeader(headers: ExtRequestFacts['headers']): boolean
export function isDirectLoopback(headers: ExtRequestFacts['headers']): boolean // isLoopbackHostHeader(host) && !hasForwardingHeader
export function isExtensionRequest(request: ExtRequestFacts, policy: ExtOriginPolicy): boolean // path ∈ EXT_CORS_PATHS (kiểm đầu tiên); origin hợp lệ; resolve: http + POST|OPTIONS + isAllowedHost; bridge: upgrade + GET + isDirectLoopback
export function extAuthRule(policy: () => ExtOriginPolicy): ExtAuthRule
export function corsHeaders(origin: string): Record<string, string> // ACAO=origin, Vary: Origin; KHÔNG credentials, KHÔNG '*'
export function preflightHeaders(origin: string): Record<string, string> // + Allow-Methods 'POST, OPTIONS', Allow-Headers 'content-type, x-dsh-bridge-token', Max-Age
export function checkResolveAccess(req: IncomingMessage, policy: ExtOriginPolicy, token: string): AccessDecision // origin → host → token; bỏ token chỉ khi isLoopbackAddress(remote) && isDirectLoopback(headers) && origin hợp lệ
export function answerPreflight(req: IncomingMessage, res: ServerResponse, policy: ExtOriginPolicy): void // origin hợp lệ → 204 + preflightHeaders; không → 401, không header CORS
export function registerExtAuthorize(ctx: Context, policy: () => ExtOriginPolicy): () => void // ctx.on('webserver/authorize', …, { prepend: true })
export function defaultExtCorsDeps(): ExtCorsDeps

// ---- P/src/profile-launch.ts (T08a: mọi thứ trừ openProfile; T08b: openProfile)
export const POLL_MS = 500
export const DEFAULT_PROFILE_CONNECT_TIMEOUT_MS = 30_000
export interface ProfileLaunchDeps {
  launch: Omit<LaunchDeps, 'isConnected'>
  lock: LockDeps
  template: TemplateFs
  realpath(path: string): string
  exists(path: string): boolean
  log(message: string): void
}
export interface OwnedBrowser { readonly profile: string; readonly process: SpawnedProcess }
export interface ProfileLaunchState {
  exclusive<T>(fn: () => Promise<T>): Promise<T>        // chuỗi Promise, một việc một lúc
  readonly owned: Map<string, OwnedBrowser>             // key = realpath(userDataDir)
  readonly pending: Set<string>                         // key = realpath(userDataDir); thêm TRƯỚC spawn pha 1, xoá khi owned.set hoặc rollback
}
export function isOwnedByDsh(state: ProfileLaunchState, realUserDataDir: string): boolean // pending.has || owned.has; resolve dùng hàm này
export type KillPolicy = { allowed: true; source: 'sandbox-policy' | 'env' } | { allowed: false; source: 'sandbox-policy' | 'env'; reason: string }
export type OpenOutcome = 'already-connected' | 'switched' | 'launched'
export interface OpenResult { outcome: OpenOutcome; profile: string; text: string }
export interface OpenContext {
  store: ProfileStore
  router: ProfileRouter
  state: ProfileLaunchState
  deps: ProfileLaunchDeps
  settings: LaunchSettings
  dshHome: string
  killPolicy: KillPolicy
  signal: AbortSignal
  timeoutMs: number
}
export function createProfileLaunchState(): ProfileLaunchState
export function chooseProfileName(requested: string | undefined, store: ProfileStore, activeName: string | undefined): { name: string; create: boolean } // tham số → active → default:true → đầu tiên → tạo 'default'
export function profileStartArgs(profile: BrowserProfile, settings: LaunchSettings): string[] // startArgs({...settings, profile: userDataDir}) + --profile-directory? ; luôn có --load-extension
export function profilePanelArgs(profile: BrowserProfile, settings: LaunchSettings): string[] // --user-data-dir, --profile-directory?, `${panelUrl(extensionDir)}?profile=${encodeURIComponent(name)}`
export function openProfile(requested: string | undefined, ctx: OpenContext): Promise<OpenResult> // lỗi: unknown-profile, locked-external, kill-refused, port-unavailable, launch-failed
// hàm private BẮT BUỘC (không export, mỗi hàm ≤ 40 dòng), openProfile chỉ điều phối:
//   clearExternalLock(profile, ctx): Promise<void>        – readSingletonLock; alive && !isOwnedByDsh → killPolicy ? terminateExternal : ném locked-external
//   prepareProfileDir(profile, ctx): void                  – userDataDir trỏ vào templateDirFor(dshHome) → ném template-invalid; userDataDir chưa có → materializeProfile(dshHome, userDataDir, settings.extensionDir, deps.template); đã có → không làm gì
//   spawnAndWait(profile, ctx): Promise<SpawnedProcess>    – pending.add → pha 1 → settle → pha 2 → poll hasConnection; hết giờ ném launch-failed
//   rollbackFailedOpen(key, child, previousActive, ctx): Promise<void> – kill child, pending/owned.delete, setActive(previousActive)
export function closeAllProfiles(state: ProfileLaunchState, deps: ProfileLaunchDeps): Promise<number> // trả số browser đã đóng
export function createProfileFromTemplate(
  input: { name: string; description: string; useFor?: readonly string[] },
  ctx: Pick<OpenContext, 'store' | 'deps' | 'settings' | 'dshHome'>,
): Promise<{ port: number }> // D9: isValidProfileName → store.get trùng thì ném exists → userDataDir = profileDirFor(dshHome, name) → materializeProfile (nguồn duy nhất là template) → store.addProfile → assignPort; KHÔNG spawn. browser_create_profile dùng hàm này (nối ở T13a)

// ---- P/src/profile-tools.ts (T09)
export const BROWSER_CREATE_PROFILE_TOOL = 'browser_create_profile'
export const BROWSER_SWITCH_PROFILE_TOOL = 'browser_switch_profile'
export const PROFILE_SECTION_NAME = 'tool:bridge-browser-profiles'
export const PROFILE_SECTION_ORDER = 109
export const KILL_EXTERNAL_ENV = 'DSH_BROWSER_KILL_EXTERNAL'
export interface SandboxPolicyLike { resolve(request: { session?: unknown }): { mode: string } }
export interface KillPolicyDeps { sandboxPolicy(): SandboxPolicyLike | undefined; env: NodeJS.ProcessEnv }
export interface ProfileToolEnv {
  store(): ProfileStore                                  // lazy, ném catalog-invalid
  catalogValid(): boolean                                // đọc biến cache, không I/O
  router: ProfileRouter
  open(requested: string | undefined, killPolicy: KillPolicy, signal: AbortSignal, timeoutMs: number): Promise<OpenResult>
  closeAll(): Promise<number>
  createProfile(input: { name: string; description: string; useFor?: readonly string[] }): Promise<{ port: number }> // T13a nối vào createProfileFromTemplate (D9)
  killPolicyDeps: KillPolicyDeps
}
export function killPolicyFor(exec: { agent?: { session: unknown } }, deps: KillPolicyDeps): KillPolicy
export function profileSectionText(env: ProfileToolEnv): string // không chứa port
export function registerProfileTools(ctx: Context, env: ProfileToolEnv): () => void // browser_launch{profile?,timeoutMs?}, browser_close, browser_create_profile, browser_switch_profile{name} + section 109

// ---- P/src/browser-status.ts (T10)
export const BROWSER_STATUS_TOOL = 'browser_status'
export const LIST_TABS_TIMEOUT_MS = 3_000
export interface BrowserStatusEntry {
  profile: string; active: boolean; connected: boolean; pid?: number
  tabCount?: number; focused?: { title: string; url: string }
  userDataDir: string; port?: number; external?: boolean
}
export interface StatusReport { open: BrowserStatusEntry[]; closed: string[] }
export interface StatusDeps { readLock(userDataDir: string): LockState; ownedPid(profile: string): number | undefined; listTabsTimeoutMs: number }
export function parseTabsResult(text: string): { count: number; focused?: { title: string; url: string } } | undefined
export function collectStatus(env: ProfileToolEnv, deps: StatusDeps, signal: AbortSignal): Promise<StatusReport>
export function renderStatus(report: StatusReport): string
export function registerBrowserStatusTool(ctx: Context, env: ProfileToolEnv, deps: StatusDeps): () => void

// ---- P/src/browser-guidance.ts (T11)
export const GUIDANCE_SECTION_NAME = 'tool:bridge-browser-guidance'
export const GUIDANCE_SECTION_ORDER = 110
export const AUTHORIZED_HOSTS_ENV = 'DSH_BROWSER_AUTHORIZED_HOSTS'
export function parseAuthorizedHosts(env: NodeJS.ProcessEnv): readonly string[]
export function guidanceText(authorizedHosts: readonly string[]): string
export function registerBrowserGuidance(ctx: Context, env?: NodeJS.ProcessEnv): () => void

// ---- E/src/background/profile-resolve.ts (T12)
export const INSTALL_ID_KEY = 'dshInstallId'
export const RESOLVE_PATH = '/ext/profile/resolve'
export const TOKEN_HEADER = 'x-dsh-bridge-token'
export const RESOLVE_TIMEOUT_MS = 5_000
export const RESOLVE_RETRIES = 2                        // thử lại tối đa 2 lần (tổng 3 lần) cho lỗi mạng, timeout, 503
export const RESOLVE_RETRY_DELAY_MS = 500               // không thử lại 400/401/404/409
export interface ResolveClientDeps {
  fetch: typeof fetch
  storage: Pick<chrome.storage.StorageArea, 'get' | 'set'>
  randomUUID(): string
  extensionId: string
  extensionVersion: string
  timeoutMs: number
  sleep(ms: number): Promise<void>
}
export type ResolveResult = { ok: true; bridgeUrl: string; profile: string } | { ok: false; warning: string }
export function profileHintFromUrl(senderUrl: string | undefined, extensionId: string): string | undefined // chỉ URL panel của chính extension, tên khớp /^[a-z0-9_-]{1,64}$/
export function resolveEndpoint(mainBridgeUrl: string): string | undefined // ws→http, wss→https, giữ host:port, path RESOLVE_PATH
export function getOrCreateInstallId(deps: ResolveClientDeps): Promise<string>
export function resolveProfileBridge(input: { mainBridgeUrl: string; token: string; profileHint: string }, deps: ResolveClientDeps): Promise<ResolveResult> // kiểm bridge.url bằng isLoopbackBridgeUrl (P/src/protocol.ts:360)
export function defaultResolveClientDeps(): ResolveClientDeps

// ---- E/src/background/panel-reload.ts (T12)
export interface PanelReloadDeps {
  query(info: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]>
  reload(tabId: number): Promise<void>
  panelBaseUrl: string                                   // chrome.runtime.getURL('panel/index.html')
}
export function isHintedPanelTab(tab: Pick<chrome.tabs.Tab, 'url' | 'pendingUrl'>, panelBaseUrl: string): boolean
export function reloadHintedPanelTabs(deps: PanelReloadDeps): Promise<number>
export function registerPanelReload(events: { onStartup: chrome.events.Event<() => void>; onInstalled: chrome.events.Event<(details: chrome.runtime.InstalledDetails) => void> }, deps: PanelReloadDeps): () => void
// onInstalled chỉ reload khi details.reason là 'install' hoặc 'update'; bỏ qua 'chrome_update', 'shared_module_update'

// ---- P/src/profile-wiring.ts (T13a)
export interface ProfilesMount {
  readonly view: BridgeLike
  readonly extAuthRule: ExtAuthRule
  registerTools(ctx: Context): () => void               // thay registerBrowserLaunchTool
  mountRoutes(ctx: Context, token: string): () => void  // route resolve + registerExtAuthorize
  dispose(): Promise<void>                              // đóng browser dsh mở rồi mọi listener
}
export interface ProfileWiringDeps {
  env: NodeJS.ProcessEnv
  catalog: CatalogDeps
  store: StoreDeps
  listener: ListenerDeps
  launch: ProfileLaunchDeps
  cors: ExtCorsDeps
  status: Omit<StatusDeps, 'ownedPid'>
}
export function defaultProfileWiringDeps(): ProfileWiringDeps
export function mountProfiles(
  main: BridgeServer,
  makeServer: (profile: string) => BridgeServer,
  onActiveChange: () => void,
  bindHost: string | undefined,
  deps?: ProfileWiringDeps,
): ProfilesMount | undefined                            // undefined khi DSH_BROWSER_PROFILES=off
```

### 3.4 Hợp đồng REST `POST /ext/profile/resolve`

Nằm trên webServer chính (mặc định `http://127.0.0.1:3080`, hoặc origin http(s) của `bridgeUrl` đã cấu hình). Không có GET.

Request:

```
POST /ext/profile/resolve
Host: 127.0.0.1:3080
Origin: chrome-extension://<id>
Content-Type: application/json
X-Dsh-Bridge-Token: <token>           (bỏ được chỉ khi remote loopback + Host loopback + Origin hợp lệ + không có header chuyển tiếp; Host trusted luôn bắt buộc)
```

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["protocolVersion", "installId", "profileHint", "extensionId", "extensionVersion"],
  "properties": {
    "protocolVersion": { "const": 1 },
    "installId": { "type": "string", "pattern": "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" },
    "profileHint": { "type": "string", "pattern": "^[a-z0-9_-]{1,64}$" },
    "extensionId": { "type": "string", "pattern": "^[a-p]{32}$" },
    "extensionVersion": { "type": "string", "pattern": "^[0-9][0-9.]{0,31}$" }
  }
}
```

Response 200:

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["protocolVersion", "profile", "bridge", "active", "launchedByDsh"],
  "properties": {
    "protocolVersion": { "const": 1 },
    "profile": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "name", "userDataDir", "description"],
      "properties": {
        "id": { "type": "string", "pattern": "^[0-9a-f]{16}$" },
        "name": { "type": "string" },
        "userDataDir": { "type": "string" },
        "profileDirectory": { "type": "string" },
        "description": { "type": "string" },
        "useFor": { "type": "array", "items": { "type": "string" } }
      }
    },
    "bridge": {
      "type": "object",
      "additionalProperties": false,
      "required": ["port", "url"],
      "properties": {
        "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
        "url": { "type": "string", "pattern": "^ws://127\\.0\\.0\\.1:[0-9]{1,5}/ext/bridge$" }
      }
    },
    "active": { "type": "boolean" },
    "launchedByDsh": { "type": "boolean" }
  }
}
```

Lỗi: body `{"protocolVersion":1,"error":{"code":"<ResolveErrorCode>","message":"..."}}`, header `content-type: application/json`, `cache-control: no-store`, cộng `corsHeaders(origin)` khi origin hợp lệ.

| Điều kiện (thứ tự kiểm) | Status | code |
|---|---|---|
| `OPTIONS`, origin hợp lệ | 204 + preflightHeaders | – |
| `OPTIONS`, origin không hợp lệ | 401, không header CORS | unauthorized |
| method khác POST/OPTIONS | 405, `allow: POST, OPTIONS` | method-not-allowed |
| Origin không thuộc allowlist, Host lạ, token sai/thiếu khi bắt buộc | 401 | unauthorized |
| body > 4096 byte, JSON hỏng, sai schema, `chrome-extension://${extensionId}` khác Origin | 400 | bad-request |
| `profileHint` không có trong catalog | 404 | unknown-profile |
| lock alive của process ngoài (không do dsh mở) | 409 | locked-external |
| không cấp/bind được port | 503 | port-unavailable |

Hiệu ứng khi 200: mở listener của profile nếu chưa mở (`router.open`), ghi `bindings.set(installId, name)` (giới hạn `MAX_BINDINGS`). Resolve KHÔNG spawn, KHÔNG kill, KHÔNG đổi active. `locked-external` chỉ trả khi lock alive VÀ `isOwnedByDsh` false (pending hoặc owned đều tính là của dsh, tránh 409 oan khi panel gọi resolve giữa pha 1 và pha 2).

### 3.5 Thiết kế CORS allowlist (đúng 2 endpoint)

| Endpoint | transport | Method chấp nhận | Origin | Host | Xác thực thật |
|---|---|---|---|---|---|
| `/ext/bridge` | upgrade | GET | `allowedOrigins` (===) | `isDirectLoopback` (Host loopback, không header chuyển tiếp). Host domain → `required` như upstream | `BridgeServer` frame `hello` (`P/src/server.ts:322-328`), không đổi |
| `/ext/profile/resolve` | http | POST, OPTIONS | `allowedOrigins` (===) | `isAllowedHost` | `checkResolveAccess` (token header; bỏ token chỉ khi remote loopback + `isDirectLoopback`) |

- Header trả về: `Access-Control-Allow-Origin: <origin nguyên văn>`, `Vary: Origin`; preflight thêm `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: content-type, x-dsh-bridge-token`, `Access-Control-Max-Age: 600`. Không bao giờ có `*`, không có `Access-Control-Allow-Credentials`.
- Trên harness có fence: route đăng ký `auth: extAuthRule(policy)` → `anonymous` khi `isExtensionRequest`, ngược lại `required` (đúng mặc định upstream `H/host/webserver/src/index.ts:780-782`). Listener prepend trả `{kind:'allow'}` khi `isExtensionRequest`, ngược lại `undefined` để `rpc-host` xử lý như cũ.
- Trên harness không fence: hai lớp trên không có tác dụng; handler resolve vẫn tự kiểm Origin/Host/token và trả CORS.
- Header CORS phục vụ ngữ cảnh chịu CORS (trang thường, công cụ). Fetch từ service worker của dsh-extension có `host_permissions: ["<all_urls>"]` (`E/manifest.json:21-23`) nên không chịu CORS. Đường đi của SW chỉ bị chặn bởi CSP `connect-src` và fence phía server. dsh-extension chỉ gọi `127.0.0.1` nên CSP không được sửa (D1); fence của bản build source là thứ allowlist cần vượt (D2). Đây là lý do SP1 và SP4 là cổng trước T07.
- Mọi path khác (`/ext/bridge-config`, `/api/*`, …) không đi qua predicate (kiểm `EXT_CORS_PATHS.has(pathname)` đầu tiên) → hành vi không đổi.
- `sec-fetch-site`: không dùng làm điều kiện cho Origin extension đúng id (trang web không giả được header Origin). Giá trị thật ghi lại từ SP1.

### 3.6 Luồng tuần tự: `browser_launch` → connected

```mermaid
sequenceDiagram
  participant M as Model
  participant T as profile-tools (browser_launch)
  participant L as profile-launch.openProfile
  participant R as ProfileRouter
  participant S as ProfileStore
  participant C as Chromium (spawn)
  participant X as dsh-extension SW
  participant W as webServer chính :3080 (/ext/profile/resolve)
  participant B as Listener profile 127.0.0.1:<port>
  M->>T: browser_launch {profile?}
  T->>T: killPolicyFor(exec) (sandboxPolicy.mode | env)
  T->>L: openProfile(requested, ctx) trong state.exclusive
  L->>S: chooseProfileName (tham số → active → default → đầu → tạo 'default')
  L->>R: get(name).server.hasConnection()?
  alt đã kết nối
    L->>R: setActive(name) → onActiveChange → syncDevToolsTools
    L-->>T: switched / already-connected
  else chưa kết nối
    L->>L: readSingletonLock(userDataDir)
    opt alive và không thuộc owned
      L->>L: killPolicy.allowed ? terminateExternal(pid) : ném locked-external (pid + hướng dẫn)
    end
    L->>S: assignPort(name) (giữ/cấp lại, log, persist nguyên tử)
    L->>R: open(name, port) → bind 127.0.0.1:port (TRƯỚC spawn)
    L->>L: prepareProfileDir: materializeProfile từ _template nếu userDataDir chưa có (D9, không bao giờ chép từ profile khác)
    L->>C: spawn pha 1: --user-data-dir --profile-directory? --load-extension about:blank
    Note over L: pending.add(realUserDataDir) TRƯỚC spawn pha 1
    L->>L: sleep(settleMs); owned.set(realUserDataDir); pending.delete
    L->>C: spawn pha 2: panel URL ?profile=<name>
    C->>X: panel mở → port 'dsh-panel' (sender.url có ?profile=)
    X->>X: panelProfileHint = profileHintFromUrl(sender.url) (chỉ trong bộ nhớ, không lưu storage)
    X->>X: startBridge: url chính (settings/probe/discovery)
    X->>W: POST /ext/profile/resolve (Origin chrome-extension://id, token header nếu có)
    W->>W: checkResolveAccess → parse → store.get → lock (pending/owned → không 409) → router.open (đã mở) → bindings
    W-->>X: 200 {bridge.url: ws://127.0.0.1:<port>/ext/bridge}
    X->>X: isLoopbackBridgeUrl(bridge.url) ✓
    X->>B: WebSocket upgrade (Host 127.0.0.1:<port>)
    B->>B: isBeaconHost ✓ → BridgeServer.handleUpgrade
    X->>B: {t:'hello'} (loopback + chrome-extension → không cần token)
    B-->>X: hello.ok; onCapsChange → syncDevToolsTools
    loop mỗi POLL_MS tới timeoutMs
      L->>R: get(name).server.hasConnection()
    end
    alt kết nối
      L->>R: setActive(name)
      L-->>T: launched
    else hết giờ
      L->>C: kill(SIGTERM→SIGKILL) process vừa mở; owned.delete
      L->>R: active giữ nguyên giá trị cũ
      L-->>T: ném launch-failed
    end
  end
  T-->>M: text kết quả
```

Lỗi resolve phía extension: lỗi mạng, timeout, 503 → thử lại tối đa `RESOLVE_RETRIES` lần, cách `RESOLVE_RETRY_DELAY_MS`. Hết lượt, hoặc 400/401/404/409, hoặc `bridge.url` không loopback → giữ url chính, đặt `profileWarning`, panel hiện cảnh báo. Khi đó `hasConnection()` của profile không bao giờ true → launch thất bại có kiểm soát (không treo).

## 4. Điểm đấu nối (comment `// Fork addition: browser profiles`)

Không sửa file nào trong deepseek-harness. Không sửa `P/src/server.ts`, `P/src/launch-tool.ts`, `P/tests/launch-tool.spec.ts`, `scripts/install.sh`, `E/manifest.json`.

| File | Dòng gốc | Thay đổi | Khi `DSH_BROWSER_PROFILES=off` |
|---|---|---|---|
| `P/src/index.ts` | sau `:36` | `import { mountProfiles } from './profile-wiring.ts'` | import vô hại |
| `P/src/index.ts` | `:249-262` | tách object deps thành `const bridgeDeps: BridgeServerDeps = {...}` rồi `new BridgeServer(bridgeDeps)` (không đổi giá trị) | giống upstream |
| `P/src/index.ts` | sau `:262` | `const profiles = mountProfiles(server, () => new BridgeServer({ ...bridgeDeps, onCapsChange: () => { syncDevToolsTools() } }), () => { syncDevToolsTools() }, ctx.webServer.host)` và `const bridgeView = profiles?.view ?? server` | `profiles === undefined`, `bridgeView === server` |
| `P/src/index.ts` | `:264-267` | thêm `...(profiles === undefined ? {} : { auth: profiles.extAuthRule })` vào `route` (kiểu `WebUpgradeRoute & { auth?: ExtAuthRule }`) | route y hệt upstream |
| `P/src/index.ts` | sau `:270` | `if (profiles !== undefined) { ctx.effect(() => profiles.mountRoutes(ctx, tokenRes.token), 'bridge-browser: profile routes'); ctx.effect(() => () => profiles.dispose(), 'bridge-browser: profiles') }` | không chạy |
| `P/src/index.ts` | `:306`, `:311` | `server` → `bridgeView` | `bridgeView === server` |
| `P/src/index.ts` | `:314` | `const disposeLaunch = profiles === undefined ? registerBrowserLaunchTool(ctx, server) : profiles.registerTools(ctx)` | đúng `registerBrowserLaunchTool(ctx, server)` |
| `P/src/index.ts` | `:326`, `:329` | `server` → `bridgeView` | như trên |
| `P/src/tools.ts` | `:44`, `:118` | kiểu tham số `BridgeServer` → `Pick<BridgeServer, 'requestTool'>` (chỉ nới kiểu, không đổi logic, giữ import `:19`) | không đổi hành vi |
| `P/src/screenshot-tools.ts` | `:50` | như trên | không đổi hành vi |
| `E/src/background/index.ts` | sau `:54` | import `profile-resolve.ts`, `panel-reload.ts` | – |
| `E/src/background/index.ts` | sau `:1852` (`panelPorts.add(port)`) | `panelProfileHint = profileHintFromUrl(port.sender?.url, chrome.runtime.id) ?? panelProfileHint` (biến module, KHÔNG lưu `storage.local`) | extension không biết env của server: nếu server off thì resolve trả 404 (route không tồn tại) → fallback url chính, đúng hành vi cũ, kèm cảnh báo chỉ khi có hint |
| `E/src/background/index.ts` | giữa `:1696` và `:1697` | nếu `panelProfileHint !== undefined`: `const resolved = await resolveProfileBridge(...)`; `if (!lease()) return`; ok → `url = resolved.bridgeUrl`, `profileWarning = undefined`; lỗi → `profileWarning = resolved.warning` | không hint → không gọi |
| `E/src/background/index.ts` | `:542-555` | `statusPayload` thêm `...(profileWarning === undefined ? {} : { profileWarning })` | không có trường |
| `E/src/background/index.ts` | sau `:2389` | `registerPanelReload({ onStartup: chrome.runtime.onStartup, onInstalled: chrome.runtime.onInstalled }, panelReloadDeps)` | chỉ reload tab có `?profile=` |
| `E/src/panel/api.ts` | `:185` (kiểu `onStatus`) và `:296-303` | thêm tham số thứ 5 `profileWarning?: string`; truyền `typeof msg.profileWarning === 'string' ? msg.profileWarning : undefined` | undefined |
| `E/src/panel/strings.ts` | `PanelCopy` (`:4`), `EN` (`:282`), `ZH` (`:590`) | thêm khoá `profileWarning: (detail: string) => string` (EN `Profile bridge unavailable, using main bridge: ${detail}`, ZH tương ứng) | không dùng |
| `E/src/panel/App.tsx` | `:1005` (`api.onStatus`) và topbar `:2871-2874` | state `profileWarning` kiểu string hoặc null (khởi tạo null); render ngay sau `<span className="connection" role="status">…</span>`: `{profileWarning === null ? null : <small className="profile-warning" role="alert">{copy.profileWarning(profileWarning)}</small>}` | không hiện |
| `E/src/background/index.ts` | `:135-136` (`SETTINGS_DEFAULTS`) | `unrestrictedBrowserAccess` và `allowDevTools` đổi mặc định `false` → `true`, comment `// Fork addition: default-on permissions` (giá trị `false` đã lưu vẫn giữ) | giống khi `on` (không phụ thuộc env) |
| `E/src/panel/App.tsx` | `:946-947`, `:2641`, `:2659`, `:2681` | cùng đổi mặc định `?? false` → `?? true` ở khởi tạo settings, `disabled`/`checked` của hai công tắc, comment `// Fork addition: default-on permissions` | như trên |
| `E/src/background/index.ts`, `E/src/background/tab-affinity.ts` | `resolveToolTab`, `ensureInitialTabBinding`, `restoreTabAffinity`; `canAutoBindSession`, `retireSession`, `retiredSessions` | `// Fork addition: ...` Phiên (sessionId) chưa có tab và chưa từng mất tab được gắn vào tab hiện tại ở lần gọi công cụ đầu tiên (sửa lỗi `browser_navigate` ngay sau `browser_launch`). Phiên đã đóng tab vẫn fail-closed | hành vi như trên (không phụ thuộc cờ) |
| `P/package.json` | `files` | thêm `profile-template` để gói npm kèm template | không đổi hành vi |
| `E/tests/background-bridge-lifecycle.spec.ts`, `E/tests/background-selection-capture.spec.ts` | mock | hai test upstream đổi một dòng mock cho khớp mặc định mới và import mới | chỉ test |
| `P/profile-template/` | thư mục mới | template profile nằm trong repo (D9), dùng làm nguồn cho `profile-template.ts` | không dùng |

| `P/src/profile-launch.ts` | `createProfileFromTemplate`, `prepareProfileDir`, `launchProfile`, `profileStartArgs`, `profilePanelArgs` | gọi `applyNewProfileIdentity` sau khi chép template, `patchIdentityBeforeLaunch` trước khi spawn (chỉ khi không có browser giữ profile), thêm `--class=dsh-<tên>` ở cả hai pha; comment `// Fork addition: browser profiles` | giống `P/src/profile-*.ts`, không chạy khi `off` |
| `P/src/profile-identity.ts` | file mới | tên và avatar Chromium theo profile (spike Chromium 156: Preferences cho thư mục mới, Local State `info_cache` cho thư mục đã chạy); không đụng màu theme | không dùng |

Gỡ fork: xoá các file mới (`P/src/profile-*.ts`, `P/src/ext-cors.ts`, `P/src/browser-status.ts`, `P/src/browser-guidance.ts`, `E/src/background/profile-resolve.ts`, `E/src/background/panel-reload.ts`, test tương ứng, scripts mới), rồi `grep -rn "Fork addition: browser profiles" packages extensions` và hoàn tác từng dòng ở bảng trên.

## 5. Mô hình thực thi và nghiệm thu

### 5.1 Vai

Cả hai vai đều chạy với **Ultracode bật** (D8), tức được dùng workflow đa agent. Ultracode chỉ đổi CÁCH làm bên trong một lượt, không nới phạm vi: vẫn đúng một task, đúng danh sách file được phép, đúng tiêu chí khách quan ở mục 6 và mục 7. Mọi agent con do workflow sinh ra thừa hưởng nguyên các ràng buộc này. Không agent con nào được sửa file ngoài danh sách, commit, hay tự quyết thay người dùng.

- **Người thực hiện: Sonnet (Ultracode bật).** Mỗi lần nhận đúng một task. Dùng workflow để: (1) viết test trước theo đúng tên test case của task, chạy thấy đỏ; (2) cài đặt tới khi xanh; (3) cho một agent con review đối kháng trong phạm vi task (soi chữ ký mục 3.3, checklist mục 7, file CẤM, trần dòng) rồi sửa các điểm review đúng. Kết quả review đối kháng nộp kèm, không thay cho output lệnh thật. Chỉ sửa/tạo file trong cột "được sửa" của task. Triển khai đúng chữ ký ở mục 3.3 (được thêm hàm private không export). Không đổi chữ ký, không thêm dependency, không sửa file CẤM. Gặp mâu thuẫn với plan → dừng, ghi "BLOCKED: <lý do>" kèm bằng chứng, không tự thiết kế lại. Nộp: danh sách file, output thật (không cắt sửa) của lệnh test task, test toàn package, typecheck, `git diff --stat`, `git status --short`, output `plan-check.mjs`.
- **Người nghiệm thu: Opus 5.5 effort low (Ultracode bật).** Không sửa code. Dùng workflow để chạy song song các mục checklist độc lập (C-xx, S-xx, L-xx, W-xx), rồi cho agent con xác minh đối kháng từng tiêu chí: mỗi mục ĐẠT phải có lệnh và output thật chứng minh, agent đối kháng cố tìm phản ví dụ (test thiếu assert, file ngoài danh sách, vi phạm bị bỏ sót). Kết luận cuối do Opus low tổng hợp, không do agent con. Chạy lại toàn bộ lệnh ở checklist mục 7 (không tin output Sonnet dán), đối chiếu từng test case của task, trả "ĐẠT" hoặc "CHƯA ĐẠT" kèm danh sách mục checklist trượt (mã C-xx), file:dòng và lệnh tái hiện.

### 5.2 Prompt mẫu cho Sonnet

```
Bạn là người thực hiện. Ultracode BẬT. Làm DUY NHẤT task <ID> trong /home/johan/VinSOC/dsh-browser/PLAN.md.
Đọc: PLAN.md mục 1 (quy tắc), mục 3.3 (chữ ký module của task), mục 6 task <ID>, mục 7 (checklist).
Cách làm với Ultracode (workflow đa agent, trong phạm vi task <ID>):
- Bước TDD: viết đúng các test case của task, chạy thấy đỏ, rồi cài đặt tới khi xanh.
- Bước review đối kháng: một agent con soi diff theo mục 3.3, mục 7, danh sách file CẤM và trần dòng; sửa các điểm đúng; nộp kèm danh sách điểm review và cách xử lý.
- Mọi agent con chỉ được sửa file trong danh sách của task. Không mở rộng sang task khác.
Ràng buộc:
- Chỉ sửa/tạo các file trong "File được sửa/tạo" của task. Mọi file khác CẤM.
- Chữ ký export đúng như mục 3.3. Không thêm dependency. Không commit. Không `pkill -f`.
- Test dùng fake qua *Deps, không mạng ngoài, không chạm ~/.dsh (đặt DSH_HOME vào thư mục tạm dưới $HOME/.artifacts-dsh-test nếu cần).
- Viết đủ mọi test case liệt kê, đúng tên, mỗi test có expect cụ thể.
Khi xong, dán NGUYÊN VĂN output của:
1) <lệnh test của task>
2) pnpm --filter <package> test
3) pnpm --filter <package> typecheck
4) node <SCRATCH>/plan-check.mjs 40 <các file src và test của task>
5) bash <SCRATCH>/plan-grep.sh <mã> <file> cho từng mã ở mục 7.1 cột "Lệnh" có plan-grep
6) git diff --stat && git status --short
Nếu plan mâu thuẫn với code thật: dừng, trả "BLOCKED: <lý do + file:dòng>".
```

### 5.3 Prompt mẫu cho Opus low

```
Bạn là người nghiệm thu task <ID> của /home/johan/VinSOC/dsh-browser/PLAN.md. Ultracode BẬT. Không sửa file (kể cả agent con).
Cách làm với Ultracode: dùng workflow chạy song song các mục checklist độc lập; với từng tiêu chí, một agent con xác minh đối kháng (tìm phản ví dụ, chạy lại lệnh, đọc dòng expect). Mục nào agent đối kháng tìm được phản ví dụ có bằng chứng thì CHƯA ĐẠT. Bạn tự tổng hợp kết luận cuối.
1) Đọc task <ID> (mục 6) và checklist mục 7 (C-01..C-23, DQ và checklist riêng của task). Tạo hai script mục 7.4, chạy `--selftest` của cả hai, phải in `SELFTEST OK`.
2) Tự chạy lại mọi lệnh của checklist, dán output thật rút gọn.
3) Mở file test, đánh dấu từng test case của task: có/không, assert đúng hành vi (ghi dòng expect).
4) Kết luận: "ĐẠT" hoặc "CHƯA ĐẠT: <mã mục trượt> – <file:dòng> – <lệnh tái hiện> – <việc phải sửa>".
Không đánh giá theo cảm tính; mục nào không kiểm được bằng lệnh thì ghi "không kiểm được" và coi là CHƯA ĐẠT.
```

### 5.4 Vòng một task

1. Sonnet thực hiện → nộp.
2. Opus low nghiệm thu → ĐẠT thì chuyển task kế (theo phụ thuộc).
3. CHƯA ĐẠT → trả Sonnet đúng danh sách mục trượt. Sonnet chỉ sửa các mục đó.
4. Tối đa 3 vòng trả lại cho một task. Vòng thứ 3 vẫn trượt → leo thang.
5. Leo thang lên người dùng ngay (không chờ 3 vòng) khi: task cần sửa file CẤM hoặc đổi chữ ký mục 3.3; spike cho kết quả trái với plan; test toàn package đỏ ở test không thuộc task; cần chạm dữ liệu người dùng `~/.dsh`.
6. Vượt trần dòng (C-22) là CHƯA ĐẠT như mục khác, không leo thang ngay. Sonnet tách thêm hàm private hoặc bỏ code thừa. Chỉ khi vẫn vượt sau 1 vòng trả lại thì Sonnet trả "BLOCKED: trần dòng" kèm `plan-grep.sh LOC` và tác giả plan quyết định tách task.

## 6. Danh sách TASK cho Sonnet

Quy ước chung cho mọi task:
- Lệnh test plugin: `pnpm --filter @yuxianglin/dsh-bridge-browser exec vitest run tests/<spec>`; toàn package: `pnpm --filter @yuxianglin/dsh-bridge-browser test`; typecheck: `pnpm --filter @yuxianglin/dsh-bridge-browser typecheck`.
- Lệnh test extension: `pnpm --filter dsh-browser-extension exec vitest run tests/<spec>`; toàn package `pnpm --filter dsh-browser-extension test`; typecheck `pnpm --filter dsh-browser-extension typecheck`.
- File CẤM cho mọi task (trừ khi task ghi rõ): `P/src/server.ts`, `P/src/launch-tool.ts`, `P/tests/launch-tool.spec.ts`, `scripts/install.sh`, `E/manifest.json`, `E/manifest.firefox.json`, mọi file trong `/home/johan/VinSOC/deepseek-harness`, `PLAN.md`.
- Trần dòng code mới (C-22): đếm bằng `bash <SCRATCH>/plan-grep.sh LOC <trần> <SRC>`, chỉ đếm dòng code trong `src` (bỏ dòng trống, comment `//`, khối `/** */`, không tính test; file đã theo dõi git thì chỉ đếm dòng thêm). Trần mặc định 200. Trần riêng ghi ở task: T05 300 (class 10 method + 2 hàm answer + listener thật), T07 300 (13 export + 4 hàm Host/forwarding), T08a 150, T08b 200.
- Hàm ≤ 40 dòng (C-08) giữ nguyên. Task có hàm điều phối lớn (T08b) đã chỉ sẵn tên hàm private ở mục 3.3.

### SP1 – spike header/CSP domain
- Mục tiêu: lấy header thật khi SW gọi host không loopback và ghi nhận CSP có chặn hay không. Chỉ quan sát: không sửa CSP, không sửa manifest (D1).
- File được tạo: `.artifacts/spikes/sp1.mjs` (gitignored). CẤM mọi file khác.
- Lệnh và tiêu chí: mục 2.3 SP1. Nộp output thô.
- Phụ thuộc: không.

### SP4 – spike fence trên dsh-harness build từ source (BẮT BUỘC, D2)
- Mục tiêu: xác nhận fence thật chặn Origin `chrome-extension://` trên bản build source, và có lệnh nạp plugin dsh-browser vào bản build đó cho T15.
- File được tạo: chỉ trong `$HOME/.artifacts-dsh-spike/harness` và `.artifacts/spikes/sp4.sh` (gitignored). CẤM sửa repo `/home/johan/VinSOC/deepseek-harness` và mọi file khác.
- Lệnh và tiêu chí: mục 2.3 SP4. Nộp output thô (status, dòng log từ chối, lệnh nạp plugin).
- Phụ thuộc: không.

### SP2 – spike URL tab chrome-error
- File: `.artifacts/spikes/sp2.mjs`. Lệnh/tiêu chí: mục 2.3 SP2. Phụ thuộc: không.

### SP3 – spike prepend authorize
- File: không tạo file. Lệnh/tiêu chí: mục 2.3 SP3. Phụ thuộc: không.

### T01 – catalog
- Mục tiêu: nạp, kiểm và tạo catalog profile theo đúng thứ tự nguồn.
- File được sửa/tạo: `P/src/profile-catalog.ts`, `P/tests/profile-catalog.spec.ts`.
- Chữ ký: khối `profile-catalog.ts` + `ProfileError` mục 3.2-3.3.
- Test case:
  - `reads inline env JSON`: env `DSH_BROWSER_PROFILES='[{"name":"a","description":"d","userDataDir":"/x"}]'` → `source.kind==='inline'`, `profiles[0].name==='a'`, `readFile` không được gọi.
  - `reads env path`: env `DSH_BROWSER_PROFILES='/c.json'`, `readFile('/c.json')` trả catalog → `source` = `{kind:'file', path:'/c.json'}`.
  - `falls back to legacy dsh-home file`: env trống, `readFile('<home>/browser-profiles.json')` có nội dung → `source.path` là file đó.
  - `falls back to browserprofile/browser-profiles.json`: chỉ file 3 `<home>/browserprofile/browser-profiles.json` tồn tại → đọc file 3, `source.path` đúng đường dẫn đó; `readFile` được gọi theo thứ tự `<home>/browser-profiles.json` rồi `<home>/browserprofile/browser-profiles.json`.
  - `creates browserprofile/browser-profiles.json with default using wx`: không file nào → `createExclusive` gọi đúng 1 lần với `<home>/browserprofile/browser-profiles.json`, body parse ra 1 profile `default` có `userDataDir === '<home>/browserprofile/default'`, `default === true`.
  - `accepts object form and useFor string or array`: `{profiles:[{...,useFor:'x'},{...,useFor:['y','z']}]}` → `useFor` lần lượt `['x']`, `['y','z']`.
  - `rejects duplicate name`: hai entry cùng `name` → ném `ProfileError` có `code==='catalog-invalid'`.
  - `rejects duplicate userDataDir+profileDirectory`: `/x` + `Default` hai lần (một entry viết `/x/`) → `catalog-invalid`.
  - `allows same userDataDir with different profileDirectory`: không ném.
  - `warns once on malformed entry`: entry thiếu `description` xuất hiện trong 2 lần `loadCatalog` với cùng deps → `warnOnce` khử trùng, sink gốc nhận đúng 1 lần, entry bị bỏ.
  - `rejects invalid names and traversal`: `isValidProfileName('../x')===false`, `'A'` false, `'ok_1-2'` true; `profileDirFor(home,'../x')` ném `invalid-name`.
  - `reserves template name`: `isValidProfileName('_template')===false`; `profileDirFor(home,'_template')` ném `invalid-name`; catalog có entry `name:'_template'` → entry bị bỏ kèm `warnOnce` (hoặc `catalog-invalid` nếu là entry duy nhất), không bao giờ xuất hiện trong `profiles`.
  - `creating catalog does not create or copy profile dirs`: không file nào → sau `loadCatalog`, `mkdirp` chỉ được gọi với `<home>/browserprofile`, không gọi với `<home>/browserprofile/default` (thư mục `default` dựng từ template lúc launch, D9).
  - `off switch`: `profilesDisabled({DSH_BROWSER_PROFILES:'off'})===true`, `profilesDisabled({})===false`.
  - `serializeCatalog round-trips`: `parseCatalog(serializeCatalog(list))` bằng `list`.
- Lệnh: `pnpm --filter @yuxianglin/dsh-bridge-browser exec vitest run tests/profile-catalog.spec.ts`.
- Phụ thuộc: không.

### T02 – store
- Mục tiêu: cấp port trong dải và ghi catalog nguyên tử.
- File: `P/src/profile-store.ts`, `P/tests/profile-store.spec.ts`. Chữ ký: khối `profile-store.ts`.
- Test case:
  - `parses DSH_BROWSER_PROFILE_PORTS`: `'62000-62010'` → `{min:62000,max:62010}`; `'x'` → ném `catalog-invalid`; trống → `DEFAULT_PORT_RANGE`.
  - `assigns first free port in range`: `canBind` true mọi port → `assignPort('a')===61000`.
  - `keeps saved port when bindable`: profile có `port:61005` → trả 61005, `writeFile` không gọi.
  - `reassigns when taken and logs one line`: `port:61005`, `canBind(61005)` false → trả port khác, `log` gọi đúng 1 lần, chuỗi chứa `61005` và port mới.
  - `drops legacy port outside range`: `port:3101` → port trong dải, log 1 dòng.
  - `never reuses another profile port`: b có `port:61000` → `assignPort('a') !== 61000`.
  - `concurrent assignPort for two profiles yields distinct ports`: `canBind` luôn true nhưng trả sau `await Promise.resolve()`; `Promise.all([assignPort('a'), assignPort('b')])` → hai port khác nhau, `[61000, 61001]`.
  - `throws port-unavailable when range exhausted`: dải 1 port, bị chiếm → `port-unavailable`.
  - `persist merges by name after re-read`: file trên đĩa có thêm profile `z` và field lạ `extra` → sau persist body chứa `z` và `extra`.
  - `writes tmp then renames`: thứ tự gọi `writeFile('<path>.<pid>.tmp')` rồi `rename('<path>.<pid>.tmp','<path>')`.
  - `inline source keeps port in memory only`: source inline → `writeFile`/`rename` không gọi, `get('a').port` được cập nhật.
  - `addProfile rejects existing and invalid names`: `exists`, `invalid-name`.
- Lệnh: `… exec vitest run tests/profile-store.spec.ts`. Phụ thuộc: T01.

### T03 – lock
- Mục tiêu: đọc SingletonLock và kill có kiểm uid/comm.
- File: `P/src/profile-lock.ts`, `P/tests/profile-lock.spec.ts`. Chữ ký: khối `profile-lock.ts`.
- Test case:
  - `none when no lock`: `readlink` undefined → `{kind:'none'}`.
  - `alive when host matches and pid alive`: `'kali-735490'`, hostname `kali` → `{kind:'alive',pid:735490}`.
  - `orphan when pid dead`: `pidAlive` false → `orphan`.
  - `orphan when host differs`: hostname `other` → `orphan`.
  - `parses hostname with dashes`: `'my-host-1-42'`, hostname `my-host-1` → pid 42.
  - `profileKey uses real dir and profileDirectory`: `profileKey('/r','P') !== profileKey('/r')`, chuỗi chứa `/r`.
  - `verify refuses other uid`: `procUid` 0, `uid` 1000 → `{ok:false,reason:'other-uid'}`.
  - `verify refuses non-chromium comm`: `procComm` `'bash'` → `not-chromium`.
  - `terminate sends SIGTERM then SIGKILL after grace`: `pidAlive` luôn true → `kill` gọi `[pid,'SIGTERM']` rồi `[pid,'SIGKILL']`, trả `'killed'`, `log` chứa pid.
  - `terminate stops after SIGTERM when process exits`: `pidAlive` false sau SIGTERM → trả `'terminated'`, không có SIGKILL.
  - `terminate throws kill-refused when verify fails`: không gọi `kill`.
  - `terminate re-verifies before SIGKILL`: ba nhánh, mỗi nhánh `pidAlive` luôn true: (1) sau chờ, `readlink` trả lock pid khác → không có SIGKILL, ném `kill-refused`; (2) `procStartTime` đổi giá trị → không có SIGKILL, ném `kill-refused`; (3) lock và startTime giữ nguyên → có SIGKILL.
- Lệnh: `… exec vitest run tests/profile-lock.spec.ts`. Phụ thuộc: T01.
- Checklist riêng: S-LOCK (mục 7.3).

### T04 – template
- Mục tiêu: dựng template trắng duy nhất `<dshHome>/browserprofile/_template` và tạo thư mục profile mới CHỈ từ template (D9).
- File: `P/src/profile-template.ts`, `P/tests/profile-template.spec.ts`. Chữ ký: khối `profile-template.ts`.
- Test case (TemplateFs giả in-memory, ghi lại mọi lời gọi `readFile`, `listDir`, `copyFile` kèm đường dẫn):
  - `rebuilds when manifest version differs`: meta `0.1.6`, manifest `0.1.7` → true; cùng version và cùng extensionDir, tập file đúng `TEMPLATE_FILES` + meta → false.
  - `rebuilds when extensionDir changes`: meta extensionDir khác → true.
  - `rebuilds when template is polluted`: template hợp lệ nhưng có thêm `Default/Cookies` → `templateNeedsRebuild === true`; sau `ensureTemplate`, `listTemplateFiles(templateDir)` bằng đúng `['.template-meta.json', 'Default/Preferences', 'First Run']`.
  - `template dir is under browserprofile`: `templateDirFor('/h') === '/h/browserprofile/_template'`.
  - `writes developer mode and first-run prefs`: Preferences parse ra `extensions.ui.developer_mode===true`, `browser.has_seen_welcome_page===true`, `distribution.skip_first_run_ui===true`; file `First Run` tồn tại.
  - `template is usable: Preferences has developer_mode and first-run prefs, extension path absolute`: `buildTemplate('/h/browserprofile/_template', '/ext', fs)` với `/ext/manifest.json` version `0.1.7` → ba pref trên đúng; meta parse ra `extensionDir === '/ext'` (tuyệt đối, `path.isAbsolute` true) và `extensionVersion === '0.1.7'`; `templateNeedsRebuild(dir, '/ext', fs) === false` ngay sau build.
  - `template contains no cookies/history files after build`: sau `buildTemplate`, `listTemplateFiles` bằng đúng `['.template-meta.json', 'Default/Preferences', 'First Run']`, và không phần tử nào khớp `SESSION_DATA_PATTERN` (kiểm thêm bằng danh sách cứng `Cookies`, `History`, `Login Data`, `Web Data`, `Current Session`, `Local Storage`).
  - `requires absolute extension dir`: `'rel/ext'` → ném `template-invalid`.
  - `requires extension manifest`: `/ext` không có `manifest.json` → ném `template-invalid`, không file nào được ghi vào templateDir.
  - `materialize copies only template files`: templateDir có thêm `SingletonLock`, `Default/Cache/x`, `GPUCache/z` (giả lập rác) → trước khi chép, `ensureTemplate` dựng lại; đích chỉ có `Default/Preferences` và `First Run`, không có `.template-meta.json`.
  - `create_profile copies from template dir only`: `materializeProfile('/h', '/h/browserprofile/w', '/ext', fs)` → mọi lời gọi `copyFile(from, to)` có `from` nằm trong `templateDirFor('/h') + '/'` (assert `path.dirname` lần lượt về đúng `templateDir`), `to` nằm trong `/h/browserprofile/w/`; `readFile`/`listDir` không có đường dẫn nào ngoài `/h/browserprofile/_template` và `/ext`.
  - `never copies from another profile`: fs giả có sẵn `/h/browserprofile/default/Default/Cookies` và `/home/u/.config/chromium/Default/Cookies` → sau `materializeProfile('/h', '/h/browserprofile/w', …)`, không lời gọi `readFile`/`listDir`/`copyFile` nào chạm `/h/browserprofile/default` hay `/home/u/.config/chromium`; đích không có `Cookies`.
  - `refuses to overwrite existing dir`: đích tồn tại → ném `exists`, không `copyFile` nào.
  - `refuses to materialize into template`: `userDataDir` là `/h/browserprofile/_template` hoặc `/h/browserprofile/_template/x` → ném `template-invalid`, không `copyFile` nào.
- Lệnh: `… exec vitest run tests/profile-template.spec.ts`. Phụ thuộc: T01.
- Checklist riêng: S-TEMPLATE (mục 7.5).

### T05 – bridge/router
- Mục tiêu: listener 127.0.0.1 riêng mỗi profile và router theo active.
- File: `P/src/profile-bridge.ts`, `P/tests/profile-bridge.spec.ts`. Chữ ký: khối `profile-bridge.ts`.
- Test case:
  - `binds 127.0.0.1 only`: `listener.listen` nhận host `'127.0.0.1'`.
  - `parallel open same port binds once`: `Promise.all([open('a',61000), open('a',61000)])` → `listen` gọi 1 lần.
  - `open maps bind failure to port-unavailable`: `listen` reject `EADDRINUSE` → `ProfileError` code `port-unavailable`.
  - `bridge-closed error names profile`: active `a` có server `hasConnection()` false → `requestTool` ném `BridgeToolError` code `bridge-closed`, message chứa `"a"`.
  - `routes tool calls to active profile`: server a, b giả; active b → `b.requestTool` được gọi, `a.requestTool` không.
  - `falls back to main when no active profile`: active undefined → main.requestTool được gọi.
  - `keeps other profiles connected after switch`: setActive b → `a.close` không được gọi, `list()` còn a.
  - `setActive calls onActiveChange only on change`: setActive('a') hai lần → 1 lần.
  - `syncs devtools from active server only`: chỉ b `devToolsSupported()` true; active b → router true; active a → false.
  - `rejects foreign Host header`: `answerProfileUpgrade` với Host `evil.test:61000` → `server.handleUpgrade` không gọi, socket nhận 403/destroy.
  - `only serves /ext/bridge upgrade`: path `/ext/bridge-config` upgrade → từ chối; `answerProfileRequest` GET bất kỳ với Host đúng → 404, Host sai → 403.
  - `closeAll closes every listener`: 2 handle → cả hai `close` được gọi; `list()` rỗng; `activeName()` undefined.
  - `closeProfile of active keeps it active and reports bridge-closed`: active `a`, `closeProfile('a')` → `activeName()==='a'`, `requestTool` ném `BridgeToolError` code `bridge-closed` chứa `"a"`, `main.requestTool` không được gọi.
  - `real loopback listener accepts upgrade path only` (dùng `defaultListenerDeps()`, port 0, `http.request` tới 127.0.0.1): GET `/` → 404; đóng sạch sau test.
- Lệnh: `… exec vitest run tests/profile-bridge.spec.ts`. Phụ thuộc: T01. Trần dòng: 300.

### T06 – resolve endpoint
- Mục tiêu: handler `POST /ext/profile/resolve` với mã trạng thái đúng hợp đồng.
- File: `P/src/profile-resolve.ts`, `P/tests/profile-resolve.spec.ts`. Chữ ký: khối `profile-resolve.ts`.
- Test case (req/res giả bằng `Readable` + object ghi `writeHead/end`):
  - `options delegates to preflight`: `preflight` gọi 1 lần, `resolve` không gọi.
  - `rejects other methods with 405`: GET → 405, header `allow: POST, OPTIONS`.
  - `rejects bad access with 401 and no cors header`: access `{ok:false,reason:'bad-token'}` → 401, body `error.code==='unauthorized'`, không có `access-control-allow-origin`.
  - `rejects oversized body with 400`: body 4097 byte → 400 `bad-request`.
  - `rejects invalid json and schema with 400`: `'{'`; thiếu `installId`; `protocolVersion:2`; `profileHint:'../x'` → đều 400.
  - `rejects extensionId not matching origin with 401`: origin `chrome-extension://aaaa…`, `extensionId:'bbbb…'` → 401.
  - `maps unknown-profile to 404`, `maps locked-external to 409`, `maps port-unavailable to 503`.
  - `returns 200 with loopback bridge url and cors header`: body đúng schema mục 3.4, `bridge.url === 'ws://127.0.0.1:61000/ext/bridge'`, header ACAO = origin, `vary` chứa `Origin`.
  - `resolveProfileFor opens listener and binds installId`: `router.open` gọi với `('work', port)`, `bindings.get(installId)==='work'`, không spawn.
  - `resolveProfileFor reports locked-external only for foreign lock`: lock alive + `isOwnedByDsh` false → `locked-external`; owned → ok, `launchedByDsh===true`.
  - `bindings are bounded`: gọi resolve với 257 installId khác nhau → `bindings.size===256`, installId đầu tiên không còn.
  - `resolveProfileFor marks active`: `activeName()==='work'` → `active===true`.
- Lệnh: `… exec vitest run tests/profile-resolve.spec.ts`. Phụ thuộc: T02, T03, T05. (`kind: 'exact'` của route được kiểm ở T13a.)
- Checklist riêng: S-RESOLVE.

### T07 – cors
- Mục tiêu: allowlist Origin/Host/token cho đúng 2 endpoint, chạy được cả harness có/không fence.
- File: `P/src/ext-cors.ts`, `P/tests/ext-cors.spec.ts`. Chữ ký: khối `ext-cors.ts`.
- Test case:
  - `allowlist has exactly two paths`: `[...EXT_CORS_PATHS].sort()` bằng `['/ext/bridge','/ext/profile/resolve']`.
  - `derives allowed origin from extension dir`: `extOriginPolicy` với realpath giả `/abs/ext` → chứa `'chrome-extension://' + extensionIdFromPath('/abs/ext')`.
  - `adds env extension ids and ignores malformed ones`: env `'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,BAD'` → chứa id a, không chứa `BAD`.
  - `rejects other extension, moz-extension, null, https origins`: `allowedOrigin` trả undefined cho 4 giá trị.
  - `rejects prefix match`: origin `chrome-extension://<id>x` → undefined.
  - `host allowlist`: `127.0.0.1:3080`, `localhost:3080`, `[::1]:3080` true; `evil.test` false; env `DSH_BROWSER_TRUSTED_HOSTS='iamdead.men'` → `iamdead.men` true.
  - `detects forwarding headers`: mỗi header trong `FORWARDING_HEADERS` (viết thường) → `hasForwardingHeader` true; không có → false; `isDirectLoopback` false khi Host `127.0.0.1:3080` + `x-forwarded-for: 1.2.3.4`.
  - `extension request predicate per path and method`: resolve POST/OPTIONS http true, resolve GET false, bridge upgrade GET true, bridge http false, `/ext/bridge-config` false, `/api/x` false.
  - `bridge upgrade with domain host or forwarding header stays required`: env `DSH_BROWSER_TRUSTED_HOSTS='iamdead.men'`; upgrade `/ext/bridge` Host `iamdead.men` origin hợp lệ → `extAuthRule` trả `'required'` và listener authorize trả `undefined`; Host `127.0.0.1:3080` + `x-forwarded-for` → `'required'`, `undefined`.
  - `auth rule returns anonymous only for extension requests`: hợp lệ → `'anonymous'`; origin sai → `'required'`; path khác → `'required'`.
  - `authorize listener prepends and allows only matching requests`: ctx giả ghi `on(name, fn, opts)` → `name==='webserver/authorize'`, `opts.prepend===true`; `fn(hợp lệ,'anonymous')` → `{kind:'allow'}`; `fn(origin sai)` → `undefined`; disposer gỡ listener.
  - `cors headers never wildcard or credentials`: `corsHeaders`/`preflightHeaders` không có giá trị `*`, không có key `access-control-allow-credentials`, `access-control-allow-headers` bằng `content-type, x-dsh-bridge-token`.
  - `preflight 204 for allowed origin, 401 otherwise`.
  - `token required unless loopback remote and loopback host`: remote `127.0.0.1`, Host `127.0.0.1:3080`, origin hợp lệ, không token → ok; remote `127.0.0.1`, Host `iamdead.men` (có trong trusted hosts) không token → `bad-token`; remote `127.0.0.1`, Host `127.0.0.1:3080`, `x-forwarded-for: 1.2.3.4`, không token → `bad-token`; remote `127.0.0.1`, Host `127.0.0.1:3080`, `via: 1.1 nginx`, không token → `bad-token`; remote `10.0.0.2` token đúng → ok; token sai → `bad-token` (so bằng `verifyToken`).
  - `real http: resolve route end to end`: dựng `http.createServer` thật (port 0, `127.0.0.1`) với handler = `createResolveHandler` (T06) ghép `checkResolveAccess`, `answerPreflight`, `corsHeaders` của T07 và `resolve` giả trả ok. Gửi bằng `http.request`: OPTIONS origin hợp lệ + `Access-Control-Request-Headers: content-type, x-dsh-bridge-token` → 204 và `access-control-allow-headers` đúng; POST origin `https://evil.test` → 401 không có ACAO; GET → 405; POST body 4097 byte → 400; POST Host `evil.test` → 401; POST thiếu token kèm `X-Forwarded-For` → 401; POST hợp lệ → 200 có ACAO = origin, không có `access-control-allow-credentials`. Đóng server trong `afterEach`.
- Lệnh: `… exec vitest run tests/ext-cors.spec.ts`. Phụ thuộc: **cổng SP1 và SP4** (mục 2.3), SP3, T06 (kiểu `AccessDecision`, `createResolveHandler`). Trần dòng: 300.
- Checklist riêng: S-CORS.

### T08a – launch: chọn profile, args, state
- Mục tiêu: phần thuần của `profile-launch.ts`: `createProfileLaunchState`, `isOwnedByDsh`, `chooseProfileName`, `profileStartArgs`, `profilePanelArgs`, `closeAllProfiles`, `createProfileFromTemplate`, hằng số. `openProfile` CHƯA viết ở task này.
- File: `P/src/profile-launch.ts`, `P/tests/profile-launch.spec.ts`. Chữ ký: khối `profile-launch.ts` trừ `openProfile`.
- Test case:
  - `chooses profile by param, active, default, first, then creates default` (5 assert trên `chooseProfileName`).
  - `start args include load-extension and profile-directory`: `profileStartArgs` chứa `--load-extension=/ext`, `--user-data-dir=/u`, `--profile-directory=P`.
  - `panel args carry only ?profile=`: URL kết thúc `panel/index.html?profile=work`, không chứa `bridge=`.
  - `owned or pending counts as dsh-owned`: state rỗng → `isOwnedByDsh(state,'/u')===false`; `pending.add('/u')` → true; xoá pending, `owned.set('/u', …)` → true.
  - `closeAllProfiles terminates every owned browser`: 2 owned → 2 lần kill, trả 2, `owned.size===0`.
  - `createProfileFromTemplate copies from template only and does not spawn`: store có sẵn `default` (thư mục `/h/browserprofile/default` có `Default/Cookies`) → `createProfileFromTemplate({name:'w',description:'d'}, ctx)` → mọi `copyFile` có `from` trong `/h/browserprofile/_template/`; không lời gọi fs nào chạm `/h/browserprofile/default`; `store.get('w').userDataDir === '/h/browserprofile/w'`; `spawn` không gọi; trả `port` trong dải.
  - `createProfileFromTemplate rejects existing name before copying`: `name:'default'` đã có → ném `exists`, không `copyFile` nào; `name:'_template'` → ném `invalid-name`, không `copyFile` nào.
- Lệnh: `… exec vitest run tests/profile-launch.spec.ts`. Phụ thuộc: T02, T03, T04, T05. Trần dòng: 170.
- Checklist riêng: S-TEMPLATE T-01, T-03 (mục 7.5).

### T08b – launch: openProfile
- Mục tiêu: `openProfile` theo luồng 3.6 với mutex, lock, kill policy, pending, khôi phục khi lỗi. `openProfile` chỉ điều phối 4 hàm private đã đặt tên ở mục 3.3 (`clearExternalLock`, `prepareProfileDir`, `spawnAndWait`, `rollbackFailedOpen`).
- File: `P/src/profile-launch.ts`, `P/tests/profile-launch.spec.ts` (thêm vào file của T08a).
- Test case:
  - `connected profile only switches active`: server a `hasConnection()` true → `spawn` không gọi, outcome `switched`.
  - `opens listener before spawn`: ghi thứ tự gọi → `router.open` trước `spawn`.
  - `succeeds only when profile server connects`: main `hasConnection()` true nhưng server profile false tới hết timeout → ném `launch-failed`.
  - `failed open kills new browser and restores active`: active trước `old`; timeout → `process.kill` gọi, `owned` và `pending` không còn key, `router.activeName()==='old'`.
  - `external lock refused with pid and guidance`: lock alive pid 77, `killPolicy.allowed=false` → ném `locked-external`, message chứa `77`, userDataDir và `DSH_BROWSER_KILL_EXTERNAL`.
  - `external lock terminated when policy allows`: `allowed=true` → `terminateExternal` (qua LockDeps giả) gọi với 77 trước `spawn`.
  - `orphan lock ignored`: `orphan` → spawn bình thường.
  - `lock owned by dsh is not external`: `owned` có realpath userDataDir → không ném.
  - `pending is set before first spawn`: trong fake `spawn` pha 1, `isOwnedByDsh(state, realUserDataDir)===true` (chặn 409 oan khi resolve tới giữa pha 1 và pha 2); sau khi thành công `pending.size===0`, `owned` có key.
  - `serialized through exclusive`: 2 `openProfile` song song cùng tên → `spawn` pha 1 chỉ 1 lần.
  - `copies template when userDataDir missing`: `exists` false → `materializeProfile` (qua TemplateFs giả) chép vào userDataDir, mọi `copyFile` có `from` trong `<home>/browserprofile/_template/`.
  - `default is created from template, not from another profile`: store có `default` (`/h/browserprofile/default` chưa tồn tại) và `work` (`/h/browserprofile/work` đã có `Default/Cookies`, `Default/History`); `openProfile(undefined)` → profile `default` được launch; mọi `copyFile` có `from` trong `/h/browserprofile/_template/`; không lời gọi fs nào có đường dẫn trong `/h/browserprofile/work` hay `~/.config/chromium`; đích `default` không có `Cookies`, `History`.
  - `existing userDataDir is used as is`: `exists(userDataDir)` true → không `copyFile`, không `ensureTemplate`.
  - `refuses to launch the template dir`: profile có `userDataDir === '/h/browserprofile/_template'` → ném `template-invalid`, `spawn` không gọi.
  - `it.todo('user-opened browser: switch_profile adopts running browser without kill')`.
- Lệnh: `… exec vitest run tests/profile-launch.spec.ts`. Phụ thuộc: T08a. Trần dòng: 200 (chỉ dòng thêm so với T08a).
- Checklist riêng: S-LOCK, S-TEMPLATE (mục 7.5).

### T09 – tools
- Mục tiêu: đăng ký `browser_launch`, `browser_close`, `browser_create_profile`, `browser_switch_profile` và section 109.
- File: `P/src/profile-tools.ts`, `P/tests/profile-tools.spec.ts`. Chữ ký: khối `profile-tools.ts`.
- Test case:
  - `registers four tools and returns disposer`: tên đúng 4 tool; gọi disposer → mọi disposer con được gọi.
  - `launch passes profile param to open`: execute `{profile:'w'}` → `env.open('w', …)`.
  - `create validates name and does not launch`: `'../x'` → lỗi `invalid-name`; `'_template'` → lỗi `invalid-name`, `createProfile` không gọi; `'ok'` → `createProfile` gọi, `open` không gọi, text trả về không chứa số port (port chỉ có trong `browser_status`).
  - `switch to connected profile only sets active`, `switch to closed profile runs launch flow` (`open` gọi), `switch to externally locked profile returns policy error` (thông điệp có pid).
  - `kill policy from sandbox mode`: `resolve().mode==='danger-full-access'` → allowed, source `sandbox-policy`; `'workspace-write'` → không allowed kể cả env=1.
  - `kill policy falls back to env without service or agent`: service undefined, env `'1'` → allowed source `env`; env trống → không.
  - `kill policy logs the source`: mỗi lần `browser_launch`/`browser_switch_profile` tính policy → `ctx.logger` nhận đúng 1 dòng chứa `source=env` hoặc `source=sandbox-policy` và `allowed=`.
  - `when is cheap and side-effect free`: `when` của switch gọi 100 lần → `store()` không gọi, chỉ đọc `catalogValid()`.
  - `section order 109 lists profiles with tags and useFor, without port`: text chứa `[active]`, `[open]`, useFor, không khớp `/\b6[1-4]\d{3}\b/`.
  - `close closes all dsh browsers and keeps active name`: `closeAll` gọi 1 lần; `router.closeAll` KHÔNG gọi (listener giữ để mở lại nhanh); `router.activeName()` không đổi; text trả về chứa số browser đã đóng.
- Lệnh: `… exec vitest run tests/profile-tools.spec.ts`. Phụ thuộc: T08b.

### T10 – status
- Mục tiêu: `browser_status` chỉ đọc.
- File: `P/src/browser-status.ts`, `P/tests/browser-status.spec.ts`. Chữ ký: khối `browser-status.ts`.
- Test case:
  - `lists open and closed profiles`, `marks active and connected`, `includes port, userDataDir and pid for dsh-owned`, `reports external lock as not connected` (`external===true`, không pid).
  - `counts tabs and focused tab from browser_list_tabs`: requestTool trả chuỗi bọc untrusted chứa JSON 3 tab, 1 `active` → `tabCount===3`, `focused.url` đúng.
  - `truncated list_tabs yields unknown tab count`: chuỗi bị cắt → `tabCount` undefined.
  - `list_tabs timeout does not block status`: requestTool treo → sau `listTabsTimeoutMs` vẫn trả report.
  - `read-only: never opens or launches`: `env.open`, `router.open`, `store().assignPort` không được gọi.
  - `render shows open browser count`: text chứa `2 browser`.
- Lệnh: `… exec vitest run tests/browser-status.spec.ts`. Phụ thuộc: T09.

### T11 – guidance
- Mục tiêu: section guidance 110.
- File: `P/src/browser-guidance.ts`, `P/tests/browser-guidance.spec.ts`. Chữ ký: khối `browser-guidance.ts`.
- Test case:
  - `prefers browser tools over curl for stateful flows`: text chứa `MFA`, `OAuth`, `403`, `429`, `challenge`.
  - `captcha only for authorized hosts`: hosts `['a.test']` → text chứa `a.test`; hosts rỗng → text nói không xử lý CAPTCHA.
  - `tells agent to stop outside allowlist`: chứa chỉ dẫn dừng và báo người dùng.
  - `marks page content untrusted`, `mentions devtools consent`.
  - `section registered once with order 110 and disposer`: `section` gọi 1 lần với `order:110`; disposer trả về là hàm của section.
  - `parses DSH_BROWSER_AUTHORIZED_HOSTS`: `' a.test , b.test '` → `['a.test','b.test']`.
- Lệnh: `… exec vitest run tests/browser-guidance.spec.ts`. Phụ thuộc: không.

### T12 – extension resolve client + reload tab
- Mục tiêu: client REST trong SW và reload tab panel có `?profile=`.
- File: `E/src/background/profile-resolve.ts`, `E/src/background/panel-reload.ts`, `E/tests/profile-resolve.spec.ts`, `E/tests/panel-reload.spec.ts` (cả hai dòng 1 `// @vitest-environment jsdom`). CẤM `E/src/background/index.ts` (để T13b).
- Chữ ký: khối hai file extension mục 3.3.
- Test case `profile-resolve.spec.ts`:
  - `extracts hint only from own panel url`: `chrome-extension://ID/panel/index.html?profile=work` → `'work'`; id khác → undefined; `?profile=../x` → undefined; trang web → undefined.
  - `builds resolve endpoint from ws and wss`: `ws://127.0.0.1:3080/ext/bridge` → `http://127.0.0.1:3080/ext/profile/resolve`; `wss://iamdead.men/ext/bridge` → `https://iamdead.men/ext/profile/resolve`; `http://x` → undefined.
  - `creates install id once`: storage rỗng → `randomUUID` 1 lần, lần 2 đọc lại không gọi.
  - `posts json with token header`: fetch giả nhận method `POST`, `content-type: application/json`, `x-dsh-bridge-token: t`, body có đủ 5 field mục 3.4; token rỗng → không có header token.
  - `accepts loopback bridge url`: response 200 `ws://127.0.0.1:61000/ext/bridge` → `{ok:true}`.
  - `rejects non-loopback or wrong path bridge url`: `ws://evil.test:61000/ext/bridge`, `ws://127.0.0.1:61000/x`, `wss://127.0.0.1:61000/ext/bridge` → `{ok:false}` có warning.
  - `maps http errors to warnings`: 401/404/409/503 → `ok:false`, warning chứa status.
  - `times out`: fetch treo → `ok:false` sau `timeoutMs` (fake timers).
  - `retries transient failures then falls back`: fetch reject (lỗi mạng) 3 lần → fetch gọi đúng `1 + RESOLVE_RETRIES` = 3 lần, `sleep` gọi 2 lần với `500`, kết quả `ok:false`; fetch 503 rồi 200 → `ok:true`, fetch gọi 2 lần.
  - `does not retry client errors`: 400, 401, 404, 409 → mỗi trường hợp fetch gọi đúng 1 lần, `sleep` không gọi.
- Test case `panel-reload.spec.ts`:
  - `reloads only own panel tabs with profile hint`: tabs: panel có hint (url), panel có hint (chỉ `pendingUrl`), panel không hint, trang web → `reload` gọi đúng 2 id.
  - `never opens tabs`: deps không có `create`; assert `query`/`reload` là hai hàm duy nhất được gọi.
  - `registers onStartup and onInstalled and disposes`: `addListener` gọi trên cả hai; disposer gọi `removeListener` cả hai.
  - `reloads on install and update only`: kích listener onInstalled với `reason:'install'` và `'update'` → mỗi lần `query` được gọi; `reason:'chrome_update'` và `'shared_module_update'` → `query` không gọi.
  - `it.todo('user-opened browser: side panel without ?profile= binds by installId')`.
- Lệnh: `pnpm --filter dsh-browser-extension exec vitest run tests/profile-resolve.spec.ts tests/panel-reload.spec.ts`.
- Phụ thuộc: SP2, T06 (hợp đồng). SP1 KHÔNG phải cổng của T12 (client chỉ gọi endpoint suy từ bridge chính, chạy được trên loopback bất kể CSP domain).

### T13a – wiring plugin
- Mục tiêu: `profile-wiring.ts` và các điểm đấu nối plugin mục 4.
- File được sửa/tạo: `P/src/profile-wiring.ts`, `P/tests/profile-wiring.spec.ts`, `P/src/index.ts`, `P/src/tools.ts` (chỉ `:44`, `:118`), `P/src/screenshot-tools.ts` (chỉ `:50`).
- Chữ ký: khối `profile-wiring.ts`; sửa index.ts đúng bảng mục 4, mỗi chỗ có comment `// Fork addition: browser profiles`.
- Test case:
  - `off restores upstream registration`: env `DSH_BROWSER_PROFILES=off`, `apply` với ctx giả (mẫu `P/tests/index.spec.ts:30-58`) → tool đăng ký đúng tập upstream (có `browser_launch`, `browser_close`, KHÔNG có `browser_switch_profile`), `webServer.register` không nhận `/ext/profile/resolve`, route `/ext/bridge` không có `auth`, `ctx.on` không nhận `webserver/authorize`.
  - `on mode registers profile tools, resolve route and authorize listener`: có `browser_switch_profile`, `browser_status`, `/ext/profile/resolve`, `auth` là hàm.
  - `apply performs no catalog io`: `CatalogDeps.readFile`/`createExclusive` giả không được gọi trong `apply`.
  - `devtools sync follows active profile`: sau `setActive` → `registerBrowserDevTools` được gọi theo `devToolsSupported()` của profile.
  - `dispose closes all browsers and listeners`: `closeAllProfiles` rồi `router.closeAll` được gọi theo đúng thứ tự.
  - `invalid catalog falls back to upstream launch tool with one warning`.
  - `resolve route is exact`: route nhận bởi `webServer.register` có `kind==='exact'` và `path==='/ext/profile/resolve'`.
  - `create_profile tool copies from template dir only`: `ProfileWiringDeps.launch.template` là TemplateFs giả ghi lời gọi, catalog có `default` với thư mục đã có `Default/Cookies`; execute `browser_create_profile {name:'w',description:'d'}` → mọi `copyFile` có `from` trong `<home>/browserprofile/_template/` (so với `templateDirFor(home)`), không lời gọi fs nào chạm thư mục của `default`; `spawn` không gọi.
  - Toàn bộ `P/tests/index.spec.ts`, `P/tests/tools.spec.ts`, `P/tests/screenshot-tools.spec.ts` vẫn xanh.
- Lệnh: `… exec vitest run tests/profile-wiring.spec.ts tests/index.spec.ts tests/tools.spec.ts tests/screenshot-tools.spec.ts`.
- Phụ thuộc: T05-T11.
- Checklist riêng: S-WIRING, S-TEMPLATE T-01, T-03 (mục 7.5).

### T13b – wiring extension + panel
- Mục tiêu: nối resolve client và reload vào background, hiện cảnh báo trên panel.
- File được sửa/tạo: `E/src/background/index.ts`, `E/src/panel/api.ts`, `E/src/panel/App.tsx`, `E/src/panel/strings.ts` (chỉ khoá `profileWarning`), `E/tests/background-profile-resolve.spec.ts` (jsdom, theo mẫu `E/tests/background-bridge-lifecycle.spec.ts`), `E/tests/panel-profile-warning.spec.ts` (jsdom, theo mẫu `E/tests/panel-discovery.spec.ts:1-60`: `vi.mock('../src/panel/api.ts')`, `PANEL_COPY[getUiLocale()]`). Vị trí sửa: đúng các dòng `E/` ở bảng mục 4.
- Test case:
  - `panel with ?profile= connects to resolved profile bridge`: port `sender.url` có `?profile=work`, discovery trả `ws://127.0.0.1:3080/ext/bridge`, fetch resolve trả 200 port 61001 → `FakeWebSocket.instances.at(-1).url === 'ws://127.0.0.1:61001/ext/bridge'`; không có WebSocket nào tới `:3080`.
  - `resolve failure falls back to main bridge and warns panel`: fetch 503 → WS tới `ws://127.0.0.1:3080/ext/bridge`, `postMessage` nhận status có `profileWarning` chứa `503`.
  - `panel without hint keeps upstream flow`: không gọi fetch resolve; `chrome.storage.local.set` không nhận khoá nào chứa `Hint` (hint không được lưu).
  - `reload registered at boot`: `chrome.runtime.onStartup.addListener` và `onInstalled.addListener` được gọi.
  - `stale resolve after lease change is ignored`: đóng panel trong lúc fetch → không tạo WebSocket.
  - `it.todo('user-opened browser with external lock: resolve returns 409 and panel shows guidance')`.
  - Toàn bộ `E/tests` hiện có vẫn xanh (666 test baseline).
- Test case `panel-profile-warning.spec.ts`:
  - `panel renders profile warning`: gọi listener `onStatus('connected', null, 'idle', 'ws://127.0.0.1:3080/ext/bridge', 'HTTP 503')` → `document.querySelector('.profile-warning[role=alert]').textContent === copy.profileWarning('HTTP 503')`.
  - `panel hides profile warning when absent`: `onStatus` không có tham số 5 → `document.querySelector('.profile-warning') === null`.
- Lệnh: `pnpm --filter dsh-browser-extension exec vitest run tests/background-profile-resolve.spec.ts tests/panel-profile-warning.spec.ts` rồi `pnpm --filter dsh-browser-extension test`.
- Phụ thuộc: T12.

### T14 – docs
- Mục tiêu: hoàn thiện `docs/fork-browser-profiles.md` theo code đã viết (thay số dòng nháp bằng số dòng thật sau T13).
- File: `docs/fork-browser-profiles.md`. Không code.
- Kiểm:
  - `grep -c "Fork addition: browser profiles" P/src/index.ts E/src/background/index.ts E/src/panel/api.ts E/src/panel/App.tsx E/src/panel/strings.ts P/src/tools.ts P/src/screenshot-tools.ts` khớp số dòng liệt kê trong docs.
  - Mọi env ở mục "Biến môi trường" có `grep -rn "<ENV>" P/src E/src` ≥ 1.
  - `grep -cE '^## .*(Gỡ|Rebase)' docs/fork-browser-profiles.md` ≥ 2; `grep -c 'install.sh' docs/fork-browser-profiles.md` ≥ 1; `grep -c 'launch-tool.ts' docs/fork-browser-profiles.md` ≥ 1.
  - `grep -c '<điền sau' docs/fork-browser-profiles.md` = 0 (kết quả SP1 đã điền).
  - `grep -c '_template' docs/fork-browser-profiles.md` ≥ 1 (docs mô tả template, D9).
- Phụ thuộc: T13a, T13b.

### T15 – smoke + migrate
- Mục tiêu: chứng minh luồng thật với Chromium và migrate catalog cũ an toàn.
- File: `scripts/smoke-profiles.mjs`, `scripts/migrate-profile-catalog.mjs`, `scripts/tests/migrate-profile-catalog.test.mjs` (node:test, theo mẫu `scripts/tests/uninstall*.test.mjs` của root `package.json` `test:uninstall`).
- Smoke (DSH_HOME tạm dưới `$HOME/.artifacts-dsh-smoke`, xoá cuối; dừng server bằng PID từ `ss -ltnp 'sport = :3080'`, CẤM `pkill -f`). Theo D2, chạy toàn bộ 8 bước trên **bản build source từ SP4** (`<SP4-dsh> web --port 3080 --no-open`, nạp plugin theo lệnh SP4 ghi lại). Chạy lại bước 6 và 7 với `node_modules/.bin/dsh web --port 3080 --no-open` (npm rc.5, không fence) để kiểm nhánh không fence:
  1. `browser_create_profile {name:'smoke-a'}` → catalog có `smoke-a` và port trong dải, không có process Chromium mới; `<DSH_HOME>/browserprofile/smoke-a/Default/Preferences` tồn tại và `cmp` bằng đúng `<DSH_HOME>/browserprofile/_template/Default/Preferences` (D9).
  2. `browser_launch {profile:'smoke-a'}` → connected; panel không cần bật developer mode tay.
  3. `browser_switch_profile {name:'smoke-b'}` → connected; `smoke-a` vẫn connected.
  4. `browser_status` → 2 browser, active `smoke-b`, số tab, port.
  5. Gọi lại `browser_launch {profile:'smoke-b'}` → không sinh browser thứ hai (đếm `ps -eo pid,args` lọc `--user-data-dir=<dir>`).
  6. `curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Origin: https://evil.test' http://127.0.0.1:3080/ext/profile/resolve` → `401`; `-X OPTIONS -H 'Origin: chrome-extension://<id>'` → `204` và không có `access-control-allow-credentials`; POST `-H 'Origin: chrome-extension://<id>' -H 'Host: iamdead.men'` (chạy server với `DSH_BROWSER_TRUSTED_HOSTS=iamdead.men`), không token → `401`; POST `-H 'Origin: chrome-extension://<id>' -H 'X-Forwarded-For: 1.2.3.4'`, không token → `401`; cùng request kèm `-H 'X-Dsh-Bridge-Token: <token đúng>'` và body hợp lệ → khác `401`.
  7. `DSH_BROWSER_PROFILES=off` → chỉ `browser_launch`/`browser_close` như upstream, `/ext/profile/resolve` → 404.
  8. Kết thúc: không còn process Chromium với `--user-data-dir` thử nghiệm; `~/.dsh/browser-extension/install-info.json` vẫn tồn tại.
  9. Template vẫn trắng sau toàn bộ luồng (D9): `(cd <DSH_HOME>/browserprofile/_template && find . -type f | sort)` in đúng 3 dòng `./.template-meta.json`, `./Default/Preferences`, `./First Run`; `pgrep -fc -- '--user-data-dir=<DSH_HOME>/browserprofile/_template'` chạy sau mỗi bước 1-8 luôn in `0` (template không bao giờ được launch).
- Migrate (D3, D9): mặc định dry-run, chỉ in thay đổi dự kiến; `--apply` mới ghi. Script CHỈ viết lại entry catalog: `userDataDir` của entry `default` (hoặc entry có `userDataDir` là `~/.config/chromium`) thành `<dshHome>/browserprofile/default`, bỏ `profileDirectory` của entry đó. So khớp `~/.config/chromium` là so CHUỖI đường dẫn trong catalog (`path.resolve` thuần, không `realpath`, không `stat`). Script KHÔNG đọc, không liệt kê, không chép, không xoá gì trong `~/.config/chromium`, KHÔNG tạo thư mục `<dshHome>/browserprofile/default`, KHÔNG đụng template. Thư mục `default` được dựng từ `_template` ở lần launch đầu (T08b `prepareProfileDir`).
- Cấu trúc script để test được: export `planMigration(catalogText, { dshHome, home, ports })` thuần (trả `{ nextText, changes }`) và `runMigration(argv, fs)` nhận `fs` tiêm vào (`readFile`, `writeFile`, `rename`, `copyFile` chỉ cho `.bak`). `main` chỉ truyền `node:fs` thật.
- Migrate test: `dry-run writes nothing`; `ports outside DSH_BROWSER_PROFILE_PORTS dropped (3101-3104)`; `apply writes .bak then tmp+rename`; `unknown fields preserved`; `useFor array preserved`; `default moved to dsh browserprofile dir` (catalog có `default` → `/home/u/.config/chromium`, DSH_HOME `/tmp/h` → sau `--apply`, `default.userDataDir === '/tmp/h/browserprofile/default'`; dry-run thì file không đổi và output chứa cả đường dẫn cũ lẫn mới).
- Migrate test thêm theo D9:
  - `migrate never reads ~/.config/chromium`: `runMigration(['--apply'], fsGhi)` với catalog `default` → `/home/u/.config/chromium`, HOME `/home/u` → mọi đường dẫn trong các lời gọi `fsGhi` (mọi method) chỉ thuộc tập `{catalogPath, catalogPath + '.bak', catalogPath + '.<pid>.tmp'}`; không đường dẫn nào bắt đầu bằng `/home/u/.config/chromium`. Bản chạy thật: tạo `<tmp>/home/.config/chromium` với `chmod 000`, chạy `HOME=<tmp>/home DSH_HOME=<tmp>/dsh node scripts/migrate-profile-catalog.mjs --apply` → exit 0.
  - `migrate does not create profile dir or copy data`: sau `--apply`, `fsGhi` không nhận `mkdir`/`copyFile` nào ngoài `.bak` của catalog; bản chạy thật: `<tmp>/dsh/browserprofile/default` KHÔNG tồn tại.
  - `migrate leaves template untouched`: `<tmp>/dsh/browserprofile/_template` có sẵn 3 file → sau `--apply`, `find` ra đúng 3 file đó với mtime không đổi.
- Lệnh: `node --test scripts/tests/migrate-profile-catalog.test.mjs`; `node scripts/smoke-profiles.mjs`.
- Checklist riêng: S-TEMPLATE T-05, T-06, T-09 (mục 7.5).
- Phụ thuộc: SP4, T13a, T13b, T14.

## 7. Checklist nghiệm thu cho Opus low

`<SCRATCH>` = thư mục scratch của phiên nghiệm thu. Trước khi nghiệm thu, tạo `<SCRATCH>/plan-check.mjs` và `<SCRATCH>/plan-grep.sh` với nội dung ở mục 7.4, rồi chạy `node <SCRATCH>/plan-check.mjs --selftest` và `bash <SCRATCH>/plan-grep.sh --selftest`: cả hai phải in `SELFTEST OK` (chứng minh lệnh kiểm bắt được vi phạm cố ý và không chấm oan file sạch). Selftest trượt → dừng nghiệm thu, báo tác giả plan. Mọi lệnh chạy từ gốc repo `/home/johan/VinSOC/dsh-browser`.

`<FILES>` = file src + test của task. `<SRC>` = chỉ file src. `<SRC mới>` = file src task tạo mới. `<SRC sửa>` = file src có sẵn mà task sửa (index.ts, App.tsx, …). Với `<SRC mới>` chạy `bash <SCRATCH>/plan-grep.sh <MÃ> <file>`. Với `<SRC sửa>` chạy `bash <SCRATCH>/plan-grep.sh DIFF <MÃ> <file>` (so với `HEAD`, chỉ đạt khi số vi phạm không tăng), vì file upstream có sẵn vi phạm cũ (ví dụ `E/src/panel/strings.ts` không có header `@module`).

Lý do bỏ lệnh grep trong bảng: trong bảng markdown, `|` phải viết `\|`, nhưng trong `grep -E` thì `\|` là ký tự `|` nghĩa đen. Đã kiểm: `printf '// const x\n' | grep -nE '^\s*//\s*(const\|let)\b'` → rc=1 (bỏ sót vi phạm). Toàn bộ lệnh có `|` nay nằm trong `plan-grep.sh` (khối code, không qua bảng).

### 7.1 Checklist chung (mọi task)

| Mã | Mục | Lệnh | Kỳ vọng |
|---|---|---|---|
| C-01 | Test của task xanh, output thật | lệnh test của task | `Tests  N passed (N)`, không `failed`, không `skipped` ngoài `todo` của plan |
| C-02 | Toàn package không đỏ | `pnpm --filter <pkg> test` | plugin ≥ 217 + test mới; extension ≥ 666 + test mới; 0 failed |
| C-03 | Typecheck sạch | `pnpm --filter <pkg> typecheck` | exit 0, không dòng `error TS` |
| C-04 | Đủ test case | `grep -n "it('<tên>'" <spec>` cho từng tên trong task | mỗi tên có đúng 1 hit |
| C-05 | Assert thật, không snapshot, không test rỗng | `node <SCRATCH>/plan-check.mjs 40 <FILES>` | `PLAN-CHECK OK` (bắt test thiếu `expect…`, kể cả `it.each`; snapshot; `any`; hàm > 40 dòng; magic number trong src). Helper assert phải đặt tên bắt đầu bằng `expect` và tự gọi `expect(` |
| C-06 | Assert đúng hành vi | đọc từng test case, ghi dòng `expect` | expect so giá trị cụ thể của task (không chỉ `toBeDefined`/`toBeTruthy` đơn lẻ) |
| C-07 | Không `any` | như C-05 | không dòng `any` |
| C-08 | Hàm ≤ 40 dòng | như C-05 | không dòng `function N lines > 40` |
| C-09 | Không code chết/comment-out | `plan-grep.sh C-09`; `pnpm --filter <pkg> typecheck` (noUnused) | `OK C-09`; exit 0 |
| C-10 | Không magic number | như C-05 (AST: số có ≥ 3 chữ số trong `src` phải nằm trong `const TÊN_HOA` cấp module) | không dòng `magic number` |
| C-11 | Mã lỗi đã định | `plan-grep.sh C-11` | `OK C-11`; lỗi dùng `ProfileError`/`BridgeToolError`/mã `ResolveErrorCode` |
| C-12 | Không trùng logic sẵn có | `plan-grep.sh C-12` trên `<SRC mới>` | `OK C-12` (phải import `extensionIdFromPath`, `isBeaconHost`, `isLoopbackBridgeUrl`, `verifyToken`) |
| C-13 | Tên rõ nghĩa | `plan-grep.sh C-13` | `OK C-13` (cấm khai báo `data`, `tmp`, `temp`, `val`, `foo`, `bar`, `x`, `obj`, `res2`, `helper`) |
| C-14 | I/O qua *Deps | `plan-grep.sh C-14` trên `<SRC mới>` | `OK C-14` (file import I/O `node:` không phải `import type` phải có `export function default…Deps/Fs`); Opus đọc thêm: hàm I/O chỉ dùng trong thân `default*Deps` |
| C-15 | register trả disposer | `grep -nE "export function register\w*\(" -A6 <SRC>` | kiểu trả `() => void`; test gọi disposer và assert |
| C-16 | `when` không side effect | `grep -n "when:" -A4 <SRC>` | thân chỉ đọc biến/hàm getter, không `await`, không gán, không gọi `store()`/I/O |
| C-17 | Ghi file nguyên tử | `grep -nE "writeFile" <SRC>` | mọi ghi file đích qua `.tmp` + `rename` (trừ `createExclusive` flag `wx`) |
| C-18 | Không rò process/listener | `timeout 120 <lệnh test task>; echo exit=$?` | `exit=0` (không treo); test có `afterEach` đóng listener/fake timers |
| C-19 | Bind 127.0.0.1 | `plan-grep.sh C-19` | `OK C-19` (mọi `.listen(` kèm `LISTEN_HOST`/`'127.0.0.1'`, không `0.0.0.0`/`'::'`) |
| C-20 | Chỉ file được phép | `git diff --stat; git status --short` | chỉ file của task; không file CẤM; không `lib/` |
| C-21 | Style | `plan-grep.sh C-21 <FILES>` (với `<SRC sửa>`: `DIFF C-21`) | `OK C-21` (không `;` cuối dòng, không tab, không thụt lẻ ngoài dòng ` *` của JSDoc; file `src/` mở đầu `/**` và có `@module`). Opus đọc header: có câu nói VÌ SAO |
| C-22 | Trần dòng code mới | `plan-grep.sh LOC <trần của task> <SRC>` | `OK LOC`; trần mặc định 200, trần riêng ghi ở task |
| C-23 | Không chạm `~/.dsh` khi test | `ls -la --time-style=+%s ~/.dsh/browser-profiles.json ~/.dsh/browserprofile` trước/sau C-02 | mtime không đổi, không file mới |

Nháy kép (mã DQ): `plan-grep.sh DQ <SRC mới>`, `plan-grep.sh DIFF DQ <SRC sửa>` → `OK`. Miễn: dòng có template literal, comment, thuộc tính JSX `a="b"`, chuỗi nháy đơn chứa `"` và chuỗi nháy kép chứa `'`.

### 7.2 Checklist riêng S-RESOLVE (T06) và S-CORS (T07)

| Mã | Lệnh | Kỳ vọng |
|---|---|---|
| S-01 | `grep -n "access-control-allow-origin" <SRC>` | giá trị luôn là biến origin, không `'*'` |
| S-02 | `grep -ni "allow-credentials" P/src` | rỗng |
| S-03 | `grep -n "EXT_CORS_PATHS" P/src` | định nghĩa đúng 2 phần tử; predicate kiểm `has(pathname)` trước mọi điều kiện khác |
| S-04 | `plan-grep.sh S-04 <SRC mới>` | `OK S-04` (so `===` với allowlist) |
| S-05 | `grep -n "verifyToken" <SRC>` | có, dùng cho token header |
| S-06 | test `token required unless loopback remote and loopback host`, `detects forwarding headers`, `bridge upgrade with domain host or forwarding header stays required`, `real http: resolve route end to end` | tồn tại và xanh |
| S-10 | `grep -n -e TRUSTED_HOSTS -e trustedHosts P/src/ext-cors.ts` rồi đọc `checkResolveAccess` | trusted host không bao giờ dẫn tới nhánh bỏ token; nhánh bỏ token gọi `isDirectLoopback` |
| S-07 | test 401 không kèm header CORS | tồn tại và xanh |
| S-08 | `grep -n "MAX_RESOLVE_BODY_BYTES" P/src/profile-resolve.ts` | đọc body dừng khi vượt, không buffer vô hạn |
| S-09 | route khác không đổi | test `extension request predicate per path and method` có `/ext/bridge-config` và `/api/x` → false |
| S-11 | Không sửa CSP (D1) | `git diff --stat -- extensions/dsh-browser/manifest.json extensions/dsh-browser/manifest.firefox.json; git status --short -- extensions/dsh-browser/` | không có dòng nào cho hai file manifest |

### 7.3 Checklist riêng S-LOCK (T03, T08b)

| Mã | Lệnh | Kỳ vọng |
|---|---|---|
| L-01 | `grep -n "SIGKILL" P/src/profile-lock.ts` | chỉ sau SIGTERM + chờ `KILL_GRACE_MS` + kiểm lại lock và `procStartTime` |
| L-02 | `plan-grep.sh L-02 P/src/profile-lock.ts P/src/profile-launch.ts` | `OK L-02` (kill theo pid đơn, không process group) |
| L-03 | test `verify refuses other uid`, `verify refuses non-chromium comm`, `terminate throws kill-refused…`, `terminate re-verifies before SIGKILL` | tồn tại và xanh |
| L-04 | `plan-grep.sh L-04 packages/browser/bridge-browser/src scripts` | `OK L-04` |
| L-05 | log có pid | test `terminate sends SIGTERM…` assert log chứa pid |

### 7.4 Checklist riêng S-WIRING (T13a) và hai script `plan-check.mjs`, `plan-grep.sh`

| Mã | Lệnh | Kỳ vọng |
|---|---|---|
| W-01 | `grep -c "Fork addition: browser profiles" P/src/index.ts` | ≥ 7 (mỗi dòng ở bảng mục 4) |
| W-02 | `DSH_BROWSER_PROFILES=off pnpm --filter @yuxianglin/dsh-bridge-browser exec vitest run tests/index.spec.ts tests/profile-wiring.spec.ts` | xanh |
| W-03 | `git diff P/src/tools.ts P/src/screenshot-tools.ts` | chỉ đổi kiểu tham số |

```js
// <SCRATCH>/plan-check.mjs — Usage: node plan-check.mjs <maxFnLines> <file.ts>... | node plan-check.mjs --selftest
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const require = createRequire('/home/johan/VinSOC/dsh-browser/packages/browser/bridge-browser/package.json')
const ts = require('typescript')
const TEST_CALL = /^(it|test)(\.only|\.each\([\s\S]*\))?$/
const isUpperConst = n => ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && /^[A-Z][A-Z0-9_]*$/.test(n.name.text)
  && ts.isVariableStatement(n.parent.parent) && ts.isSourceFile(n.parent.parent.parent)
function check(max, files) {
  let bad = 0
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const isSrc = /(^|\/)src\//.test(file)
    const line = n => sf.getLineAndCharacterOfPosition(n).line + 1
    const report = (n, msg) => { bad++; console.log(`${file}:${line(n.getStart())} ${msg}`) }
    const visit = (node, inConst) => {
      const constHere = inConst || isUpperConst(node)
      if (ts.isFunctionLike(node) && node.body !== undefined) {
        const len = line(node.end) - line(node.getStart()) + 1
        const isTestCb = ts.isCallExpression(node.parent) && /^(it|test|describe)\b/.test(node.parent.expression.getText())
        if (len > Number(max) && !isTestCb) report(node, `function ${len} lines > ${max}`)
      }
      if (node.kind === ts.SyntaxKind.AnyKeyword) report(node, 'any')
      if (isSrc && ts.isNumericLiteral(node) && /[0-9]{3}/.test(node.getText()) && !constHere) report(node, `magic number ${node.getText()}`)
      if (ts.isCallExpression(node) && TEST_CALL.test(node.expression.getText())) {
        const body = node.arguments[1]
        if (body !== undefined && !/\b(expect\w*|assert)\s*[(.]/.test(body.getText())) report(node, 'test without expect')
        if (body !== undefined && /toMatch(Inline)?Snapshot/.test(body.getText())) report(node, 'snapshot assert')
      }
      ts.forEachChild(node, child => visit(child, constHere))
    }
    visit(sf, false)
  }
  console.log(bad === 0 ? 'PLAN-CHECK OK' : `PLAN-CHECK FAIL (${bad})`)
  return bad
}
if (process.argv[2] === '--selftest') {
  const dir = mkdtempSync(join(fileURLToPath(new URL('.', import.meta.url)), 'selftest-'))
  mkdirSync(join(dir, 'src'))
  const src = join(dir, 'src', 'm.ts')
  writeFileSync(src, "export const LIMIT_MS = 5_000\nexport const STATUS = { a: 400 }\nexport function f(x: any): number { return x + 3000 }\n")
  const spec = join(dir, 'a.spec.ts')
  writeFileSync(spec, "it('no assert', () => { f(1) })\nit.each([1])('each no assert', (n) => { f(n) })\nit('helper ok', () => { expectOk(1) })\nit('snap', () => { expect(1).toMatchSnapshot() })\n")
  const bad = check(40, [src, spec])
  rmSync(dir, { recursive: true })
  const want = 5 // any, magic 3000, no assert, each no assert, snapshot
  console.log(bad === want ? 'SELFTEST OK' : `SELFTEST FAIL: got ${bad}, want ${want}`)
  process.exit(bad === want ? 0 : 1)
}
const [max, ...files] = process.argv.slice(2)
process.exit(check(max, files) === 0 ? 0 : 1)
```

```bash
#!/usr/bin/env bash
# <SCRATCH>/plan-grep.sh — Usage: bash plan-grep.sh <MÃ> <file>...  |  bash plan-grep.sh --selftest
# In dòng vi phạm và exit 1; không vi phạm thì in "OK <MÃ>" và exit 0.
set -u
code_lines() { grep -vE '^[[:space:]]*($|//|/\*|\*)' | wc -l; }
run() {
  local code=$1; shift
  local out=''
  case $code in
    C-09) out=$(grep -nHE '^[[:space:]]*//[[:space:]]*(const|let|if|return|await|import|export|function)\b' "$@") ;;
    C-11) out=$(grep -nHE 'new (Error|TypeError|RangeError)\(' "$@") ;;
    C-12) out=$(grep -nHE "createHash\('sha256'\)|LOOPBACK_HOSTS *=|function (isBeaconHost|isLoopbackBridgeUrl|verifyToken|extensionIdFromPath)\b|timingSafeEqual" "$@") ;;
    C-13) out=$(grep -nHE '\b(const|let|var)[[:space:]]+(data|tmp|foo|bar|x|obj|res2|helper|temp|val)\b' "$@") ;;
    C-14) for f in "$@"; do
            if grep -qE "^import [^t].* from 'node:(fs|fs/promises|child_process|net|http|os)'" "$f" \
               && ! grep -qE 'export function default[A-Za-z]*(Deps|Fs)\(' "$f"; then
              out+="$f: import I/O node: nhưng không có default*Deps"$'\n'
            fi
          done ;;
    C-19) out=$( { grep -nHE '\.listen\(' "$@" | grep -vE "LISTEN_HOST|'127\.0\.0\.1'"; grep -nHE "0\.0\.0\.0|'::'" "$@"; } ) ;;
    C-21) out=$( { grep -nHE ';[[:space:]]*$' "$@"
                   awk '/^\t/{print FILENAME":"FNR": tab"} match($0,/^ +/){ c=substr($0,RLENGTH+1,1); if (RLENGTH%2==1 && c!="*") print FILENAME":"FNR": thụt lẻ" }' "$@"
                   for f in "$@"; do case $f in src/*|*/src/*) [ "$(head -1 "$f")" = '/**' ] && grep -q '@module' "$f" || echo "$f: thiếu header /** … @module";; esac; done; } ) ;;
    DQ)   out=$(grep -nHE '"' "$@" | grep -vE '`|^[^:]+:[0-9]+:[[:space:]]*(\*|//|/\*)|[[:alnum:]-]+="|'"'"'[^'"'"']*"[^'"'"']*'"'"'|"[^"]*'"'"'[^"]*"') ;;
    DIFF) local sub=$1; shift; local base f nb nc
          base=$(mktemp -d "${TMPDIR:-$HOME}/plan-grep-base-XXXX")
          for f in "$@"; do
            mkdir -p "$base/$(dirname "$f")"
            git show "HEAD:./$f" > "$base/$f" 2>/dev/null || : > "$base/$f"
            nb=$( (cd "$base" && run "$sub" "$f") | grep -vcE '^(OK|FAIL) ')
            nc=$(run "$sub" "$f" | grep -vcE '^(OK|FAIL) ')
            echo "$f $sub: HEAD=$nb hiện tại=$nc"
            [ "$nc" -le "$nb" ] || out+="$f: $sub tăng từ $nb lên $nc"$'\n'
          done
          rm -rf "$base" ;;
    S-04) out=$(grep -nHE "startsWith\('chrome-extension://'\)" "$@") ;;
    L-02) out=$(grep -nHE 'process\.kill\(-|kill\(-' "$@") ;;
    L-04) out=$(grep -rnHE '\b(pkill|killall)\b' "$@") ;;
    LOC)  local cap=$1; shift; local total=0 n f
          for f in "$@"; do
            if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then
              n=$(git diff -U0 -- "$f" | grep -E '^\+' | grep -vE '^\+\+\+' | sed 's/^+//' | code_lines)
            else n=$(code_lines < "$f"); fi
            echo "$f: $n"; total=$((total + n))
          done
          echo "TOTAL $total / cap $cap"
          [ "$total" -le "$cap" ] || out="vượt trần" ;;
    *) echo "mã lạ: $code"; return 2 ;;
  esac
  if [ -n "$out" ]; then printf '%s\n' "$out"; echo "FAIL $code"; return 1; fi
  echo "OK $code"
}
selftest() {
  local d; d=$(mktemp -d "$(dirname "$0")/grep-selftest-XXXX")
  printf '%s\n' '// const dead = 1' 'throw new Error("x");' "const LOOPBACK_HOSTS = new Set(['a'])" 'const data = 1' \
    "server.listen(0, '0.0.0.0')" '   three' "if (o.startsWith('chrome-extension://')) process.kill(-pid)" 'pkill -f chromium' > "$d/bad.ts"
  printf '%s\n' '/**' ' * Vì sao: ví dụ.' ' * @module' ' */' "export const LISTEN_HOST = '127.0.0.1'" "export function f(): string {" "  return 'it''s'" '}' > "$d/good.ts"
  mkdir "$d/src"; printf '%s\n' 'export const A = 1' > "$d/src/nohdr.ts"
  local fail=0 c
  printf '%s\n' '<a className="x" />' "const s = \"it's\"" '/** a "b" c */' > "$d/dqok.tsx"
  run DQ "$d/dqok.tsx" >/dev/null || { echo 'SELFTEST: DQ chấm oan JSX/chuỗi có nháy đơn'; run DQ "$d/dqok.tsx"; fail=1; }
  for c in C-09 C-11 C-12 C-13 C-19 C-21 DQ S-04 L-02 L-04; do
    run "$c" "$d/bad.ts" >/dev/null && { echo "SELFTEST: $c không bắt được vi phạm"; fail=1; }
    run "$c" "$d/good.ts" >/dev/null || { echo "SELFTEST: $c chấm oan file sạch"; run "$c" "$d/good.ts"; fail=1; }
  done
  run C-21 "$d/src/nohdr.ts" >/dev/null && { echo 'SELFTEST: C-21 không bắt thiếu header'; fail=1; }
  printf '%s\n' "import { readFileSync } from 'node:fs'" > "$d/io.ts"
  run C-14 "$d/io.ts" >/dev/null && { echo 'SELFTEST: C-14 không bắt được'; fail=1; }
  printf '%s\n' "import type { IncomingMessage } from 'node:http'" > "$d/io2.ts"
  run C-14 "$d/io2.ts" >/dev/null || { echo 'SELFTEST: C-14 chấm oan import type'; fail=1; }
  printf '%s\n' '/**' ' * c' ' */' '' 'const A = 1' '// x' 'const B = 2' > "$d/loc.ts"
  run LOC 2 "$d/loc.ts" >/dev/null || { echo 'SELFTEST: LOC đếm sai (phải 2)'; fail=1; }
  run LOC 1 "$d/loc.ts" >/dev/null && { echo 'SELFTEST: LOC không bắt vượt trần'; fail=1; }
  rm -rf "$d"
  [ $fail = 0 ] && echo 'SELFTEST OK' || echo 'SELFTEST FAIL'
  return $fail
}
if [ "${1:-}" = --selftest ]; then selftest; exit $?; fi
code=$1; shift
run "$code" "$@"
```

Đã chạy thử (ngày sửa plan, repo ở commit Init):

```
$ node plan-check.mjs --selftest
…/src/m.ts:3 any
…/src/m.ts:3 magic number 3000
…/a.spec.ts:1 test without expect
…/a.spec.ts:2 test without expect          (it.each)
…/a.spec.ts:4 snapshot assert
PLAN-CHECK FAIL (5)
SELFTEST OK                                 (helper expectOk không bị chấm oan, hằng LIMIT_MS/STATUS không bị chấm oan)
$ bash plan-grep.sh --selftest
SELFTEST OK
$ cd packages/browser/bridge-browser && node plan-check.mjs 40 src/launch-tool.ts src/token.ts src/discovery-beacon.ts
src/launch-tool.ts:317 function 63 lines > 40
src/launch-tool.ts:369 magic number 108
src/token.ts:75 magic number 0o600
src/discovery-beacon.ts:144 magic number 403   (… 400, 404, 405, 503, 200)
PLAN-CHECK FAIL (12)                        (đúng: code upstream không theo quy ước mới; script chỉ áp cho file của task)
$ for c in C-09 C-11 C-12 C-13 C-14 C-19 C-21 DQ S-04 L-02; do bash plan-grep.sh $c src/discovery-beacon.ts src/token.ts src/launch-tool.ts tests/token.spec.ts | tail -1; done
OK C-09 / FAIL C-11 (3 `new Error` ở launch-tool) / FAIL C-12 (định nghĩa gốc extensionIdFromPath, timingSafeEqual) / FAIL C-13 (`const temp` ở token.ts:74)
FAIL C-14 (token.ts, discovery-beacon.ts import node:fs/http không qua *Deps) / OK C-19 / OK C-21 / OK DQ / OK S-04 / OK L-02
$ bash plan-grep.sh DIFF DQ extensions/dsh-browser/src/panel/App.tsx          → HEAD=0 hiện tại=0, OK DIFF
$ bash plan-grep.sh DIFF C-21 extensions/dsh-browser/src/panel/strings.ts     → HEAD=1 hiện tại=1, OK DIFF
  (repo git tạm: thêm `const y = "bad";` vào strings.ts → DIFF DQ: HEAD=0 hiện tại=1, FAIL; DIFF C-21: HEAD=1 hiện tại=2, FAIL)
```

C-21 chạy trên file upstream sạch (`src/token.ts`, `E/src/background/discovery.ts`, `bridge.ts`, `P/src/index.ts`) đều `OK`, tức không chấm oan quy ước có sẵn của repo.

### 7.5 Checklist riêng S-TEMPLATE (T04, T08a, T08b, T13a, T15) theo D9

Lệnh trong bảng cố ý không dùng `|` (dùng nhiều cờ `-e`), lý do ở đầu mục 7.

| Mã | Lệnh | Kỳ vọng |
|---|---|---|
| T-01 | `grep -rln -e "copyFile" -e "cpSync" -e "fs.cp(" P/src` | đúng 1 dòng: `P/src/profile-template.ts` (không module nào khác tự chép file) |
| T-02 | `grep -n "copyFile(" P/src/profile-template.ts` | Opus đọc từng hit: chỉ nằm trong `defaultTemplateFs` (cài đặt thật) và trong thân `materializeProfile` (hoặc helper private nó gọi); đối số nguồn luôn dựng từ `templateDirFor(dshHome)`, không có tham số nguồn nào khác |
| T-03 | `grep -rn "materializeProfile(" P/src` | 1 dòng định nghĩa trong `profile-template.ts`; lời gọi CHỈ ở `profile-launch.ts` (trong `prepareProfileDir` và `createProfileFromTemplate`), đúng 2 lời gọi |
| T-04 | `grep -rn -e "config/chromium" -e "\.config" P/src` | không hit (exit 1): plugin không biết tới `~/.config/chromium` |
| T-05 | `grep -n "config/chromium" scripts/migrate-profile-catalog.mjs` | đúng 1 hit, là khai báo hằng đường dẫn cũ dùng để so chuỗi |
| T-06 | `grep -n -e "readdir" -e "statSync" -e "realpath" -e "mkdir" -e "cpSync" -e "rmSync" -e "existsSync" scripts/migrate-profile-catalog.mjs` | không hit (exit 1): migrate không liệt kê, không kiểm, không tạo, không chép thư mục nào |
| T-07 | `grep -rn "'_template'" P/src` | đúng 1 hit: `TEMPLATE_DIR_NAME` trong `profile-catalog.ts`; nơi khác dùng hằng |
| T-08 | C-04 với các tên test D9 của task (mục 8, hàng U-D9) | mỗi tên đúng 1 hit |
| T-09 | (T15) bước smoke 9 | đúng 3 file trong template; `pgrep` luôn `0` |

## 8. Ma trận test

| Mã | Yêu cầu (requirements.md) | Test |
|---|---|---|
| D1a | Chỉ luồng tự động | T08b `opens listener before spawn`, T15 smoke bước 2 |
| D1b | Luồng người dùng tự mở: test todo | T12 `it.todo('user-opened browser: side panel without ?profile= binds by installId')`; T13b thêm `it.todo('user-opened browser with external lock: resolve returns 409 and panel shows guidance')`; T08b `it.todo('user-opened browser: switch_profile adopts running browser without kill')` |
| D2 | Bỏ `?bridge=`, panel chỉ `?profile=` | T08a `panel args carry only ?profile=`; T12 `extracts hint only from own panel url`; T13b `panel without hint keeps upstream flow` (hint không lưu storage) |
| D3a | POST resolve, không GET | T06 `rejects other methods with 405` |
| D3b | Request 5 field, installId lưu storage.local | T12 `posts json with token header`, `creates install id once`; T06 `rejects invalid json and schema with 400` |
| D3c | Kiểm origin + token + Host không nới (kể cả sau reverse proxy) | T07 `token required unless loopback remote and loopback host`, `detects forwarding headers`, `host allowlist`, `rejects prefix match`, `real http: resolve route end to end`; S-10; T15 smoke bước 6 (Host domain, X-Forwarded-For) |
| D3d | Mở listener nếu chưa mở, gắn installId | T06 `resolveProfileFor opens listener and binds installId`, `bindings are bounded` |
| D3e | Response đúng schema | T06 `returns 200 with loopback bridge url and cors header`, `resolveProfileFor marks active`, `…reports locked-external only for foreign lock` (launchedByDsh) |
| D3e2 | Không trả 409 oan cho browser dsh đang mở | T08a `owned or pending counts as dsh-owned`; T08b `pending is set before first spawn`; T06 `…reports locked-external only for foreign lock` |
| D3f | Lỗi 400/401/404/409/503 | T06 các test `maps …`, `rejects …` |
| D3g | Extension kiểm bridge.url loopback + path, lưu, nối | T12 `accepts loopback bridge url`, `rejects non-loopback or wrong path bridge url`; T13b `panel with ?profile= connects to resolved profile bridge` |
| D3h | Lỗi thì về bridge chính + cảnh báo panel | T13b `resolve failure falls back to main bridge and warns panel`, `panel renders profile warning`, `panel hides profile warning when absent`; T12 `maps http errors to warnings`, `times out`, `retries transient failures then falls back`, `does not retry client errors` |
| D3i | Không WS lâu dài trên 3080 để định danh | T13b `panel with ?profile= …` (không WebSocket tới :3080) |
| D4 | Reload tab panel khi onStartup/onInstalled, không mở tab | T12 `reloads only own panel tabs with profile hint`, `never opens tabs`, `registers onStartup and onInstalled and disposes`, `reloads on install and update only`; T13b `reload registered at boot` |
| D5a | Thứ tự chọn profile | T08a `chooses profile by param, active, default, first, then creates default` |
| D5b | Listener trước spawn | T08b `opens listener before spawn` |
| D5c | Thành công chỉ khi profile hasConnection | T08b `succeeds only when profile server connects` |
| D5d | switch: connected / chưa mở / bị giữ | T09 `switch to connected profile only sets active`, `switch to closed profile runs launch flow`, `switch to externally locked profile returns policy error` |
| D6a | Full permission từ API thật, không có thì env | T09 `kill policy from sandbox mode`, `kill policy falls back to env without service or agent`, `kill policy logs the source` |
| D6b | Kiểm uid + comm, SIGTERM → chờ → SIGKILL, log pid; chống PID reuse | T03 `verify refuses other uid`, `verify refuses non-chromium comm`, `terminate sends SIGTERM then SIGKILL after grace`, `terminate stops after SIGTERM when process exits`, `terminate re-verifies before SIGKILL` |
| D6c | Không đủ quyền → từ chối có pid + hướng dẫn | T08b `external lock refused with pid and guidance`; T03 `terminate throws kill-refused when verify fails` |
| D7a | CORS đúng 2 endpoint | T07 `allowlist has exactly two paths`, `extension request predicate per path and method`; T13a `resolve route is exact` |
| D7b | Origin hợp lệ, không wildcard, không credentials | T07 `rejects other extension, moz-extension, null, https origins`, `cors headers never wildcard or credentials`; T15 smoke bước 6 |
| D7c | Method POST/OPTIONS (+GET upgrade), header content-type + token | T07 `cors headers…` (Allow-Headers), `preflight 204 for allowed origin, 401 otherwise` |
| D7d | Route khác giữ nguyên | T07 `auth rule returns anonymous only for extension requests`; T13a `off restores upstream registration` |
| D7e | Chạy với harness có fence, không gỡ fence cho Host domain trên `/ext/bridge` | T07 `authorize listener prepends and allows only matching requests`, `bridge upgrade with domain host or forwarding header stays required`; SP4 (bắt buộc, U-D2); T15 smoke trên bản build source |
| D7g | Lỗi domain thật: nguyên nhân là fence chặn Origin `chrome-extension://` (U-D1), sửa bằng allowlist 2 endpoint, không sửa CSP | cổng SP1 + SP4 (mục 2.3) trước T07; Q1 (đã trả lời) |
| D7f | Comment `Fork addition` | W-01, T14 grep |
| F1a | Thứ tự nguồn catalog (env `DSH_BROWSER_PROFILES` → `~/.dsh/browser-profiles.json` → `~/.dsh/browserprofile/browser-profiles.json`), tạo file 3 bằng wx (U-D4) | T01 `reads inline env JSON`, `reads env path`, `falls back to legacy dsh-home file`, `falls back to browserprofile/browser-profiles.json`, `creates browserprofile/browser-profiles.json with default using wx` |
| U-D3 | Profile `default` ở `~/.dsh/browserprofile/default`, migrate chỉ viết lại entry `default` cũ sang đó, dry-run mặc định | T01 `creates browserprofile/browser-profiles.json with default using wx` (`userDataDir === '<home>/browserprofile/default'`); T15 migrate `dry-run writes nothing`, `default moved to dsh browserprofile dir` |
| U-D9 | Một template trắng dùng được ở `~/.dsh/browserprofile/_template`; mọi profile mới (kể cả `default`) chỉ chép từ template; migrate chỉ viết lại catalog, không đọc `~/.config/chromium` | T01 `reserves template name`, `creating catalog does not create or copy profile dirs`; T04 `template dir is under browserprofile`, `template is usable: Preferences has developer_mode and first-run prefs, extension path absolute`, `template contains no cookies/history files after build`, `rebuilds when template is polluted`, `create_profile copies from template dir only`, `never copies from another profile`, `refuses to materialize into template`; T08a `createProfileFromTemplate copies from template only and does not spawn`, `createProfileFromTemplate rejects existing name before copying`; T08b `default is created from template, not from another profile`, `refuses to launch the template dir`; T13a `create_profile tool copies from template dir only`; T15 `migrate never reads ~/.config/chromium`, `migrate does not create profile dir or copy data`, `migrate leaves template untouched`, smoke bước 1 và 9; S-TEMPLATE T-01..T-09 |
| U-D1 | Không sửa CSP của dsh-extension | C-20 (manifest là file CẤM); S-11 |
| U-D2 | Runtime đích là dsh-harness build từ source | SP4 (bắt buộc); T15 smoke trên bản build source |
| F1b | Field + useFor | T01 `accepts object form and useFor string or array` |
| F1c | Trùng name, trùng cặp dir, cảnh báo một lần | T01 `rejects duplicate name`, `rejects duplicate userDataDir+profileDirectory`, `warns once on malformed entry` |
| F1d | Inline không ghi ngược | T02 `inline source keeps port in memory only` |
| F2a | Dải port + env, không trùng khi đồng thời | T02 `parses DSH_BROWSER_PROFILE_PORTS`, `assigns first free port in range`, `concurrent assignPort for two profiles yields distinct ports` |
| F2b | Cấp lại khi bị chiếm, log một dòng | T02 `reassigns when taken and logs one line`, `drops legacy port outside range` |
| F2c | Ghi nguyên tử, merge theo name | T02 `persist merges by name after re-read`, `writes tmp then renames` |
| F2d | Port không trong prompt, có trong status | T09 `section order 109 … without port`, `create validates name and does not launch`; T10 `includes port, userDataDir and pid for dsh-owned` |
| F3a | Listener riêng 127.0.0.1 + BridgeServer riêng | T05 `binds 127.0.0.1 only`, `real loopback listener accepts upgrade path only` |
| F3b | Tool theo active, profile khác vẫn nối | T05 `routes tool calls to active profile`, `keeps other profiles connected after switch`; T15 bước 3 |
| F3c | Active chưa nối → bridge-closed kèm tên | T05 `bridge-closed error names profile`, `closeProfile of active keeps it active and reports bridge-closed` |
| F3d | Mở song song cùng port bind một lần | T05 `parallel open same port binds once` |
| F3e | Đổi active → onCapsChange/sync devtools | T05 `setActive calls onActiveChange only on change`, `syncs devtools from active server only`; T13a `devtools sync follows active profile` |
| F4a | Khoá realpath + profileDirectory | T03 `profileKey uses real dir and profileDirectory`; T08b `lock owned by dsh is not external` |
| F4b | Mutex exclusive | T08b `serialized through exclusive` |
| F4c | Mở lỗi → đóng browser mới, khôi phục active | T08b `failed open kills new browser and restores active` |
| F4d | Lock mồ côi bỏ qua | T03 `orphan when pid dead`, `orphan when host differs`; T08b `orphan lock ignored` |
| F5a | Template dev mode, first-run, path tuyệt đối | T04 `writes developer mode and first-run prefs`, `template is usable: Preferences has developer_mode and first-run prefs, extension path absolute`, `requires absolute extension dir`, `requires extension manifest` |
| F5b | Rebuild theo version hoặc khi template bẩn | T04 `rebuilds when manifest version differs`, `rebuilds when extensionDir changes`, `rebuilds when template is polluted` |
| F5c | `--load-extension` mọi lần | T08a `start args include load-extension and profile-directory` |
| F5d | Chỉ chép đúng file template, không ghi đè | T04 `materialize copies only template files`, `refuses to overwrite existing dir`; T08b `copies template when userDataDir missing`, `existing userDataDir is used as is` |
| F5e | Name regex, chống traversal | T01 `rejects invalid names and traversal`; T09 `create validates name and does not launch` |
| F6 | create_profile: không mở, cấp port, ghi catalog, dựng thư mục từ template | T09 `create validates name and does not launch`; T02 `addProfile rejects existing and invalid names`; T08a `createProfileFromTemplate copies from template only and does not spawn`; T13a `create_profile tool copies from template dir only`; T15 bước 1 |
| F7 | browser_status đầy đủ, chỉ đọc | T10 toàn bộ 9 test |
| F8 | Section 109, `when` rẻ | T09 `section order 109 …`, `when is cheap and side-effect free` |
| F9 | Guidance | T11 toàn bộ 7 test |
| F10 | Dispose đóng hết; `browser_close` đóng mọi browser dsh mở, giữ listener và active | T13a `dispose closes all browsers and listeners`; T08a `closeAllProfiles terminates every owned browser`; T05 `closeAll closes every listener`; T09 `close closes all dsh browsers and keeps active name` |
| F11 | `off` = upstream (kể cả launch-tool) | T01 `off switch`; T13a `off restores upstream registration`; T15 bước 7 |
| F12 | Smoke Chromium thật, migrate dry-run | T15 smoke 1-9; migrate test 9 case |
| K1 | Không mạng ngoài, jsdom header, *Deps | C-14, C-21, T12/T13b dòng 1 jsdom |
| K3 | Lệnh nghiệm thu có hiệu lực | `plan-check.mjs --selftest`, `plan-grep.sh --selftest` in `SELFTEST OK` trước mỗi lần nghiệm thu |
| K2 | Không chạm `~/.dsh` ngoài sync extension | C-23; T13a `apply performs no catalog io`; T15 bước 8 |

## 9. Rủi ro bảo mật

1. **Listener profile**: bind `LISTEN_HOST='127.0.0.1'` (C-19), chỉ upgrade `/ext/bridge`, HTTP khác 404, Host khác `127.0.0.1:<port>`/`localhost:<port>` → 403 (tái dùng `isBeaconHost`, `P/src/discovery-beacon.ts:87-94`) chống DNS rebinding. Token/origin giữ nguyên `BridgeServer` (`P/src/server.ts:322-328`).
2. **Route resolve**: chỉ POST/OPTIONS; body ≤ 4096 byte; Origin so `===` với allowlist; Host allowlist; token header so bằng `verifyToken` (`P/src/token.ts:36`). Bỏ token chỉ khi remote loopback + Host loopback + Origin hợp lệ + không có header chuyển tiếp (chặt hơn quy tắc WS). Host trong `DSH_BROWSER_TRUSTED_HOSTS` luôn bắt buộc token. Route đăng ký `kind: 'exact'`. Resolve không spawn/kill. `bindings` giới hạn 256 entry.
3. **CORS**: đúng 2 path, không `*`, không credentials, `Vary: Origin`. Request không thuộc predicate đi nguyên đường upstream (`auth: 'required'`, rpc-host fence). Trên harness có fence, listener prepend chỉ trả `allow` cho predicate, không bao giờ trả `deny` thay upstream.
4. **Reverse proxy cùng máy** (góp ý cố vấn #1): Origin là header tự đặt được với client không phải trình duyệt, id extension không bí mật, proxy cùng máy làm remote thành `127.0.0.1`, nginx mặc định còn đặt Host thành `127.0.0.1:3080`.
   - Fork KHÔNG gỡ fence cho `/ext/bridge` khi Host không loopback hoặc có header chuyển tiếp (`extAuthRule` trả `required`, listener authorize trả `undefined`).
   - `resolve` bỏ token chỉ khi không có header chuyển tiếp. Rủi ro còn lại: proxy KHÔNG đặt header chuyển tiếp nào và viết lại Host thành loopback thì không phân biệt được với request cục bộ. Với `resolve`, hậu quả là lộ tên/đường dẫn profile và mở listener loopback; listener profile chỉ nhận Host loopback nên không cho điều khiển browser qua listener đó. Khuyến nghị trong docs: cấu hình proxy đặt `X-Forwarded-For`. Q11 đã được trả lời: chưa thêm env bắt buộc token (D5).
   - `/ext/bridge` trên harness KHÔNG fence sau proxy: vẫn là hành vi upstream (`P/src/server.ts:322-324`), fork không đổi và không nới. Ghi trong docs.
   - **RỦI RO ĐÃ BIẾT, NGƯỜI DÙNG SẼ SỬA SAU (D6): Cloudflare tunnel vào 3080.** Traffic public đi qua Cloudflare tunnel vào cổng 3080. `cloudflared` chạy cùng máy nên remote của mọi request từ internet luôn là `127.0.0.1`. Nếu tunnel đặt `httpHostHeader` là địa chỉ loopback (ví dụ `127.0.0.1:3080`) thì Host cũng thành loopback. Quy tắc hiện tại chỉ coi request là cục bộ khi Host loopback VÀ không có `Forwarded`/`Via`/`X-Forwarded-*`/`X-Real-IP`. Danh sách này KHÔNG liệt kê `Cf-Connecting-IP`, `Cf-Ray`. Vì vậy, nếu cloudflared không thêm header nào trong danh sách, request từ internet có thể được coi là cục bộ: `resolve` bỏ token, và trên `/ext/bridge` lớp authorize của fork trả `allow` cho Origin extension giả. Lần này plan GIỮ NGUYÊN quy tắc hiện có, KHÔNG thêm task hay test làm cứng header `Cf-*`. Người dùng sẽ sửa sau. Docs ghi rõ rủi ro này.
5. **`bridge.url`**: extension chỉ chấp nhận `isLoopbackBridgeUrl` (ws, loopback, path `/ext/bridge`). Server chỉ phát `ws://127.0.0.1:<port>/ext/bridge`.
6. **Port bị chiếm bởi process khác trên loopback**: extension có thể nối tới server lạ. Giảm thiểu: `router.open` bind trước khi trả resolve (port trả về là port dsh đang giữ). Còn lại: cửa sổ giữa đóng listener và lần resolve sau.
7. **Kill**: chỉ khi full permission (sandbox mode `danger-full-access`, hoặc env khi không có API), kiểm `procUid === uid()` và `procComm ∈ CHROMIUM_COMMS`, kill theo pid đơn (không group), SIGTERM → 5 s → kiểm lại SingletonLock vẫn đúng pid và `procStartTime` không đổi → SIGKILL, log pid và nguồn policy. Theo D3, profile `default` nằm ở `~/.dsh/browserprofile/default`, không còn là trình duyệt hằng ngày, nên chính sách kill theo quyết định 6 áp dụng hợp lý. Rủi ro còn lại: trước khi chạy migrate (`--apply`, chỉ viết lại catalog theo D9), catalog cũ vẫn trỏ `default` vào `~/.config/chromium`, và một catalog do người dùng tự viết vẫn có thể trỏ vào đó. Khi đó kill có thể đóng trình duyệt hằng ngày. Giảm thiểu: thông điệp `locked-external` luôn nêu pid và userDataDir; docs hướng dẫn chạy migrate trước khi dùng.
8. **Path traversal**: name `^[a-z0-9_-]{1,64}$`, `profileDirFor` kiểm kết quả nằm trong root. Tên `_template` dành riêng (D9).
8a. **Rò dữ liệu phiên giữa các profile (D9)**: nếu profile mới được chép từ `default` hay profile khác, cookie, token đăng nhập và lịch sử sẽ lan sang profile mới, nhất là profile tạo cho tài khoản khác. Giảm thiểu: chỉ `materializeProfile` được chép file, nguồn cố định là `templateDirFor(dshHome)`; template chỉ chứa `TEMPLATE_FILES` + meta, bị dựng lại khi có file lạ (`rebuilds when template is polluted`); template không bao giờ được launch (`refuses to launch the template dir`, smoke bước 9); migrate không đọc `~/.config/chromium` (`migrate never reads ~/.config/chromium`, T-04..T-06). Rủi ro còn lại: người dùng tự sửa catalog trỏ `userDataDir` vào thư mục có sẵn, khi đó thư mục được dùng nguyên, không chép, đó là lựa chọn của người dùng.
9. **Nội dung trang không tin cậy**: guidance + `browser_list_tabs` vẫn qua approval sẵn có.
10. **CSP extension**: plan KHÔNG sửa CSP (D1). dsh-extension chỉ gọi `127.0.0.1`, nên CSP hiện tại không chặn luồng đã chọn. Chỉ xem lại nếu SP1 chứng minh cần (Q1).
11. **Token ở `resolve` (D5)**: chưa thêm env bắt buộc token. dsh-extension chỉ gọi `127.0.0.1`. Traffic public đi qua Cloudflare tunnel vào 3080, với rủi ro đã biết ở mục 9.4.

## 10. Câu hỏi mở

1. **Q1 – ĐÃ TRẢ LỜI (D1)**: Có sửa CSP `connect-src` của dsh-extension (`E/manifest.json:52-54`) không? Người dùng: KHÔNG. dsh-extension chỉ gọi `127.0.0.1`. Nguyên nhân lỗi domain được hiểu là fence chặn Origin `chrome-extension://` của bản dsh-harness build từ source, sửa bằng CORS/authorize allowlist đúng 2 endpoint. Phần còn mở: nếu SP1 chứng minh CSP thực sự cần cho luồng đã chọn, tác giả plan đưa output thô cho người dùng xem lại. Việc này không thành task.
2. **Q2 – ĐÃ TRẢ LỜI (D2)**: Runtime đích là dsh-harness build từ source, bản clone rc.5 tại `/home/johan/VinSOC/deepseek-harness`. SP4 thành bắt buộc, là cổng trước T07 và T15. Mọi đối chiếu API ưu tiên source. Smoke T15 chạy trên bản build source, và chạy lại bước 6-7 trên npm rc.5.
3. **Q3**: Theo SP2, tab panel lỗi có còn giữ URL `chrome-extension://…?profile=` không? Nếu không, reload theo URL không áp dụng được và chỉ còn dựa vào 2 pha spawn.
4. **Q4**: `DSH_BROWSER_PROFILES=off` có tắt luôn CORS cho `/ext/bridge` không? Plan chọn TẮT (đúng upstream tuyệt đối). Nếu muốn domain chạy khi off, cần env riêng.
5. **Q5 – ĐÃ TRẢ LỜI (D3)**: Profile `default` nằm trong thư mục dsh của người dùng, `~/.dsh/browserprofile/default`, không trỏ vào `~/.config/chromium`. Script migrate (T15) chỉ viết lại entry `default` cũ trong catalog sang đường dẫn này, dry-run mặc định, thư mục mới được dựng từ `_template` khi lần đầu cần (D9). Vì `default` không còn là trình duyệt hằng ngày, chính sách kill theo quyết định 6 được giữ nguyên, không thêm giới hạn `<dshHome>/` hay giá trị `force`. Migrate chỉ viết lại catalog, không đọc, không chép dữ liệu từ `~/.config/chromium`. Nếu người dùng muốn mang dữ liệu cũ sang, đó là việc riêng ngoài plan này.
13. **Q13 – ĐÃ TRẢ LỜI (D9)**: Profile mới được tạo từ đâu? Người dùng: luôn chép từ một template trắng duy nhất `~/.dsh/browserprofile/_template`, kể cả `default`. Không bao giờ chép từ `default`, từ profile khác hay từ `~/.config/chromium`.
6. **Q6**: "Full permission" chỉ xét `sandbox mode === 'danger-full-access'`, hay đòi thêm `approval/policy === 'never'` (preset `danger-full-access` ở `H/interaction/permission-presets/src/index.ts:186-200`)?
7. **Q7**: Host lạ trả 401 (giữ đúng tập mã trong requirements) hay 403?
8. **Q8**: `DSH_BROWSER_TRUSTED_HOSTS` phải khai báo song song với `--trusted-host`. Chấp nhận cấu hình lặp, hay muốn đọc trực tiếp từ connection (cần API public mới trong harness)?
9. **Q9**: Hai profile chung `userDataDir`, khác `profileDirectory`: Chromium chạy chung một process, launcher thứ hai chuyển tiếp rồi thoát. Có chặn cấu hình này trong catalog không?
10. **Q10**: Headed qua Xvfb và Chrome branded (bỏ `--load-extension` từ 137+, `P/src/launch-tool.ts:276-278`) chưa kiểm. Smoke chỉ chạy Chromium Debian.
11. **Q11 – ĐÃ TRẢ LỜI (D5)**: Có thêm env `DSH_BROWSER_RESOLVE_REQUIRE_TOKEN=1` không? Người dùng: CHƯA thêm. dsh-extension chỉ gọi `127.0.0.1`. Traffic public đi qua Cloudflare tunnel vào 3080. Rủi ro tunnel là rủi ro đã biết, người dùng sẽ sửa sau (mục 9.4, D6).
12. **Q12 – ĐÃ TRẢ LỜI (D7)**: Có mở `/ext/bridge` qua domain không? Người dùng: KHÔNG. Fork giữ `required` cho `/ext/bridge` khi Host là domain. `P/src/server.ts` vẫn là file CẤM.

## 11. Tự phản biện: những chỗ kế hoạch này có thể sai

1. **Nguyên nhân lỗi domain có thể không phải fence.** Người dùng đã chọn cách hiểu "fence của bản build source chặn Origin `chrome-extension://`" (D1, D2). Cách hiểu này mới suy từ đọc code (`H/client/connection/src/rpc-host.ts:87-95`). Kiểm: SP4 bắt buộc ghi status và log từ chối thật; SP1 ghi nhận CSP. Nếu SP4 không thấy từ chối, leo thang người dùng trước T07.
2. **Chrome có thể gửi preflight hoặc `sec-fetch-site: cross-site` cho fetch từ SW.** Kiểm: SP1 câu (b)(c); test T07 đã bao cả hai nhánh.
3. **`ctx.on` với sự kiện chưa khai báo có thể ném trên runtime cũ.** Kiểm: SP3, rồi smoke T15 với `node_modules/.bin/dsh`.
4. **Trường `auth` dạng hàm có thể bị runtime cũ bỏ qua nhưng runtime source đòi kiểu khác.** Kiểm: đối chiếu `H/host/webserver/src/index.ts:108` với kiểu `ExtAuthRule` ở T07; test `auth rule …` trả đúng literal `'anonymous' | 'required'`.
5. **`port.sender.url` có thể không mang query khi panel mở dạng side panel.** Kiểm: T13b test giả + smoke T15 bước 2 log `sender.url`. Hint KHÔNG lưu `storage.local` (góp ý #6): luồng tự động luôn mở panel dạng tab có `?profile=`, side panel không hint thuộc luồng người dùng tự mở (`it.todo`). Nếu SW khởi động lại, panel nối lại port và hint được đọc lại từ `sender.url`.
6. **Đổi kiểu `BridgeServer` → `Pick<BridgeServer,'requestTool'>` có thể vỡ test hiện có dùng method khác.** Kiểm: `grep -n "bridge\." P/src/tools.ts P/src/screenshot-tools.ts` (đã thấy chỉ `requestTool`: `:50-51`, `:61-62`) + C-02 ở T13a.
7. **Lazy catalog làm `when` của `browser_switch_profile` trả false trước lần nạp đầu.** Kiểm: T09 `when is cheap…`; thiết kế: `catalogValid()` mặc định `true` khi chưa nạp, chỉ false sau khi nạp lỗi.
8. **PID trong `browser_status` có thể là PID wrapper.** Kiểm: smoke T15 so `ownedPid` với pid trong SingletonLock; status ưu tiên pid từ lock khi `owned`.
9. **`browser_list_tabs` cần approval nên status có thể bị chặn.** Kiểm: T10 `list_tabs timeout does not block status`.
10. **Ghi đọc-lại-merge-rename không chống race giữa hai process dsh.** Kiểm: chạy hai `ProfileStore` trên cùng file tạm, ghi xen kẽ, kiểm không mất profile (thêm vào T02 nếu Opus yêu cầu); chấp nhận rủi ro còn lại, ghi docs.
11. **Số dòng index.ts lệch sau rebase upstream.** Kiểm: `grep -n "Fork addition: browser profiles"` thay cho số dòng; docs dùng grep.
12. **`router.open` trong resolve có thể mở listener cho profile mà không ai launch (extension tự gọi).** Kiểm: T06 xác nhận chỉ mở listener, không spawn; dispose T13a đóng mọi listener.
13. **Trần dòng có thể vẫn chật.** Đã tách T08 thành T08a/T08b, nâng trần T05/T07 lên 300, đếm chỉ dòng code (bỏ comment/dòng trống). Vượt trần là CHƯA ĐẠT, sau 1 vòng thì BLOCKED để tác giả plan tách tiếp (mục 5.4.6).
14. **`extensionIdFromPath(realpath)` khác id thật nếu extension cài từ đường dẫn symlink khác.** Kiểm: smoke T15 bước 6 dùng id lấy từ `chrome://extensions`/SW url so với id tính được.
15. **Danh sách header chuyển tiếp không chứng minh được request là cục bộ.** Proxy không đặt header nào vẫn lọt (mục 9.4). Cloudflare tunnel cùng máy là trường hợp cụ thể: danh sách chưa có `Cf-Connecting-IP`, `Cf-Ray`. Theo D6, lần này không sửa, người dùng sẽ sửa sau. Kiểm phần đã làm: T07 `detects forwarding headers`, smoke bước 6.
16. **Regex trong `plan-grep.sh` có thể bỏ sót hoặc chấm oan dạng code chưa gặp.** Kiểm: `--selftest` có fixture vi phạm và fixture sạch; đã chạy trên file upstream thật (mục 7.4). File upstream bị sửa dùng `DIFF` để không chấm vi phạm cũ.
17. **`procStartTime` đọc `/proc/<pid>/stat` sai nếu tên process có dấu cách hoặc `)`.** Kiểm: T03 đặc tả tách trường sau dấu `)` cuối cùng; thêm assert trong `terminate re-verifies before SIGKILL` nếu Opus yêu cầu.
18. **`pending` có thể kẹt nếu `spawnAndWait` ném trước rollback.** Kiểm: T08b `failed open kills new browser and restores active` assert `pending` rỗng; `rollbackFailedOpen` chạy trong `finally` của nhánh lỗi.
19. **Bản build source có thể không nạp được plugin dsh-browser theo cách của npm rc.5.** Kiểm: SP4 tiêu chí (b) phải ra lệnh nạp plugin dùng lại được; không có thì SP4 FAIL và leo thang trước T07, T15.
20. **Hai file catalog cùng tên `browser-profiles.json` ở hai thư mục có thể gây nhầm khi đọc log hoặc docs.** Kiểm: T01 `falls back to browserprofile/browser-profiles.json` assert đúng thứ tự `readFile` và `source.path` đầy đủ; log và docs luôn ghi đường dẫn đầy đủ.
21. **Ultracode có thể làm agent con vượt phạm vi task.** Kiểm: C-20 (`git status --short` chỉ file của task) chạy sau cùng, trên cây làm việc thật, không dựa vào báo cáo của agent con.
22. **Template "trắng" có thể chưa đủ để dsh-extension chạy, hoặc Chromium có thể tự ghi thêm file vào template.** Preferences tối thiểu có thể thiếu khoá Chromium bản mới cần, khiến first-run hoặc cảnh báo developer mode vẫn hiện. Kiểm: smoke T15 bước 2 (panel nối được, không bật developer mode tay) và bước 9 (template vẫn đúng 3 file). Nếu thiếu khoá, bổ sung vào `buildTemplate` chứ không chuyển sang chép từ profile đã chạy (D9). Template không bao giờ được launch nên Chromium không có dịp ghi vào đó.

## 12. Tiếp nhận góp ý cố vấn

Nguồn: `advice.md` (17 góp ý). Mỗi góp ý đã được kiểm bằng code hoặc lệnh trước khi quyết định. Tổng: Nhận 13, Nhận một phần 4, Bác 0. Phần bị bác bên trong các góp ý "Nhận một phần" ghi ở cột lý do.

| # | Mức độ | Quyết định | Lý do ngắn (kèm bằng chứng đã kiểm) | Chỗ đã sửa |
|---|---|---|---|---|
| 1 | Nghiêm trọng | Nhận | Đúng: `P/src/server.ts:322-324` bỏ token khi remote loopback + Origin `chrome-extension://`; source harness mặc định `required` (`H/host/webserver/src/index.ts:780-782`), allow từ bail thắng (`:787-788`). Cho Host domain `anonymous` trên `/ext/bridge` là gỡ fence. Nghiêng về chặt theo quyết định người dùng | 3.1(6)(7)(9), 3.3 `ext-cors.ts` (`FORWARDING_HEADERS`, `isDirectLoopback`, `isLoopbackHostHeader`), 3.4, 3.5, 9.2, 9.4, T07 (3 test mới), T15 bước 6, S-06, S-10, Q11, Q12 |
| 2 | Nghiêm trọng | Nhận một phần | Đúng: `E/manifest.json:21-23` có `<all_urls>`, CSP `:52-54` chỉ cho 127.0.0.1. Nhận: SP1 thành cổng bắt buộc trước T07, docs nói rõ vai trò CORS. Bác: chặn T12 theo SP1 (T12 cần cho luồng loopback, không phụ thuộc CSP domain). SP4 chỉ chạy khi Q2 chọn bản source, vì build harness tốn và runtime thật là rc.1 | 2.3 (cổng SP1, SP4), 3.5, T07 phụ thuộc, D7g, Q1, Q2, 11(1), docs mục 4 |
| 3 | Nghiêm trọng | Nhận một phần | Đúng: `~/.dsh/browser-profiles.json` có `default` → `/home/johan/.config/chromium`. Nhận: kiểm lại SingletonLock + `procStartTime` trước SIGKILL. Bác: kiểm `/proc/<pid>/cmdline` chứa `--user-data-dir` (Chromium mở bằng profile mặc định không có cờ này, và lock + starttime chính xác hơn). Không tự áp giới hạn kill trong `<dshHome>` vì trái quyết định 6, đưa vào Q5 kèm cách sửa sẵn (lưu ý profile cũ nằm ở `~/.dsh/browser-profiles/`, không phải `browserprofile/`) | 3.3 `profile-lock.ts`, T03 test mới, L-01, L-03, 9.7, Q5, 11(17) |
| 4 | Nên sửa | Nhận | Đúng: `resolve` chạy ngoài `state.exclusive`, `assignPort` async | 3.3 `assignPort` (chuỗi Promise nội bộ), T02 test đồng thời, F2a |
| 5 | Nên sửa | Nhận | Hợp lý: `owned.set` sau settle (`P/src/launch-tool.ts:262-266`), panel có thể gọi resolve trước đó | 3.3 `pending`, `isOwnedByDsh`, 3.4, 3.6, T08a/T08b test, D3e2, 11(18) |
| 6 | Nên sửa | Nhận | Chọn (a): hint chỉ từ URL panel hiện tại, biến bộ nhớ. Luồng tự mở chưa làm nên lưu lâu dài là thừa | 3.3 (bỏ `PROFILE_HINT_KEY`, `rememberProfileHint`), 3.6, mục 4, T13b, D2, 11(5), docs |
| 7 | Nên sửa | Nhận | Đúng: `WebRoute.kind` bắt buộc (`NM/…dsh-host-webserver…/lib/types/index.d.ts:37-45`) | 3.3 ghi chú T13a, `MAX_BINDINGS`, T06 `bindings are bounded`, T13a `resolve route is exact`, D7a |
| 8 | Nên sửa | Nhận | Thử lại không đảo quyết định 3 (vẫn fallback sau cùng). 3 lần × 5 s + 1 s < timeout launch 30 s | 3.3 `RESOLVE_RETRIES`, `RESOLVE_RETRY_DELAY_MS`, `sleep`, 3.6, T12 2 test, D3h |
| 9 | Nên sửa | Nhận | Đã tái hiện: `printf '// const x\n' \| grep -nE '…(const\|let)\b'` → rc=1. Chuyển mọi lệnh có `\|` vào `plan-grep.sh`, magic number vào AST `plan-check.mjs`, cả hai có `--selftest` và đã chạy trên repo thật | 5.2, 7 (đầu mục), 7.1 C-05..C-22, 7.2 S-04, 7.3 L-02/L-04, 7.4 (hai script + output), K3 |
| 10 | Nên sửa | Nhận | T08 tách T08a/T08b với tên hàm private bắt buộc; trần đo bằng `plan-grep.sh LOC` (chỉ dòng code), T05/T07 = 300; vượt trần là CHƯA ĐẠT thay vì leo thang ngay | 3.3 `profile-launch.ts`, 5.4(5)(6), quy ước mục 6, T05, T07, T08a, T08b, C-22, 11(13) |
| 11 | Nên sửa | Nhận | Thêm test HTTP thật vào T07 (đã phụ thuộc T06) thay vì task mới, ít task hơn | T07 `real http: resolve route end to end`, T15 bước 6, D3c |
| 12 | Nên sửa | Nhận | Đính chính: panel dùng `E/src/panel/strings.ts` (`PANEL_COPY`, `:282`, `:590`), không dùng `_locales` cho chuỗi panel. Vị trí render: topbar `E/src/panel/App.tsx:2871-2874`. Mẫu test: `E/tests/panel-discovery.spec.ts` | mục 4 (api.ts, strings.ts, App.tsx), T13b file + 2 test, D3h, docs mục 5 |
| 13 | Gợi ý | Nhận | Regex cũ bỏ sót `it.each` và chấm oan helper. Selftest chứng minh cả hai đã sửa | 7.4 `plan-check.mjs` (`TEST_CALL`, `expect\w*`), C-05 |
| 14 | Gợi ý | Nhận | Thêm kiểm nội dung bắt buộc; đổi tiêu đề docs để grep khớp (`## 5. … Gỡ fork`, `## 6. Rebase …`) | T14, docs mục 5, 6 |
| 15 | Gợi ý | Nhận một phần | Đúng là có mâu thuẫn. Bác hướng "reset về main rồi báo": yêu cầu nói active chưa kết nối → `bridge-closed` kèm tên, nên `closeProfile` GIỮ active; chỉ `closeAll` khi dispose mới reset. Làm rõ thêm `browser_close` | 3.3 `closeProfile`/`closeAll`, T05 test mới, T09 test đổi tên, F3c, F10 |
| 16 | Gợi ý | Nhận một phần | Giới hạn reason. Bác bỏ `update`: sau khi dsh nạp extension phiên bản mới, tab panel từ dòng lệnh cũng có thể rơi vào `chrome-error://`, và trang extension cũ đã chết khi extension cập nhật. Giá trị cố vấn ghi `browser_update` không tồn tại, giá trị thật là `chrome_update` | 3.3 `registerPanelReload`, T12 `reloads on install and update only`, D4 |
| 17 | Gợi ý | Nhận | `KillPolicy.source` có sẵn, chỉ thêm log để kiểm được | T09 `kill policy logs the source`, D6a |

Ghi chú: phần "SP4 chỉ chạy khi Q2 chọn bản source" ở dòng #2 và phần Q5 ở dòng #3 đã được thay bằng quyết định D2, D3 ở mục 13.

## 13. Quyết định của người dùng sau vòng góp ý

Các quyết định dưới đây là bất biến, ưu tiên cao hơn mọi mục khác của plan. Ngoài mục 8, mã D1-D9 không có hậu tố chữ luôn chỉ quyết định ở mục này. Trong ma trận test mục 8, các mã như D2, D4, D1a, D7g là mã yêu cầu của requirements.md, còn quyết định ở mục này được viết `U-D1`, `U-D2`, `U-D3`, `U-D9`.

| Mã | Câu hỏi | Quyết định | Chỗ đã sửa |
|---|---|---|---|
| D1 | Q1 | KHÔNG sửa CSP `connect-src` của dsh-extension. dsh-extension chỉ gọi `127.0.0.1`. Lỗi domain được hiểu là fence chặn Origin `chrome-extension://` của bản dsh-harness build từ source. Cách sửa là CORS/authorize allowlist đúng 2 endpoint `/ext/bridge` và `/ext/profile/resolve`. Chỉ xem lại CSP nếu SP1 chứng minh cần (câu hỏi mở, không thành task) | mục 0, 2.3 SP1, task SP1, 7.2 S-11, 8 U-D1 và D7g, 9.10, Q1, 11(1) |
| D2 | Q2 | Runtime đích là dsh-harness build từ source, bản clone rc.5 `/home/johan/VinSOC/deepseek-harness`. SP4 bắt buộc. Mọi đối chiếu API ưu tiên source | mục 0, 2.2, 2.3 SP4, task SP4, T07, T15, 8 U-D2 và D7e, Q2, 11(1)(19) |
| D3 | Q5 | Profile `default` ở `~/.dsh/browserprofile/default`, không trỏ `~/.config/chromium`. Migrate chỉ viết lại entry `default` cũ trong catalog sang đây (không chép dữ liệu, xem D9), dry-run mặc định. Chính sách kill giữ nguyên vì `default` không còn là trình duyệt hằng ngày | mục 0, T15 migrate, 8 U-D3, 9.7, Q5, docs |
| D4 | – | Catalog thứ 3 đổi tên thành `~/.dsh/browserprofile/browser-profiles.json`. Thứ tự đọc: env `DSH_BROWSER_PROFILES` → `~/.dsh/browser-profiles.json` → `~/.dsh/browserprofile/browser-profiles.json` (tạo bằng `wx` nếu không có) | 3.3 `CATALOG_FILE`, T01, 8 F1a, 11(20), docs |
| D5 | Q11 | Chưa thêm env bắt buộc token. dsh-extension chỉ gọi `127.0.0.1`. Public đi qua Cloudflare tunnel vào 3080 | 9.4, 9.11, Q11, docs |
| D6 | rủi ro CF tunnel | KHÔNG thêm task/test làm cứng header `Cf-*`. Ghi là RỦI RO ĐÃ BIẾT, NGƯỜI DÙNG SẼ SỬA SAU. Giữ nguyên quy tắc hiện có (Host loopback + không có `Forwarded`/`Via`/`X-Forwarded-*`/`X-Real-IP`) | 9.4, 11(15), docs mục 7 |
| D7 | Q12 | Không mở `/ext/bridge` qua domain. Giữ cấm sửa `P/src/server.ts` | Q12 |
| D8 | – | Sonnet (thực hiện) và Opus 5.5 effort low (nghiệm thu) đều chạy với Ultracode bật, vẫn giữ đúng một task, file cho phép và tiêu chí khách quan | 5 (đầu 5.1, 5.1, 5.2, 5.3), 11(21) |
| D9 | Q13 | Lưu MỘT template trắng nhưng dùng được ở `~/.dsh/browserprofile/_template` (Preferences có developer mode và pref chặn first-run, file `First Run`, meta có `extensionDir` tuyệt đối để `--load-extension` nạp dsh-extension; không cookie, phiên, lịch sử). MỌI profile mới, kể cả `default`, chỉ được tạo bằng cách chép từ template này qua `materializeProfile`. KHÔNG BAO GIỜ chép từ `default`, profile khác hay `~/.config/chromium`. Migrate chỉ viết lại entry catalog (`default` → `~/.dsh/browserprofile/default`), thư mục mới dựng từ template khi lần đầu cần | mục 0, 3.1(11), 3.3 `profile-catalog.ts` (`TEMPLATE_DIR_NAME`), `profile-template.ts`, `profile-launch.ts` (`prepareProfileDir`, `createProfileFromTemplate`), `profile-tools.ts`, 3.6, T01, T04, T08a, T08b, T09, T13a, T14, T15, 7.5 S-TEMPLATE, 8 U-D9/F5a/F5b/F5d/F6/F12, 9.7, 9.8a, Q5, Q13, 11(22), docs |

## Ghi chú triển khai

- SP4: chấp nhận PASS với một sai lệch tiêu chí. Fence của dsh-harness build từ source không có lệnh log, nên không thể có "dòng log từ chối" ở tiêu chí (a). Bằng chứng thay thế: hai request có Origin `chrome-extension://` đều nhận 403 body `forbidden`, hai request đối chứng không Origin qua được fence (405, 401). Kết quả xác nhận đúng giả thuyết D1/D2, không trái plan.
- T11: lần nghiệm thu đầu leo thang chỉ vì C-02/C-03 cấp package đỏ do file của task khác đang làm dở. Kiểm lại sau khi T02-T10 xanh: plugin `27 passed`, `415 passed | 1 todo`, `tsc -b` exit 0. Mọi mục riêng của T11 đã PASS từ lần đầu.
- T15 smoke phát hiện lỗi thật (task FIX1): `ProfileStore.#assign` chỉ giữ port cũ khi `canBind` true, nhưng listener của chính profile đang giữ port đó nên `canBind` false; `openBridge` (resolve) gọi `router.open(name, assignPort(name))` mỗi lần, đổi port và đóng listener đang sống. Quyết định: `openBridge` và `openProfile` DÙNG LẠI port của listener đang mở cho profile; chỉ gọi `assignPort` khi profile chưa có listener. Test đỏ trước, có test bind port thật.
- T15 bước 6 (Origin lạ) và bước 7 (route khi `off`): chấp nhận 401 hoặc 403 cho bước 6, 403, 404 hoặc 405 cho bước 7 (bản source chặn ở fence trước plugin; npm rc.5 trả 401/405). Bắt buộc: không bao giờ 2xx và không có header `access-control-allow-*`.
- Checklist: `plan-check.mjs` coi `assert.*` (node:assert) là expectation hợp lệ. C-11 không áp dụng cho `scripts/`. C-13 bỏ qua file upstream có sẵn (`scripts/smoke-runtime.mjs`). Trần dòng T15 = 550 (hai script smoke + migrate).
- T15 smoke phát hiện lỗi tích hợp thứ hai (task FIX2): `probeBridge()` của dsh-extension (`E/src/background/index.ts` ~254-268) gửi `GET /ext/bridge-config` tới mọi bridge loopback trước khi mở WS, nhưng listener profile chỉ phục vụ upgrade `/ext/bridge` và trả 404 cho HTTP khác (3.1(5)). Quyết định (phương án a): dsh-extension BỎ QUA `probeBridge` khi URL bridge đến từ `/ext/profile/resolve` (đã kiểm `isLoopbackBridgeUrl`). Không thêm route vào listener profile. Điểm đấu nối tối thiểu có comment `Fork addition`. Smoke phải `pnpm run build` plugin và extension trước khi chạy.
- CLEAN1: sửa C-08 (`defaultTemplateFs`, `makeFake` tách hàm con) và C-13 (`tmp`) ở `profile-template.ts`/spec; làm chặt test FIX2. Đột biến bỏ `isLoopbackBridgeUrl` khỏi điều kiện bỏ probe (chạy trên bản sao `.artifacts/mut-ext`, đã xoá) làm test `probe skip only applies to URLs that passed isLoopbackBridgeUrl` đỏ: `Tests 1 failed | 10 passed | 1 todo (12)`.
- C-14 (I/O phải qua *Deps) chỉ áp cho module trong `src/`. Miễn cho `tests/**` (test bind port thật là yêu cầu của FIX1) và `scripts/**` (CLI cần I/O thật; `runMigration` đã nhận `fs` tiêm vào). C-12 vẫn áp cho scripts: `smoke-profiles.mjs` phải import `extensionIdFromPath` từ bản build plugin, không định nghĩa lại (task CLEAN2).
- Nghiệm thu cuối sau CLEAN2: mọi mục PASS trừ C-11 ở `tests/profile-wiring.spec.ts:198,204` (`throw new Error` trong helper). Người điều phối sửa trực tiếp 2 dòng thành `ok(...)` của `node:assert/strict` (không đổi hành vi). Kiểm lại: `OK C-11`, `PLAN-CHECK OK`, `tsc -b` exit 0, plugin `29 passed`, `448 passed | 1 todo`.

- Quyết định của người dùng (vòng sửa cuối): quyền mặc định bật (`unrestrictedBrowserAccess`, `allowDevTools` mặc định `true`, giá trị `false` đã lưu vẫn giữ), template profile đặt trong repo (`P/profile-template/`), và chấp nhận các lỗi clean code nhỏ: T13a 213/200 dòng, `makeFs` 41 dòng, `throw new Error` trong test (`profile-tools.spec.ts`, `profile-template.spec.ts`). Smoke bước 2 nay đối chiếu id từ `--load-extension` của chromium đang chạy với `extensionIdFromPath`, FAIL nếu lệch hoặc không tìm thấy; `plan-check.mjs`, `plan-grep.sh` dựng lại từ mục 7.4.

- Danh tính Chromium theo profile (task IDENT): ghi tên và avatar băm từ tên profile (0-25) bằng đúng các key spike đã chứng minh. Thư mục mới: `Default/Preferences` `profile.*` sau khi chép (template không bị sửa, kiểm bằng test byte-identical). Thư mục đã chạy: `Local State` `profile.info_cache.<dir>` cộng `Preferences`, chỉ khi không có browser giữ profile và chỉ thay phần còn mặc định. Màu theme bị loại vì spike không xác nhận ổn định. `--class=dsh-<tên>` thêm ở cả hai pha launch; panel forward vào singleton đang chạy nên không bị ảnh hưởng. Test: plugin `466 passed | 1 todo`, `tsc -b` exit 0, `PLAN-CHECK OK` (còn `makeFs` 41 dòng đã được chấp nhận từ trước).

- Lỗi người dùng báo "đóng một profile thì profile kia cũng đóng" (task CLOSE): điều tra trên harness từ source, Chromium headed, xfwm4, 5 cách đóng (alt+F4, ctrl+shift+w, ctrl+w tới tab cuối, SIGTERM) đều không tái hiện; strace xác nhận harness không gửi signal nào tới profile còn lại, mỗi browser có process group riêng. KHÔNG sửa mã sản phẩm vì chưa có nguyên nhân gốc. Đã thêm test phòng thủ (`profile-launch.spec.ts`: mở profile thứ hai thất bại không đụng browser của profile thứ nhất) và smoke bước 5b (SIGTERM pid main của smoke-a, smoke-b vẫn sống cùng pid và vẫn connected). Cần người dùng cho biết cách đóng cụ thể và loại harness (TUI hay npm) để chạy strace trên phiên thật. Trần dòng script (smoke + migrate) = 550.

PLAN READY

- `browser_close` nhận `{profile?}` (task CLOSE2): có `profile` thì chỉ dừng browser của profile đó (`closeOneProfile` trong `P/src/profile-launch.ts`, `closeOne(core, name)` trong `profile-wiring.ts`, `closeTool` trong `profile-tools.ts`); tên không có trong catalog báo `unknown-profile`; profile không có browser do dsh mở báo "No browser started by dsh is running for profile ..." và không đóng gì khác; không tham số vẫn đóng tất cả, giữ active. Smoke: `scripts/smoke-navigate.mjs` đóng profile A theo tên, B vẫn sống và connected.
- Lỗi `browser_navigate` đầu tiên sau `browser_launch` (task NAV1): nguyên nhân gốc KHÔNG phải storage cũ (`chrome.storage.session` rỗng ở browser mới). Harness gọi công cụ kèm `sessionId` (id agent); `TabAffinityController.resolveTarget(sessionId)` trả `lost` cho mọi phiên chưa có trong `sessionTabs`, và chỉ panel gửi `session.active isNew` mới gắn phiên. Trình duyệt mở bằng `browser_launch` chưa có phiên nào được gắn nên lần gọi đầu nhận "The controlled tab was closed". Sửa: `resolveToolTab` coi phiên chưa từng có tab (`canAutoBindSession`) như lần gắn đầu (`ensureInitialTabBinding` gắn tab đang active). Phiên đã mất tab (`removeTab`, hoặc bị loại lúc `restoreTabAffinity`) được ghi vào `retiredSessions` nên vẫn báo lỗi. Test: `E/tests/background-first-navigate.spec.ts` (đỏ trên code cũ), `E/tests/tab-affinity.spec.ts`; smoke thật `scripts/smoke-navigate.mjs` (đỏ khi tắt nhánh mới, xanh 6/6 khi bật).
