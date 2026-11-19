// scripts/driver-jobs-unit.mts — unit test คำสั่ง Telegram "งานคนขับ [ชื่อ] [เดือน]" และ "งานว่าง [เดือน]"
// ไม่แตะบริการจริง: Apps Script / Telegram ถูก stub (ข้อมูลทั้งหมดเป็นของปลอม)
// รัน: npx tsx scripts/driver-jobs-unit.mts
import assert from 'node:assert/strict';

process.env.CALENDAR_WEBHOOK_URL = 'http://gas.fake/exec';
process.env.TELEGRAM_BOT_TOKEN = 'SIMTOKEN';
process.env.TELEGRAM_CHAMP_CHAT_ID = '999';

const ev = (id: string, start: string, summary: string, description = 'Booking No: X') => ({ eventId: id, start, summary, description });
const events = [
  ev('E1', '2026-11-20T14:00:00+07:00', 'VTL3093 | Mr.Abu | Paradise KYN→Adam Krabi', 'Booking No: VTL3093\nDriver: Nes (nes)'), // คนขับจากปฏิทิน
  ev('E2', '2026-11-25T10:20:00+07:00', 'CTT-261120-AB12 | Somchai | Krabi Airport→Ao Nang'), // ชีต: ball
  ev('E3', '2026-11-22T09:00:00+07:00', 'VTL3100 | Guest C | Ao Nang→Phuket'), // เสนอ sun รอยืนยัน
  ev('E4', '2026-11-19T08:00:00+07:00', 'VTL3000 | Past Today | A→B'), // วันนี้ที่เลยเวลาแล้ว (ต้องไม่ติด)
  ev('E5', '2026-11-19T15:00:00+07:00', 'VTL3101 | Today Later | A→B'), // วันนี้ยังไม่ถึงเวลา ไม่มีคนขับ
  ev('E6', '2026-11-30T23:00:00+07:00', 'VTL3102 | Last Day | A→B'), // วันสุดท้ายของเดือน ไม่มีคนขับ
  ev('E7', '2026-12-01T10:00:00+07:00', 'VTL3103 | Next Month | A→B'), // เดือนหน้า
  ev('E8', '2026-11-21T09:00:00+07:00', 'Suttana | Shift G3* | TAB 1', 'Suttana | Shift G3* | TAB 1'), // ไม่ใช่ booking
  ev('E9', '2026-11-28T12:00:00+07:00', 'VTL3104 | Needs Re | A→B'), // needs_reassignment
  ev('E10', '2026-11-27T08:00:00+07:00', 'VTL3105 | Nes Job 2 | A→B'), // ชีต: nes
];
const row = (id: string, driver: string, status: string) => ({ booking_event_id: id, calendar_id: 'x', driver_id: driver, status, job_date: '', job_start_time: '', proposed_at: '', confirmed_at: '', notified_at: '' });
const assignments = [row('E2', 'ball', 'confirmed'), row('E3', 'sun', 'proposed'), row('E9', 'ball', 'needs_reassignment'), row('E10', 'nes', 'notified')];
const drv = (id: string, name: string) => ({ driver_id: id, display_name: name, line_user_id: '', phone: '', license_class: '', license_expiry: '', active: 'TRUE', role: 'driver', joined_date: '', notes: '' });
const driverRows = [drv('champ', 'Champ'), drv('ball', 'Ball'), drv('sun', 'Sun'), drv('nes', 'Nes')];

let allEvents = events;
const sent: Array<{ text: string; buttons?: Array<Array<{ text: string; callback_data: string }>> }> = [];
globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
  const url = String(input);
  const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.includes('api.telegram.org')) {
    if (url.endsWith('/sendMessage')) {
      const b = JSON.parse(init!.body!);
      sent.push({ text: b.text, buttons: b.reply_markup?.inline_keyboard });
    }
    return json({ ok: true, result: { message_id: 1 } });
  }
  if (url.startsWith('http://gas.fake')) {
    const b = JSON.parse(init!.body!);
    if (b.action === 'calendar_list') return json({ ok: true, data: allEvents });
    if (b.action === 'sheet_read') return json({ ok: true, data: b.tab === 'Assignments_Log' ? assignments : b.tab === 'Drivers' ? driverRows : [] });
  }
  return json({ ok: true });
}) as typeof fetch;

const NOW = Date.parse('2026-11-19T10:00:00+07:00');
const { parseMonthArgs, monthBounds, resolveDriver, classifyJobs, runDriverJobs, runDriverJobsFor, runUnassignedJobs } = await import('../lib/driver-jobs');
const { listDrivers } = await import('../lib/drivers');
const drivers = await listDrivers();
assert.equal(drivers.length, 4, 'ต้องอ่านรายชื่อคนขับจาก stub ได้');

// ---------- อ่านเดือน
assert.deepEqual(parseMonthArgs(undefined, NOW), { month: '2026-11', rest: '' });
assert.deepEqual(parseMonthArgs('พ.ย.', NOW), { month: '2026-11', rest: '' });
assert.deepEqual(parseMonthArgs('ม.ค.', NOW), { month: '2027-01', rest: '' }); // เดือนที่ผ่านแล้ว = ปีหน้า
assert.deepEqual(parseMonthArgs('ต.ค.', NOW), { month: '2027-10', rest: '' });
assert.deepEqual(parseMonthArgs('เดือนหน้า', NOW), { month: '2026-12', rest: '' });
assert.deepEqual(parseMonthArgs('Nes 12', NOW), { month: '2026-12', rest: 'Nes' });
assert.deepEqual(parseMonthArgs('Nes', NOW), { month: '2026-11', rest: 'Nes' });
assert.deepEqual(parseMonthArgs('2027-03', NOW), { month: '2027-03', rest: '' });
assert.deepEqual(parseMonthArgs('11/2569', NOW), { month: '2026-11', rest: '' });
assert.deepEqual(parseMonthArgs('ธันวาคม 2569', NOW), { month: '2026-12', rest: '' });

// ---------- ช่วงวัน
assert.deepEqual(monthBounds('2026-11', '2026-11-19'), { from: '2026-11-19', to: '2026-11-30', past: false });
assert.deepEqual(monthBounds('2026-12', '2026-11-19'), { from: '2026-12-01', to: '2026-12-31', past: false });
assert.equal(monthBounds('2026-10', '2026-11-19').past, true);

// ---------- คนขับ
assert.ok(resolveDriver('nes', drivers).ok && resolveDriver('NE', drivers).ok);
assert.ok(!resolveDriver('zz', drivers).ok);
assert.equal(resolveDriver('S', drivers).ok, true); // Sun คนเดียวที่ขึ้นต้น S

// ---------- จัดกลุ่มงาน
const jobs = classifyJobs(events, assignments as never, drivers, { from: '2026-11-19', to: '2026-11-30', nowMs: NOW });
assert.deepEqual(jobs.map((j) => j.eventId), ['E5', 'E1', 'E3', 'E2', 'E10', 'E9', 'E6'], 'ตัด E4 (เลยเวลาวันนี้) E7 (เดือนหน้า) E8 (ไม่ใช่ booking)');
const by = (id: string) => jobs.find((j) => j.eventId === id)!;
assert.equal(by('E1').driverName, 'Nes'); // จากบรรทัด Driver: ในปฏิทิน
assert.equal(by('E1').driverId, 'nes');
assert.equal(by('E2').driverName, 'Ball'); // จากชีต
assert.equal(by('E3').driverId, undefined);
assert.equal(by('E3').proposedName, 'Sun');
assert.equal(by('E9').needsReassign, true);

// ---------- งานว่าง
sent.length = 0;
await runUnassignedJobs(undefined, NOW);
const un = sent.map((s) => s.text).join('\n');
assert.ok(un.includes('งานที่ยังไม่มีคนขับ') && un.includes('4 จาก 7 งาน'), un); // E5 E3 E9 E6 ไม่มีคนขับ จากทั้งหมด 7
assert.ok(un.includes('VTL3101') && un.includes('VTL3100') && un.includes('VTL3104') && un.includes('VTL3102'));
assert.ok(!un.includes('VTL3093') && !un.includes('CTT-261120') && !un.includes('VTL3000') && !un.includes('VTL3103'));
assert.ok(un.includes('เสนอ Sun ไว้แล้ว รอยืนยัน') && un.includes('ต้องจัดคนขับใหม่'));
const unButtons = sent.flatMap((s) => (s.buttons ?? []).flat().map((b) => b.callback_data));
assert.deepEqual(unButtons.sort(), ['reassign:E3', 'reassign:E5', 'reassign:E6', 'reassign:E9']);

// เดือนหน้า: เหลือ E7 ไม่มีคนขับ
sent.length = 0;
await runUnassignedJobs('เดือนหน้า', NOW);
assert.ok(sent.map((s) => s.text).join('\n').includes('VTL3103'));

// ทุกงานมีคนขับแล้ว
const saved = allEvents;
allEvents = [events[0], events[1]];
sent.length = 0;
await runUnassignedJobs(undefined, NOW);
assert.ok(sent.map((s) => s.text).join('\n').includes('ทุกงานมีคนขับแล้ว (2 งาน)'));
allEvents = saved;

// เดือนที่ผ่านแล้ว + พิมพ์ผิด
sent.length = 0;
await runUnassignedJobs('2026-10', NOW);
assert.ok(sent.map((s) => s.text).join('\n').includes('ผ่านไปแล้ว'));
sent.length = 0;
await runUnassignedJobs('อะไรสักอย่าง', NOW);
assert.ok(sent.map((s) => s.text).join('\n').includes('อ่าน "อะไรสักอย่าง" ไม่ออก'));

// ---------- งานคนขับ
sent.length = 0;
await runDriverJobs('Nes พ.ย.', NOW);
const nes = sent.map((s) => s.text).join('\n');
assert.ok(nes.includes('งานของ Nes') && nes.includes('2 งาน') && nes.includes('VTL3093') && nes.includes('VTL3105'), nes);
assert.ok(!nes.includes('CTT-261120') && !nes.includes('VTL3101'));
assert.deepEqual(sent.flatMap((s) => (s.buttons ?? []).flat().map((b) => b.callback_data)).sort(), ['reassign:E1', 'reassign:E10']);

// ไม่ใส่ชื่อ → ปุ่มเลือกคนขับ + ทุกคน
sent.length = 0;
await runDriverJobs(undefined, NOW);
const pickBtns = sent.flatMap((s) => (s.buttons ?? []).flat().map((b) => b.callback_data));
assert.ok(pickBtns.includes('dj_pick:nes:2026-11') && pickBtns.includes('dj_pick:all:2026-11') && pickBtns.length === 5);

// กดปุ่มเลือกคนขับ → งานของ Ball
sent.length = 0;
await runDriverJobsFor('ball', '2026-11', NOW);
assert.ok(sent.map((s) => s.text).join('\n').includes('CTT-261120-AB12'));

// ทุกคน → เห็นชื่อคนขับกำกับ
sent.length = 0;
await runDriverJobsFor('all', '2026-11', NOW);
const all = sent.map((s) => s.text).join('\n');
assert.ok(all.includes('งานของทุกคน') && all.includes('3 งาน') && all.includes('คนขับ: Ball') && all.includes('คนขับ: Nes'));

// คนขับที่ไม่มีงาน / ชื่อไม่ตรง
sent.length = 0;
await runDriverJobsFor('sun', '2026-11', NOW);
assert.ok(sent.map((s) => s.text).join('\n').includes('ไม่มีงานครับ'));
sent.length = 0;
await runDriverJobs('ซซซ', NOW);
assert.ok(sent.map((s) => s.text).join('\n').includes('ไม่พบคนขับ'));

console.log('ALL OK');
