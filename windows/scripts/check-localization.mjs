// Checks Kissmark/Localizable.xcstrings, the string catalogue shared by the Mac app, the Windows app and the editor.
// Run: node windows/scripts/check-localization.mjs  (exit 1 and a list of problems when something is wrong)
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const LANGUAGES = ["ko", "en", "ja", "zh-Hans"];

// Language-picker items are shown in their own language in every UI language.
export const AUTONYMS = new Set(["한국어", "English", "日本語", "简体中文"]);

const HANGUL = /\p{Script=Hangul}/u;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HAN = /\p{Script=Han}/u;
// Traditional-only forms (none of them is in GB2312), common in UI text.
const TRADITIONAL = new Set([..."們個這說來為對時會開關門問間車東長馬見頁風飛點電話語讀寫書學習發現實際經過還進運選擇確認設檔資訊網絡連線檢處刪複製貼樣幾無數據錄標題顯視擊鍵盤輸尋結錯誤請試儲載啟動應該將從與態變換條項類別區塊單獨團隊創號碼級雙層歷記憶體務專業邊緣滾頂夠廣圖閱覽並導縮紅綠藍黃組織納協議責報辦齊壓擴屬絕歡謝給讓買賣積氣溫驗證權隱訂賬帳戶臺灣華優質環終腳範測僅適閉維護觸彈識詳細節聯繫鏈鎖釋討論輔貢獻構築歸簡頭髮麼覺義藝術職員價傳統壞斷勝敗濟醫藥療聲聽觀離難靈廳燈陽陰鐘錶鋼鐵銀錢產農慶寶貴蘇聖誕讚揚鄉鎮墜墮壇壩奪奮婦嬰寧審屆嶺峽幣幫幹廟廠廢彎強彙復徑徹憂懷慣慮憲戀戰戲撥擁擠攝攔擬擾攜斂斃晝暉曆曉曠極槍樓樞橋機橫櫃歲殘殺毀漢滅湯溝準滯滲滿漁潔潛澤濁濃濕濱瀏灑灘燒熱爐爭爲牆狀獎獲瑣畫畢異當疊癒盜盡監盧眾睏矯礎礙禍禮禦禪穩窮競筆簽籃糧紀約紙紛絲綜綱緊編練緒縣縱總績繩繪繼續纖罰羅聞膽臉臨舉艦艱莊萬葉蒼蓋蓮薦蘭虛蟲蠟補裝褲規親計訓託訪許訴診詞詢詩誌誘誠誰課調談諒諸謀謂講譜譯譽貝負財貨販貪貫貯費貿賓賞賢賴購賽贈贊趕趨跡踐蹟躍軌軍軟較輕輩輪輯轉辭週遊達違遙遞遠遲遷遺鄭醜針鈕銳鋒錦鍊鏡閃閒閘闊陣陳陸階隨險隻雖雜雞雲霧靜響順須預頑頒頓頗領頻額顏願顧颱飯飲飾養館駐髒鬆魚鮮鳥鳴麥黨齒龍"]);
// The product bans these in UI copy (DESIGN.md anti-patterns); Korean source copy is checked by its own review.
const BANNED = /[\u2014\u00b7\u30fb\uff65]/u;

/** Format arguments as sorted "position:type" pairs, so reordering with %1$@ still compares equal. */
export function specifiers(text) {
  let next = 1;
  return [...text.matchAll(/%%|%(?:(\d+)\$)?(@|lld|ld|d|u|llu|lu|f|\.\d+f)/g)]
    .filter(([, , type]) => type)
    .map(([, position, type]) => `${position ?? next++}:${type}`)
    .sort();
}

const valueOf = (entry, language) => entry.localizations?.[language]?.stringUnit;

/** Returns a list of problems, one string each; an empty list means the catalogue is complete and clean. */
export function checkCatalog({ strings }) {
  const problems = [];
  const report = (key, language, message) => problems.push(`${language}: ${JSON.stringify(key)}: ${message}`);
  for (const [key, entry] of Object.entries(strings)) {
    if (entry.shouldTranslate === false) continue;
    const korean = valueOf(entry, "ko")?.value ?? key;
    for (const language of LANGUAGES) {
      const unit = valueOf(entry, language);
      const text = unit?.value;
      if (typeof text !== "string" || !text.trim()) { report(key, language, "missing"); continue; }
      if (unit.state && unit.state !== "translated") report(key, language, `state is ${unit.state}`);
      if (language === "ko") continue;
      if (JSON.stringify(specifiers(text)) !== JSON.stringify(specifiers(korean))) {
        report(key, language, `format arguments ${specifiers(text)} differ from Korean ${specifiers(korean)}`);
      }
      if (korean.includes("…") && !text.includes("…")) report(key, language, "lost the ellipsis (…) of the Korean");
      if (BANNED.test(text)) report(key, language, "contains an em dash or a middle dot");
      if (AUTONYMS.has(key)) continue;
      if (HANGUL.test(text)) report(key, language, "contains Korean (Hangul)");
      if (language === "en" && (KANA.test(text) || HAN.test(text))) report(key, language, "contains Japanese or Chinese characters");
      if (language === "zh-Hans") {
        if (KANA.test(text)) report(key, language, "contains Japanese kana");
        const traditional = [...text].filter((character) => TRADITIONAL.has(character));
        if (traditional.length) report(key, language, `contains Traditional characters ${traditional.join("")}`);
      }
      // A Japanese sentence always has kana; one without reads as Chinese.
      if (language === "ja" && /。$/.test(text) && !KANA.test(text)) report(key, language, "sentence has no kana and may be Chinese");
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const catalog = JSON.parse(readFileSync(new URL("../../Kissmark/Localizable.xcstrings", import.meta.url), "utf8"));
  const problems = checkCatalog(catalog);
  for (const problem of problems) console.log(problem);
  console.log(problems.length ? `${problems.length} localization problem(s)` : `Localization OK: ${Object.keys(catalog.strings).length} keys in ${LANGUAGES.join(", ")}`);
  process.exit(problems.length ? 1 : 0);
}
