// node make-fixtures.mjs <dir> [count=50] [--big]
import { mkdirSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const big = args.includes("--big");
const [dir, countArg] = args.filter((a) => a !== "--big");
if (!dir) { console.error("usage: make-fixtures.mjs <dir> [count=50] [--big]"); process.exit(2); }
const count = countArg === undefined ? 50 : Number(countArg);
if (!Number.isInteger(count) || count < 0) { console.error("count must be a non-negative integer"); process.exit(2); }

const MARK = ".kissmark-fixtures";
if (existsSync(dir) && readdirSync(dir).length && !existsSync(join(dir, MARK))) {
  console.error(`refusing: ${dir} is not empty and was not created by make-fixtures`);
  process.exit(1);
}
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, MARK), "make-fixtures marker\n");

const dirs = ["", "1장", join("1장", "세부"), "2장", "부록"];
const words = ["가을", "바다", "하늘", "나무", "여행", "기록", "생각", "친구", "겨울", "노래"];
for (const d of dirs) mkdirSync(join(dir, d), { recursive: true });

for (let i = 0; i < count; i++) {
  const name = `${words[i % words.length]} ${String(i + 1).padStart(3, "0")}.md`;
  const body = [`# ${words[i % words.length]} ${i + 1}`, "", `${i + 1}번째 문서입니다. 한글 본문 줄입니다.`, "", `- 항목 ${i + 1}-1`, `- 항목 ${i + 1}-2`, "", "끝."].join(i % 7 === 3 ? "\r\n" : "\n") + (i % 7 === 3 ? "\r\n" : "\n");
  writeFileSync(join(dir, dirs[i % dirs.length], name), (i === 1 ? "\uFEFF" : "") + body, "utf8");
}

if (big) {
  const line = "큰 문서의 한 줄입니다. The quick brown fox jumps over the lazy dog. 0123456789\n";
  const n = Math.ceil((5 * 1024 * 1024) / Buffer.byteLength(line));
  writeFileSync(join(dir, "큰 문서.md"), "# 큰 문서\n\n" + line.repeat(n), "utf8");
}
console.log(`fixtures: ${count} documents${big ? " + 1 big (~5 MB)" : ""} in ${dir}`);
