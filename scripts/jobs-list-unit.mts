// scripts/jobs-list-unit.mts — unit test คำสั่ง "งาน" (lib/jobs-list.ts) ไม่ใช้บริการภายนอก
import assert from 'node:assert/strict';
import { formatJobsList, splitTitle, vehicleType } from '../lib/jobs-list';

const NOW = Date.parse('2026-12-27T23:00:00+07:00');
const ev = (eventId: string, date: string, time: string, summary: string, description = '') => ({
  eventId, summary, description, start: `${date}T${time}:00+07:00`,
});
const row = (booking_event_id: string, driver_id: string, status: string) =>
  ({ booking_event_id, calendar_id: '', driver_id, status, job_date: '', job_start_time: '', proposed_at: '', confirmed_at: '', notified_at: '' }) as never;
const drivers = [{ driver_id: 'ball', display_name: 'Ball' }, { driver_id: 'ext', display_name: 'Outside' }] as never;

const events = [
  ev('b', '2026-12-29', '09:00', 'WOA1 | B | X→Y | 2 Pax | 09:00'),
  ev('a', '2026-12-28', '09:00', 'GYGABCDEFGH | A & Co | X→Y | SUV | 4 Pax | 28Dec26 | 09:00', 'Driver: Outside (ext) สมชาย'),
  ev('cancel', '2026-12-28', '10:00', '❌ ยกเลิก | GYGZZZZZZZZ | C | 4 Pax', 'Booking No: GYGZZZZZZZZ'),
  ev('open', '2026-12-28', '11:00', 'TRA0013 | รับเข้า: สนามบิน → โรงแรม', 'Driver: ยังไม่ระบุ'),
  ev('last', '2027-01-02', '08:00', 'VTL1 | D | X→Y', 'Driver: Ball (ball)'),
  ev('far', '2027-01-03', '08:00', 'VTL2 | E | X→Y', 'Driver: Ball (ball)'),
];
const assignments = [row('b', 'ball', 'confirmed'), row('a', 'ext', 'confirmed'), row('cancel', 'ball', 'confirmed'), row('gone', 'ball', 'confirmed')];

const out = formatJobsList(events, assignments, drivers, NOW);
const text = out.map((m) => m.text).join('\n');
assert.ok(text.indexOf('A &amp; Co') < text.indexOf('WOA1'), 'เรียงตามวัน');
assert.ok(text.includes('สมชาย (นอก)'));
assert.ok(!text.includes('ยกเลิก |') && !text.includes('GYGZZZZZZZZ'), 'งานยกเลิกต้องไม่โชว์');
assert.ok(text.includes('VTL1') && !text.includes('VTL2'), 'แค่ 7 วัน');
assert.ok(text.includes('ยังไม่มีคนขับ 1 งาน'));
assert.ok(text.includes('❗ <b>2) จ 28 ธ.ค. · 11:00  ยังไม่มีคนขับ</b>'), 'งานว่างอยู่ตามลำดับวันเวลา');
// หนึ่งงานต่อหนึ่งข้อความ ปุ่มอยู่ใต้งานของตัวเอง
assert.equal(out.length, 1 + 4, 'หัวรายการ + งานละ 1 ข้อความ');
assert.equal(out[0].buttons, undefined);
assert.deepEqual(
  out.slice(1).map((m) => m.buttons!.flat().map((b) => b.callback_data)),
  [['unassign_ask:a'], ['reassign:open'], ['unassign_ask:b'], ['reassign:last']]
);
assert.ok(out.slice(1).every((m) => /(ธ\.ค\.|ม\.ค\.) · \d{2}:\d{2}/.test(m.text)), 'ทุกงานโชว์วันที่');

assert.deepEqual(splitTitle('Daytrip AAAA1111: Phuket→Ao Nang | Guest | 2+2 kids | Van | 13:00'), {
  ref: 'Daytrip AAAA1111', who: 'Guest · 2+2 kids', route: 'Phuket → Ao Nang',
});
assert.equal(vehicleType('A | B | SUV | 4 Pax', ''), 'SUV');
assert.equal(vehicleType('Daytrip: X | B', 'Vehicle: Toyota Hiace Commuter 10 Seater'), 'รถตู้');
assert.equal(vehicleType('A | B', 'Tour: Krabi: Private Tour (Private Car, 1-3 guests)'), 'เก๋ง');
assert.equal(vehicleType('TRA0001 | ส่งออก', '🚗 งานคนขับ – 28 ธ.ค.\n🚗 รถตู้ 2 คัน'), 'รถตู้');
assert.equal(vehicleType('BR-1 | B | X→Y', '⚠️ วันเดียวกันมีคิว Sören (Van)\nDriver: Ball'), '', 'ไม่หยิบรถของงานอื่นในบรรทัดเตือน');
assert.ok(text.includes('ไม่ระบุประเภทรถ'));
assert.equal(vehicleType('WOA1 | B | X→Y', ''), 'SUV หรือ รถตู้');
assert.equal(vehicleType('VTL123 | B | X→Y', ''), 'SUV หรือ รถตู้');
assert.equal(vehicleType('WOA1 | B', 'รถ: รถตู้'), 'รถตู้', 'event ระบุรถ ชนะค่าตั้งต้นของคู่ค้า');
assert.equal(vehicleType('WOA1 | B | X→Y | 4 Pax', ''), 'SUV หรือ รถตู้');
assert.equal(vehicleType('WOA1 | B | X→Y | 5 Pax', 'รถ: SUV'), 'รถตู้', 'เกิน 4 คนบังคับรถตู้');
assert.equal(vehicleType('VTL1 | B | X→Y', 'Pax: 2 adults + 3 children'), 'รถตู้');
assert.equal(vehicleType('VTL1 | B | X→Y', 'Pax: 4 (4 adults) | 5 bags'), 'SUV หรือ รถตู้');
assert.equal(vehicleType('BR-1 | B | X→Y | 6 Pax', ''), '', 'กฎจำนวนคนใช้เฉพาะ WOA/VTL');
console.log('jobs-list-unit: ผ่านทั้งหมด');
