# 講稿即時字幕

免費的中英文即時字幕網頁 App。

- 講者說中文就直接顯示，說英文就自動翻成**繁體中文**（下面附英文原文）。
- 講者停下來喝水、換投影片**都不會停**，一直錄到你按停止，三小時以上沒問題。
- 每一段都自動存在你的裝置上，網頁不小心關掉也找得回來。
- 結束後可以**下載 .txt**、複製全文，或一鍵「**複製給 AI**」（自動加上整理重點、寫心得的提示詞）。
- iPhone、iPad 用 Safari；Predator 筆電用 Chrome。同一個網址三台都能用。

---

## 一、架設（GitHub Pages，免費，約 3 分鐘）

iPhone 的 Safari 一定要 **https 網址**才肯給麥克風，所以要放到網路上。GitHub Pages 免費又是 https。建議在筆電上做：

1. 登入 GitHub → 右上角 **＋** → **New repository**。名稱填 `lecture-captions`，選 **Public** → **Create repository**。
2. 在新 repo 頁面點 **uploading an existing file**，把解壓縮後資料夾「**裡面**」的所有東西拖進去：`index.html`、`sw.js`、`manifest.webmanifest`、`README.md`、`js` 資料夾、`icons` 資料夾 → 按 **Commit changes**。
   - `index.html` 要在 repo 最上層，不要多包一層資料夾。
3. 到 **Settings → Pages**，Source 選 **Deploy from a branch**，Branch 選 **main**、資料夾 **/ (root)** → **Save**。
4. 等 1～2 分鐘，網址就是 `https://你的帳號.github.io/lecture-captions/`。
5. 三台裝置都打開這個網址（可以加書籤）。

> 程式碼會是公開的，但你的講稿**不會**上傳到 GitHub，只存在各自的瀏覽器裡。如果有 GitHub 學生方案（Pro），也可以用 Private repo 開 Pages。

---

## 二、各裝置設定

### iPhone / iPad（Safari）

1. **一定要用 Safari**。LINE、IG 內建瀏覽器和 iOS 版 Chrome 都不能用語音辨識。
2. 打開聽寫：**設定 › 一般 › 鍵盤 › 啟用聽寫**。
3. 第一次按紅色按鈕會問「語音辨識」和「麥克風」，都按允許。
   不想每次被問：Safari 網址列左邊 **ㄚA**（新版是 **⋯**）› **網站設定** › 麥克風選 **允許**。
4. 錄音時**不要切到別的 App、不要鎖螢幕**（本頁會自動讓螢幕保持常亮）。**不要開低耗電模式**（它會強制 30 秒鎖螢幕）。
5. 想加到主畫面：加入時把「**以網頁 App 打開**」關掉。iOS 在網頁 App 模式下不提供語音辨識。
6. 三小時建議接行動電源。右上角月亮是**黑幕模式**，錄音照常，省電（點兩下離開）。

### Predator 筆電（Chrome）

1. 用 **Chrome** 打開網址，允許麥克風。
2. 筆電麥克風離講者太遠時，用耳機麥克風或藍牙耳機靠近喇叭，準確度差很多。
3. 想要**離線**，見下面第三節。

---

## 三、需要網路嗎？

| 裝置／模式 | 語音辨識 | 英翻中 |
|---|---|---|
| iPhone / iPad（Safari） | 需要網路（Apple 的辨識） | 需要網路（Google 翻譯） |
| 筆電 Chrome，內建辨識 | 需要網路（Google 的辨識）。部分語言可在設定裡下載「裝置端離線語音包」 | Google（需網路）或 **Chrome 內建離線翻譯** |
| 筆電 Chrome，**Whisper 離線辨識** | **離線**（第一次要下載模型） | **Chrome 內建離線翻譯** |

**筆電完全離線的設定方法：**

1. 有網路時打開網頁，**設定 › 辨識引擎** 選「Whisper 離線辨識」，模型選 **Small**（顯示卡好可以選 **Turbo**），按「先下載並載入模型」。
2. **設定 › 翻譯方式** 選「Chrome 內建離線翻譯」，按「準備離線翻譯」。
3. 之後斷網打開同一個網址也能用（程式和模型都存在瀏覽器裡）。

Whisper 會**每段自動判斷中文或英文**，適合中英夾雜的課。它用 WebGPU 跑在顯示卡上；手機／平板通常太吃力，請用內建辨識。

---

## 四、使用小技巧

- **中／EN 鍵**：講者換語言時按一下，馬上切換，不會中斷錄音。中文模式連續聽到英文時，App 也會提示你切換。
- **★ 鍵**：把最新一段標成重點；**長按**可以打筆記（例如「這段會考」）。匯出時可以只匯出重點。
- **匯出 › 複製給 AI**：會在講稿前面加上提示詞（在設定裡可以改），貼到 Claude / ChatGPT，後面補上老師的題目即可。
- 講稿標題：點左上角標題可以改名。
- **歷史**：所有講稿都在這裡，可以開啟、匯出、刪除。停止後 30 分鐘內再按開始會接在同一份講稿後面；超過就自動開新的一份。

---

## 五、常見問題

**字幕停住不動？**
看左上角狀態：「重新接上…」「網路中斷，重試中」都會自己恢復，不用按任何東西。只有你按停止才會真的停。

**iPhone 出現「點一下繼續錄音」？**
iOS 偶爾要求使用者點一下才能重新開麥克風，點一下就好。之前的內容都還在。

**有些英文段落顯示「翻譯失敗」？**
通常是網路斷掉。網路回來後會自動補翻，也可以按「現在重試」或在匯出頁按「重試翻譯」。

**iPhone 的講稿不見了？**
Safari 可能清掉超過 7 天沒開的網站資料。重要的講稿請當天就匯出。

**怎麼更新版本？**
把新檔案上傳覆蓋到 GitHub，並把 `sw.js` 第一行的 `VERSION` 改大一號。打開網頁時會出現「有新版本」，按重新整理即可。

**出問題怎麼回報？**
設定 › 進階 › 「複製診斷資訊」，連同狀況描述一起貼給我（或任何 AI）就能查。

---

## 六、隱私

- 講稿只存在你自己的瀏覽器（IndexedDB），本 App 沒有任何伺服器。
- 使用「內建辨識」時，聲音會送到 Apple（Safari）或 Google（Chrome）的語音辨識服務；英文句子會送到 Google 翻譯。不想外傳就用「Whisper ＋ Chrome 內建翻譯」的離線組合。

---

## 七、程式結構（想自己改的話）

| 檔案 | 作用 |
|---|---|
| `index.html` | 畫面與樣式 |
| `js/app.js` | 主程式：講稿管理、畫面、匯出、設定 |
| `js/speech.js` | 瀏覽器內建語音辨識＋看門狗（自動重開、iOS 卡住處理、背景回前景） |
| `js/aggregator.js` | 把零碎的辨識結果合成段落（停頓 1.5 秒或句子夠長就收段） |
| `js/translate.js` | 翻譯：Google 免費端點（自動換備用）、Chrome 內建 Translator API、MyMemory |
| `js/whisper.js` | Whisper：麥克風 16 kHz 收音、能量式斷句（VAD）、工作排程、幻聽過濾 |
| `js/whisper-worker.js` | 在 Web Worker 裡用 Transformers.js＋WebGPU 跑 Whisper，含中／英語言偵測 |
| `js/capture-worklet.js` | AudioWorklet：降頻成 16 kHz |
| `js/s2twp.js` | 簡體 → 臺灣正體（Whisper 有時輸出簡體） |
| `js/store.js` | IndexedDB 儲存（失敗時退回 localStorage） |
| `sw.js` | Service worker：離線開啟 |

第三方元件：[Transformers.js](https://github.com/huggingface/transformers.js)（Apache-2.0，執行時從 jsDelivr 載入）；簡轉繁字典取自 [OpenCC](https://github.com/BYVoid/OpenCC)（Apache-2.0）。Whisper 模型由 OpenAI 釋出（MIT），ONNX 版本來自 Hugging Face。
