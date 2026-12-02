# เผยแพร่ Prong บน store

ไฟล์ในโฟลเดอร์นี้คือทุกอย่างที่ต้องกรอกตอนส่ง extension ขึ้น store

| ไฟล์ | ใช้ทำอะไร |
|---|---|
| `listing-th.md`, `listing-en.md` | ชื่อ คำอธิบายสั้น และคำอธิบายเต็ม |
| `permissions.md` | เหตุผลของแต่ละ permission (ช่อง "Privacy practices" ของ Chrome Web Store) |
| `privacy-policy.md` | นโยบายความเป็นส่วนตัว ต้องเปิดเป็นหน้าเว็บสาธารณะและใส่ URL |
| `screenshots/` | ภาพหน้าจอ 1280×800 และ promo tile 440×280 (สร้างใหม่ด้วย `npm run store:screenshots`) |

> ต้องสมัครบัญชีผู้พัฒนาและกดส่งเอง Chrome Web Store มีค่าลงทะเบียนครั้งเดียว ตรวจราคาล่าสุดในหน้าสมัคร

## เตรียมไฟล์

```bash
npm run build:rules          # อัปเดตตัวกรองเป็นเวอร์ชันล่าสุด
npm test && npm run test:e2e
npm run package              # dist/prong-<version>.zip  → Chrome Web Store และ Edge Add-ons
npm run package:firefox      # dist/prong-firefox-<version>.zip → Firefox Add-ons (AMO)
npm run lint:firefox         # ตรวจด้วย web-ext ของ Mozilla ก่อนส่ง
```

ทุกครั้งที่ส่งเวอร์ชันใหม่ต้องขยับเลขเวอร์ชันก่อน: `npm run bump-version -- patch`

## Chrome Web Store

1. สมัครที่ Chrome Web Store Developer Dashboard (ใช้บัญชี Google)
2. **New item** → อัปโหลด `dist/prong-<version>.zip`
3. **Store listing:** คัดลอกจาก `listing-th.md` หรือ `listing-en.md` ใส่ไอคอน `extension/icons/icon-128.png` และภาพจาก `screenshots/`
4. **Privacy practices:**
   - Single purpose และเหตุผลของแต่ละ permission: คัดลอกจาก `permissions.md`
   - "Are you using remote code?": **No** (โค้ดทั้งหมดอยู่ในแพ็กเกจ ตัวกรองเป็นข้อมูลที่แปลงไว้ตอน build)
   - Data usage: ไม่ได้เก็บข้อมูลใด ๆ ติ๊ก certification ทั้ง 3 ข้อ
   - Privacy policy URL: ลิงก์ของ `privacy-policy.md` ที่เผยแพร่แล้ว เช่นผ่าน GitHub Pages
5. ส่งตรวจ extension ที่ขอสิทธิ์เข้าถึงทุกเว็บมักใช้เวลาตรวจนานกว่าปกติ

## Microsoft Edge Add-ons

ใช้ zip ไฟล์เดียวกับ Chrome สมัครที่ Microsoft Partner Center (โปรแกรม Edge) แล้วกรอกข้อมูลแบบเดียวกัน

## Firefox Add-ons (AMO)

1. สมัครบัญชีที่ addons.mozilla.org แล้วเข้า Developer Hub → **Submit a New Add-on**
2. อัปโหลด `dist/prong-firefox-<version>.zip`
3. **ส่ง source code ด้วย:** ไฟล์ใน `rules/` สร้างจากสคริปต์ AMO จึงต้องได้ source ไปตรวจ
   - zip ทั้งโปรเจกต์ รวมโฟลเดอร์ `lists/` เพื่อให้ build ได้ผลเหมือนเดิม และไม่รวม `node_modules/`
   - ขั้นตอน build สำหรับผู้ตรวจ: `npm ci && npm run build:rules:offline && npm run package:firefox`
4. ID ของ add-on อยู่ใน `scripts/build-firefox.mjs` (`GECKO_ID`) ถ้าจะเปลี่ยนต้องเปลี่ยนก่อนส่งครั้งแรก

**Warning ที่ `npm run lint:firefox` รายงานและอธิบายผู้ตรวจได้:**

- `COINMINER_USAGE_DETECTED` ใน `rules/easyprivacy.json`: เป็นรายชื่อโดเมนขุดเหรียญที่ EasyPrivacy **บล็อก** ไม่ได้รันมัน
- `UNSUPPORTED_API` `setExtensionActionOptions`: Firefox ไม่มี API นี้ โค้ดดักไว้แล้ว ผลคือ Firefox จะไม่แสดงตัวเลขบนไอคอน

## สิ่งที่ยังต่างกันระหว่าง browser

- **Firefox:** ตัวเลขจำนวนที่บล็อกบนไอคอนไม่แสดง เพราะไม่มี `setExtensionActionOptions`
- **Firefox:** ยังไม่ได้ทดสอบบน Firefox จริง ผ่านแค่ `web-ext lint` (0 errors) ควรลองด้วย `npx web-ext run --source-dir dist/firefox` บนเครื่องที่มี Firefox ก่อนส่ง
