# แผน: ย้าย WB-UPH จาก SQLite central.db ไป PostgreSQL

> สถานะ: **ร่าง — รออนุมัติก่อนแก้โค้ด**
> ไฟล์หลักที่กระทบ: `src/routes/wb-uph.ts`, `src/db-sqlite.ts` (ใช้แทนด้วย pool ใหม่), `.env.example`
> ค่าเชื่อมต่อ **ห้ามเขียนรหัสผ่านลงในเอกสาร/โค้ด** ให้ใส่ใน `.env` ของ backend เท่านั้น

Written for: ทีมที่ดูแล dashboard-api และคนที่ต้องอนุมัติการเปลี่ยนแหล่งข้อมูล

---

## 1. ปัญหาเดิม

- `CENTRAL_DB_PATH` ถูกใช้เปิดไฟล์ SQLite ด้วย `better-sqlite3` โดยตรง (`src/db-sqlite.ts`)
- ใส่ URL `postgres://...` ลงใน `CENTRAL_DB_PATH` จะไม่ทำงาน เพราะโค้ดพยายามเปิดเป็นไฟล์
- SQL ทั้ง 6 endpoint ของ wb-uph เขียนด้วย dialect ของ SQLite (`datetime(?, '-2 days')`, `julianday()`, `MAX(a, b)` แบบ scalar, placeholder `?` และ `:name`)
- จุดเชื่อมต่อ: `getSqliteDb()` ถูกเรียกในทุก route ของ wb-uph (`wb-uph.ts:97,132,175,203,257,292`)

## 2. เป้าหมาย

- ทุก endpoint `/api/v1/wb-uph/*` อ่านจาก PostgreSQL (`uph_central`) ผ่าน reader role
- **response shape ไม่เปลี่ยน** (frontend ไม่ต้องแก้)
- ผลลัพธ์ตัวเลขเท่ากับ SQLite replica สำหรับช่วงเวลาที่มีข้อมูลทั้งสองฝั่ง

## 3. การออกแบบ

### 3.1 ค่าเชื่อมต่อ
- ตัวแปรใหม่ `WB_PG_URL` ใน `.env` (ไม่ใช้ `CENTRAL_DB_PATH` แล้ว)
- ตัวแปรเดิมยังคงอยู่สำหรับ `DA_DB_URL` (DA-UPH) โดยไม่กระทบ
- แนะนำให้ reader role มีสิทธิ์ SELECT อย่างเดียว และ `pool` ตั้ง `statement_timeout` เพื่อกัน query ค้าง

### 3.2 โมดูลใหม่
- `src/db-wb-pg.ts` สร้าง `Pool` จาก `WB_PG_URL` (คล้าย `db-pg.ts` ที่มีอยู่)
- `db-sqlite.ts` ไม่ถูก import จาก wb-uph อีก (เก็บไว้ก่อนจนกว่าจะยืนยันผล แล้วค่อยลบ)

### 3.3 การแปลง SQL (รายการที่ต้องแก้)

| จุดใน `wb-uph.ts` | SQLite | PostgreSQL |
|---|---|---|
| `loadPreBaselines` (บรรทัด 72-74) | `datetime(?, '-2 days')`, `?` | `$1::timestamp - interval '2 days'`, `$n` |
| summary (103-107) | `voided=0`, `?` | `voided = false` (ตรวจ type จริงก่อน), `$n` |
| hourly (138-141) | `${PKG}` ใช้ `||`, `SUBSTR`, `LENGTH` | ใช้ได้เหมือนกัน แต่ต้องทดสอบ |
| packages (183-194) | `MAX(0, MAX(...) - COALESCE(...))` (scalar MAX), `julianday(...)` | `GREATEST(0, MAX(...) - ...)`, `EXTRACT(EPOCH FROM (a - b))/86400` |
| machines (216-220) | `LIKE ? || '(%'` | `LIKE $n \|\| '(%'` |
| machines maxUph (242-246) | `datetime(?, '-1 days')` | `$1::timestamp - interval '1 day'` |
| records (264-283) | `:name` named params, `LAG()` ใช้ได้, `julianday` | แปลง named → `$n`, `julianday` → EXTRACT |
| monitor (301-312) | `(SELECT ... ORDER BY ... LIMIT 1)` | ใช้ได้เหมือนกัน |

- ตรรกะ JS (`resetAwareTotal`, `carryoverBaseline`, `shiftWindow`, `slotEndForHour`, `parseTsSecs`) **ไม่เปลี่ยน**
- ข้อเสนอแนะ (ไม่บังคับในรอบนี้): `buildPkgClause` ประกอบ `IN (...)` จาก string โดยตรง แม้ escape `'` แล้ว แต่ควรเปลี่ยนเป็น parameter (`= ANY($n)`) ระหว่างย้าย

### 3.4 ประเด็นเรื่องเวลาและชนิดข้อมูล (ต้องตรวจก่อนลงมือ)
- `created_at` ใน SQLite เป็น text `YYYY-MM-DD HH:MM:SS` แต่ใน PostgreSQL อาจเป็น `timestamp` หรือ `timestamptz` ถ้าเป็น `timestamptz` การเปรียบเทียบกับ `shiftWindow` (ไม่มี timezone) อาจคลาดเคลื่อน
- `parseTsSecs` บังคับ `+07:00` ถ้า DB เก็บเวลาเป็น UTC ต้องปรับ
- `voided` อาจเป็น integer หรือ boolean ใน PG

## 4. ขั้นตอน

1. **สำรวจ schema (read-only)**: `uph_records` คอลัมน์และชนิดข้อมูล, จำนวนแถว, `max(created_at)`, ช่วงวันที่ที่มีข้อมูล
   → ตรวจว่าข้อมูลใน `uph_central` มีถึงวันปัจจุบันหรือหยุดที่ 2026-12-10 เหมือน replica เดิม
2. เพิ่ม `db-wb-pg.ts` และตัวแปร `WB_PG_URL` ใน `.env.example`
3. แปลง SQL ทีละ endpoint ตามตารางข้อ 3.3 (ทำทีละ route เพื่อ review ง่าย)
4. ทดสอบเทียบผล: รันทั้ง SQLite replica และ PG กับ query เดียวกัน
   - 2026-09-08 D, 2026-12-10 N (ช่วงที่มีข้อมูลทั้งสองฝั่ง)
   - ตรวจ `total_bonded`, `active_machines`, ผล hourly ทุก slot, machines/packages/records/monitor
5. ถ้าตรงกัน ลบ dependency `better-sqlite3` และ `db-sqlite.ts` ออก (แยกเป็น PR อีกรอบ)

## 5. เกณฑ์ผ่าน (Acceptance)

- [ ] ทุก endpoint wb-uph คืน `status:"ok"` ด้วย `WB_PG_URL` และไม่ต้องใช้ `CENTRAL_DB_PATH`
- [ ] `summary.total_bonded` ตรงกับ SQLite replica ภายในช่วงที่ทั้งสองฝั่งมีข้อมูล (ทดสอบอย่างน้อย 2 กะ)
- [ ] `hourly` ผลรายแพ็กเกจต่อ slot ตรงกัน
- [ ] `machines` และ `monitor` ตรงกันในจำนวนเครื่องและสถานะ
- [ ] response shape ไม่เปลี่ยน (frontend ไม่ต้องแก้โค้ด)
- [ ] ไม่มีรหัสผ่านในโค้ด, เอกสาร, หรือ log

## 6. ความเสี่ยง

| ความเสี่ยง | ผลกระทบ | แนวทางลด |
|---|---|---|
| ความแตกต่างของชนิด timestamp/timezone | ตัวเลข shift ผิด | ตรวจ schema ก่อน + เทียบผลกับ replica |
| `MAX(0, ...)` scalar ที่ไม่มีใน PG | query error | ใช้ `GREATEST` |
| ข้อมูล PG ไม่ครบเท่า replica | ตัวเลขต่างจากเดิม | ตรวจ `max(created_at)` ก่อนเปลี่ยน |
| query ช้าบน PG | endpoint timeout | ตรวจ index บน `(voided, created_at)`, `(machine_id, lot_id, created_at)` |
| รหัสผ่านที่ถูกแชร์ในแชต | การเข้าถึงโดยไม่ได้รับอนุญาต | เปลี่ยนรหัสผ่าน reader role ถ้าเคยแชร์ออกไป |

## 7. สิ่งที่ยังไม่รู้ (ต้องยืนยัน)
- schema จริงของ `uph_central.uph_records`
- PG มีข้อมูลถึงวันไหน
- ใครเป็นผู้ดูแล replication (ถ้ามี) และ PG จะถูกอัปเดตต่อเนื่องหรือไม่
