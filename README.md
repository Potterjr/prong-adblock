# Prong (โปร่ง)

Extension บล็อกโฆษณาสำหรับ Chrome, Edge และ Firefox (Manifest V3) ใช้ตัวกรองจาก **EasyList**, **EasyList Thailand** และ **EasyPrivacy** บวกกับ **Prong Fixes** ซึ่งเป็นรายการของเราเอง ทุกอย่างประมวลผลในเครื่อง ไม่ส่งข้อมูลการท่องเว็บออกไปที่ไหน

## ความสามารถ (v0.3 — Phase 3)

- **บล็อกที่ระดับ network:** ตัด request ไปยัง ad server และ tracker ผ่าน `declarativeNetRequest`
- **ซ่อนโฆษณาบนหน้าเว็บ:**
  - selector เฉพาะเว็บ และ selector แบบ generic ที่ใช้กับทุกเว็บ (ใส่เฉพาะตัวที่ตรงกับ class/id ที่มีอยู่จริงในหน้า)
  - **procedural selector** เช่น `:has-text()`, `:-abp-contains()`, `:-abp-has()`, `:upward()`, `:xpath()`, `:matches-css()`, `:remove()`
  - exception `$generichide`, `$elemhide`, `$specifichide`
- **Scriptlet** (`##+js(...)`): โค้ดเล็ก ๆ ที่รันในหน้าเว็บก่อนสคริปต์ของเว็บ เพื่อปิดโฆษณาและตัวตรวจจับ ad blocker
  - รองรับ 14 ตัว: `set-constant`, `abort-on-property-read/write`, `abort-current-script`, `json-prune`, `json-prune-fetch-response`, `json-prune-xhr-response`, `no-setTimeout-if`, `no-setInterval-if`, `prevent-window-open`, `addEventListener-defuser`, `remove-attr`, `remove-class`, `prevent-fetch`, `prevent-xhr` (และชื่อย่อแบบ uBlock Origin)
- **โฆษณาวิดีโอ YouTube (ทดลอง):** list "Prong Fixes" ตัดข้อมูลโฆษณาออกจากค่าตั้งต้นของ player และจาก API `/youtubei/v1/player`
- **ปิดป๊อปอัปโฆษณา:** แท็บใหม่ที่เว็บเปิดขึ้นเองจะถูกตรวจกับตัวกรอง `$popup` (~2,700 ตัวจาก EasyList) และปิดถ้าตรง
- **Popup:**
  - เปิดหรือปิดการบล็อกรายเว็บ
  - element picker: เลือกขอบเขต (องค์ประกอบนี้ / รูป GIF ทั้งหมด / ทุกลิงก์ไปเว็บโฆษณาเดียวกัน) ซ่อนต่อกันหลายชิ้นได้ มีเลิกทำ คีย์ลัด Enter ↑ ↓ Esc ⌘/Ctrl+Z
  - **รายงานปัญหาเว็บนี้:** สร้างรายงานให้ตรวจก่อน แล้วคัดลอกหรือเปิดหน้า issue ของผู้ดูแลตัวกรองที่กรอกไว้ให้ ไม่มีอะไรถูกส่งอัตโนมัติ
- **หน้าตั้งค่า:**
  - เลือก list
  - จัดการเว็บที่หยุดบล็อก
  - ตัวกรองของฉัน: รองรับ network, cosmetic, procedural, scriptlet และ `$popup` พร้อมแจ้งบรรทัดที่ใช้ไม่ได้
  - สำรองและกู้คืนการตั้งค่า

## ติดตั้ง

**Chrome หรือ Edge:**

1. เปิด `chrome://extensions`
2. เปิด **Developer mode**
3. กด **Load unpacked** แล้วเลือกโฟลเดอร์ `extension/`
4. ทุกครั้งที่แก้โค้ด กด Reload ที่การ์ดของ Prong

**Firefox (140 ขึ้นไป):**

1. รัน `npm run build:firefox`
2. เปิด `about:debugging` → **This Firefox** → **Load Temporary Add-on** แล้วเลือก `dist/firefox/manifest.json`

**Browser แยกสำหรับทดสอบ:**

```bash
npm run try                       # Chrome for Testing + Prong, profile แยกที่ .browser-profile/
npm run try -- https://pantip.com
```

ถ้าไฟล์ใน `extension/` เปลี่ยนตั้งแต่เปิดครั้งก่อน คำสั่งนี้จะปิด browser ทดสอบตัวเดิม ล้าง cache ของ service worker แล้วเปิดใหม่ เหตุผลคือการเปิดซ้ำด้วย `--load-extension` จะไม่อัปเดต service worker ที่ลงทะเบียนไว้แล้ว

## คำสั่ง

ต้องใช้ Node 20 ขึ้นไป

```bash
npm run build:rules          # ดาวน์โหลด list ล่าสุดแล้วแปลงเป็น rules (ต้อง rebuild ทุกครั้งที่แก้ lib/scriptlets.js)
npm run build:rules:offline  # ใช้ไฟล์ที่ cache ไว้ใน lists/
npm run build:icons
npm test                     # unit test
npm run test:e2e             # e2e ใน Chromium จริง (ครั้งแรกรัน npx playwright install chromium ก่อน)
npm run package              # dist/prong-<version>.zip          → Chrome Web Store / Edge
npm run package:firefox      # dist/prong-firefox-<version>.zip  → Firefox Add-ons
npm run lint:firefox         # ตรวจด้วย web-ext ของ Mozilla
npm run store:screenshots    # สร้างภาพสำหรับหน้า store ใหม่
npm run bump-version -- patch
```

ขั้นตอนเผยแพร่บน store และข้อความที่ต้องกรอกอยู่ใน [`store/README.md`](store/README.md)

## CI (GitHub Actions)

- `.github/workflows/ci.yml`: รันเทสต์ทุกครั้งที่ push หรือเปิด PR
- `.github/workflows/update-filters.yml`: รันทุกวันจันทร์ 09:00 (เวลาไทย) ถ้า rule เปลี่ยน จะรันเทสต์ ขยับเวอร์ชัน commit แล้วแนบ zip ไว้กับ run นั้น

ทั้งสองต้องอยู่ใน repository บน GitHub ถึงจะทำงาน

## โครงสร้าง

```
extension/                     ← โฟลเดอร์ที่โหลดเข้า Chrome
├─ manifest.json
├─ background.js               service worker: settings, dynamic rules, CSS, scriptlets, popups
├─ content.js                  document start, generic keys, procedural hiding
├─ lib/filter-parser.js        ตัวแปลง filter → DNR / cosmetic / procedural / scriptlet / popup
├─ lib/cosmetic.js             รวม selector จากทุก list และตัวกรองของฉัน, scriptlet lookup
├─ lib/procedural.js           engine ของ procedural selector (โหลดเป็น content script)
├─ lib/scriptlets.js           engine ของ scriptlet (ฝังในไฟล์ของแต่ละ list ตอน build)
├─ lib/popup.js                ตัดสินว่าแท็บใหม่เป็นป๊อปอัปโฆษณาไหม
├─ lib/site.js
├─ popup/  options/  picker/  report/  ui/
└─ rules/                      ผลลัพธ์จาก build
   ├─ <list>.json              DNR ruleset
   ├─ cosmetic/<list>/         NN.json (เฉพาะเว็บ: h=CSS, p=procedural, u=exception) + generic.json
   ├─ scriptlets/<list>.js     scriptlet + engine สำหรับ MAIN world
   ├─ popup/<list>.json        ตัวกรอง $popup
   ├─ lists.json  ATTRIBUTION.txt
filters/prong-fixes.txt        list ของเราเอง (YouTube)
scripts/                       build-rules, build-firefox, package, try-browser, store-screenshots, …
store/                         ข้อความ, นโยบาย, เหตุผลของ permission, ภาพหน้า store
tests/                         unit + e2e
```

## หลักการทำงาน

| ส่วน | วิธี |
|---|---|
| Network | `||domain^` ถูกรวมเป็น rule ที่ใช้ `requestDomains` รวมทุก list ~13,900 rule ต่ำกว่าโควตาที่ Chrome รับประกัน (30,000) |
| ลำดับความสำคัญ | list block 1 < list exception 2 < ตัวกรองของฉัน block 3 < ตัวกรองของฉัน exception 4 < หยุดบล็อกเว็บนี้ 100 |
| ซ่อน CSS | worker ใส่ CSS ด้วย `scripting.insertCSS` (origin `USER`) ไม่ติด CSP selector ที่วงเล็บหรือเครื่องหมายคำพูดไม่ครบคู่จะถูกตัดทิ้ง เพราะจะกลืน rule ถัดไป |
| Procedural | worker ส่ง selector ของเว็บนั้นให้ `content.js` ซึ่งใช้ `lib/procedural.js` หา element และซ่อนด้วย inline style ทำซ้ำเมื่อหน้าเปลี่ยน (หน่วง 100ms) |
| Scriptlet ของ list | build สร้างไฟล์ `rules/scriptlets/<list>.js` (แผนที่โดเมน + engine) worker ลงทะเบียนเป็น content script แบบ `world: MAIN` + `document_start` เฉพาะโดเมนที่มี rule จึงรันก่อนสคริปต์ของเว็บแน่นอน เว็บที่หยุดบล็อกอยู่ใน `excludeMatches` |
| Scriptlet ของตัวกรองของฉัน | ใส่ด้วย `executeScript` ทันทีที่หน้า commit เร็ว แต่อาจช้ากว่าสคริปต์ช่วงแรกสุดของเว็บ (ข้อจำกัดของ MV3: โค้ดที่ไม่ได้อยู่ในแพ็กเกจลงทะเบียนล่วงหน้าไม่ได้) |
| ป๊อปอัป | `webNavigation.onCreatedNavigationTarget` → ติดตามแท็บใหม่ 5 วินาที (เผื่อเริ่มจาก about:blank หรือ redirect) → ถ้า URL ตรงตัวกรอง `$popup` และไม่ตรง exception จะปิดแท็บ |
| ความปลอดภัย | การตั้งค่าแก้ได้จากหน้า extension เท่านั้น picker แก้ได้แค่กฎซ่อนของเว็บที่ตัวเองรันอยู่ และรับเฉพาะคลิกจริง (`isTrusted`) |

## ข้อจำกัด (เรียงตามผลกระทบ)

- **YouTube (ทดลอง):** ทดสอบกับ YouTube จำลองเท่านั้น ยังไม่ได้ทดสอบกับ YouTube จริง YouTube เปลี่ยนรูปแบบบ่อยและอาจแสดงหน้าเตือนให้ปิดตัวบล็อกโฆษณา ซึ่งยังไม่ได้จัดการ
- **Facebook:** โพสต์ "ได้รับการสนับสนุน" ยังไม่ครอบคลุม เพราะ list ไม่มี rule และหน้าเว็บจงใจสุ่มชื่อ class
- **Scriptlet ของตัวกรองของฉัน:** อาจช้ากว่าสคริปต์ช่วงแรกสุดของเว็บ (ดูตารางด้านบน) ถ้าเว็บตรวจจับตั้งแต่วินาทีแรก ให้เพิ่ม rule นั้นเข้า `filters/prong-fixes.txt`
- **ยังไม่รองรับ:**
  - **Popunder:** เว็บเปลี่ยนหน้าเดิมเป็นโฆษณาและเปิดเนื้อหาในแท็บใหม่
  - **Filter บางรูปแบบ:** regex filter, `$csp`, `$redirect`, `$removeparam`, `:-abp-properties()`, `:style()`
  - **Scriptlet 7 ชื่อที่ EasyPrivacy ใช้:** เช่น `rmnt` และ `set-cookie` (รวม 14 filter)
- **Firefox:** ผ่าน `web-ext lint` (0 errors) แต่ยังไม่ได้ทดสอบบน Firefox จริง และไม่แสดงตัวเลขบนไอคอน

## License ของตัวกรอง

EasyList และ EasyPrivacy ใช้ license คู่ GPLv3 / CC BY-SA 3.0 ส่วน EasyList Thailand ดูที่ repository ของโปรเจกต์ รายละเอียดอยู่ใน `extension/rules/ATTRIBUTION.txt` หากจะเผยแพร่ extension ต้องปฏิบัติตามเงื่อนไขเหล่านี้
