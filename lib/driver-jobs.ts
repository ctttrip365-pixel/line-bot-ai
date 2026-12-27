// lib/driver-jobs.ts — คำสั่ง Telegram ของแชมป์ 2 อย่าง (แชมป์สั่ง 19 พ.ย. 2026):
//   1) งานคนขับ [ชื่อ] [เดือน]   → งานที่กำลังจะมาถึงของคนขับคนนั้นในเดือนนั้น (ไม่ใส่ชื่อ = ปุ่มเลือกคนขับ/ทุกคน)
//   2) งานว่าง [เดือน]            → งานที่ "ยังไม่มีคนขับ" ของวันที่เหลือในเดือนนั้น พร้อมปุ่มจัดคนขับ
//
// ข้อมูลมาจากแหล่งเดียวกับระบบเปลี่ยนคนขับ (lib/change-driver.ts): Calendar event + Assignments_Log
//   มีคนขับ = แถว Assignments_Log ล่าสุดเป็น confirmed/notified หรือ Calendar description มีบรรทัด "Driver: ชื่อ (id)"
//   ไม่มีคนขับ = ไม่เข้าเงื่อนไขข้างบน (แถว proposed = เสนอแล้วรอแชมป์ยืนยัน แสดงเป็นหมายเหตุ ยังนับว่าไม่มีคนขับ)

import { listCalendarEvents, isBookingEvent } from './gas-client';
import type { CalendarEventSummary } from './gas-client';
import { listAssignmentsStrict } from './assignments';
import type { AssignmentRow } from './assignments';
import { listDrivers } from './drivers';
import type { Driver } from './drivers';
import { sendTelegramMessage, type InlineButton } from './telegram';
import { toBangkokParts } from './date-range';
import { bangkokToday, dayLabel } from './thai-date';
import { monthLabelTh } from './sidejobs';
import { log } from './log';

const CHUNK = 10; // Telegram จำกัด 4,096 ตัวอักษร/ข้อความ → แบ่งส่งทีละ 10 งาน
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---------------------------------------------------------------- อ่านเดือนจากข้อความ

const MONTH_WORDS: Record<string, number> = {
  มค: 1, มกรา: 1, มกราคม: 1, jan: 1, january: 1,
  กพ: 2, กุมภา: 2, กุมภาพันธ์: 2, feb: 2, february: 2,
  มีค: 3, มีนา: 3, มีนาคม: 3, mar: 3, march: 3,
  เมย: 4, เมษา: 4, เมษายน: 4, apr: 4, april: 4,
  พค: 5, พฤษภา: 5, พฤษภาคม: 5, may: 5,
  มิย: 6, มิถุนา: 6, มิถุนายน: 6, jun: 6, june: 6,
  กค: 7, กรกฎา: 7, กรกฎาคม: 7, jul: 7, july: 7,
  สค: 8, สิงหา: 8, สิงหาคม: 8, aug: 8, august: 8,
  กย: 9, กันยา: 9, กันยายน: 9, sep: 9, sept: 9, september: 9,
  ตค: 10, ตุลา: 10, ตุลาคม: 10, oct: 10, october: 10,
  พย: 11, พฤศจิกา: 11, พฤศจิกายน: 11, nov: 11, november: 11,
  ธค: 12, ธันวา: 12, ธันวาคม: 12, dec: 12, december: 12,
};

export interface MonthArgs {
  month: string; // YYYY-MM
  rest: string; // ส่วนที่ไม่ใช่เดือน (เช่น ชื่อคนขับ)
}

/**
 * อ่านเดือนจากข้อความ: "ต.ค." "ตุลาคม" "10" "2026-11" "11/2026" "พ.ย. 2569" "เดือนนี้" "เดือนหน้า"
 * ไม่ระบุเดือน = เดือนปัจจุบัน; ระบุเดือนแต่ไม่ระบุปี = ปีนี้ ถ้าเดือนนั้นผ่านไปแล้วใช้ปีหน้า (เพราะถามถึงงานที่กำลังจะมาถึง)
 */
export function parseMonthArgs(args: string | undefined, now = Date.now()): MonthArgs {
  const [curY, curM] = bangkokToday(now).split('-').map(Number);
  let month: number | null = null;
  let year: number | null = null;
  let explicit: string | null = null;
  const rest: string[] = [];

  for (const raw of (args ?? '').split(/\s+/).filter(Boolean)) {
    const tok = raw.toLowerCase().replace(/[.,]/g, '');
    let m: RegExpMatchArray | null;
    if ((m = tok.match(/^(\d{4})-(\d{1,2})$/))) {
      explicit = `${m[1]}-${m[2].padStart(2, '0')}`;
    } else if ((m = tok.match(/^(\d{1,2})\/(\d{4})$/))) {
      const y = Number(m[2]);
      explicit = `${y >= 2500 ? y - 543 : y}-${m[1].padStart(2, '0')}`;
    } else if (/^\d{4}$/.test(tok)) {
      const y = Number(tok);
      year = y >= 2500 ? y - 543 : y;
    } else if (/^\d{1,2}$/.test(tok) && Number(tok) >= 1 && Number(tok) <= 12) {
      month = Number(tok);
    } else if (tok === 'เดือนนี้') {
      month = curM;
      year = curY;
    } else if (tok === 'เดือนหน้า') {
      month = curM === 12 ? 1 : curM + 1;
      year = curM === 12 ? curY + 1 : curY;
    } else if (MONTH_WORDS[tok]) {
      month = MONTH_WORDS[tok];
    } else {
      rest.push(raw);
    }
  }

  if (explicit) return { month: explicit, rest: rest.join(' ') };
  if (month === null) return { month: `${curY}-${String(curM).padStart(2, '0')}`, rest: rest.join(' ') }; // ไม่ระบุเดือน = เดือนนี้ (ปีลอยๆ ไม่มีเดือนถูกเมิน)
  const y = year ?? (month >= curM ? curY : curY + 1);
  return { month: `${y}-${String(month).padStart(2, '0')}`, rest: rest.join(' ') };
}

export interface MonthBounds {
  from: string; // วันแรกที่นับ (วันนี้ ถ้าเป็นเดือนปัจจุบัน; วันที่ 1 ถ้าเป็นเดือนหน้า)
  to: string; // วันสุดท้ายของเดือน
  past: boolean; // เดือนนั้นผ่านไปทั้งเดือนแล้ว
}

export function monthBounds(month: string, today = bangkokToday()): MonthBounds {
  const [y, m] = month.split('-').map(Number);
  const first = `${y}-${String(m).padStart(2, '0')}-01`;
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { from: first > today ? first : today, to: last, past: last < today };
}

// ---------------------------------------------------------------- จัดกลุ่มงาน

export interface MonthJob {
  eventId: string;
  date: string;
  time: string;
  summary: string; // รหัสจอง | แขก | เส้นทาง
  driverId?: string; // มีคนขับแล้ว (จากชีตหรือปฏิทิน)
  driverName?: string;
  proposedName?: string; // ไม่มีคนขับ แต่ระบบเสนอไว้แล้วรอแชมป์ยืนยัน
  needsReassign?: boolean; // คนขับเดิมลางาน/ถูกปลด ต้องจัดใหม่
}

/** ตัดชื่อ "(id)" ท้ายบรรทัด Driver: ออก เช่น "Nes (nes)" → { name: "Nes", id: "nes" } */
function parseDriverLine(desc: string): { name: string; id?: string } | null {
  const m = (desc || '').match(/^Driver:\s*(.+)$/m);
  if (!m) return null;
  const raw = m[1].trim();
  const idm = raw.match(/\(([^)]+)\)\s*$/);
  const name = raw.replace(/\s*\(.*\)\s*$/, '').trim();
  // "Driver: ยังไม่ระบุ" = ยังไม่มีคนขับ
  return name && !/^(ยังไม่|-)/.test(name) ? { name, id: idm?.[1]?.trim() } : null;
}

export function classifyJobs(
  events: CalendarEventSummary[],
  assignments: AssignmentRow[],
  drivers: Driver[],
  range: { from: string; to: string; nowMs?: number }
): MonthJob[] {
  const nowMs = range.nowMs ?? Date.now();
  const nameOf = (id: string) => drivers.find((d) => d.driver_id === id)?.display_name ?? id;
  const latest = new Map<string, AssignmentRow>();
  for (const a of assignments) latest.set(a.booking_event_id, a);

  const jobs: MonthJob[] = [];
  for (const ev of events) {
    if (!isBookingEvent(ev)) continue;
    const { date, time } = toBangkokParts(ev.start);
    if (date < range.from || date > range.to) continue;
    // งานของวันนี้ที่เลยเวลาไปแล้วเกิน 30 นาที ไม่ใช่ "ที่กำลังจะมาถึง" (เหมือนระบบเตือนงานไม่มีคนขับ)
    if (new Date(`${date}T${time}:00+07:00`).getTime() < nowMs - 30 * 60000) continue;

    const job: MonthJob = { eventId: ev.eventId, date, time, summary: ev.summary.split('|').slice(0, 3).join('|').trim() };
    const row = latest.get(ev.eventId);
    if (row && (row.status === 'confirmed' || row.status === 'notified')) {
      job.driverId = row.driver_id;
      job.driverName = nameOf(row.driver_id);
    } else {
      const line = parseDriverLine(ev.description);
      if (line) {
        job.driverId = line.id ?? drivers.find((d) => d.display_name.toLowerCase() === line.name.toLowerCase())?.driver_id;
        job.driverName = line.name;
      } else {
        if (row?.status === 'proposed') job.proposedName = nameOf(row.driver_id);
        if (row?.status === 'needs_reassignment') job.needsReassign = true;
      }
    }
    jobs.push(job);
  }
  return jobs.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
}

export type DriverMatch = { ok: true; driver: Driver } | { ok: false; error: string };

/** ชื่อ/ไอดีคนขับที่แชมป์พิมพ์ (ตัวพิมพ์เล็กใหญ่ไม่สน, พิมพ์ขึ้นต้นก็ได้ ถ้าตรงคนเดียว) */
export function resolveDriver(query: string, drivers: Driver[]): DriverMatch {
  const q = query.trim().toLowerCase();
  const active = drivers.filter((d) => String(d.active).toUpperCase() === 'TRUE');
  const exact = active.filter((d) => d.display_name.toLowerCase() === q || d.driver_id.toLowerCase() === q);
  if (exact.length === 1) return { ok: true, driver: exact[0] };
  const loose = active.filter((d) => d.display_name.toLowerCase().startsWith(q) || d.driver_id.toLowerCase().startsWith(q));
  if (loose.length === 1) return { ok: true, driver: loose[0] };
  if (loose.length > 1) return { ok: false, error: `"${query}" ตรงกับหลายคน: ${loose.map((d) => d.display_name).join(', ')} — พิมพ์ให้ชัดขึ้นครับ` };
  return { ok: false, error: `ไม่พบคนขับชื่อ "${query}" — ที่มี: ${active.map((d) => d.display_name).join(', ')}` };
}

// ---------------------------------------------------------------- จัดรูปข้อความ

const jobLine = (j: MonthJob, i: number, withDriver: boolean) =>
  `${i + 1}. ${dayLabel(j.date)} ${j.time} — ${esc(j.summary)}${withDriver && j.driverName ? `\n    คนขับ: ${esc(j.driverName)}` : ''}${
    j.proposedName ? `\n    ⏳ เสนอ ${esc(j.proposedName)} ไว้แล้ว รอยืนยัน` : ''
  }${j.needsReassign ? '\n    ⚠️ ต้องจัดคนขับใหม่ (คนเดิมไม่ว่าง)' : ''}`;

async function sendChunked(header: (n: number, total: number) => string, jobs: MonthJob[], withDriver: boolean, button: (j: MonthJob, i: number) => InlineButton): Promise<void> {
  const total = Math.ceil(jobs.length / CHUNK);
  for (let i = 0; i < jobs.length; i += CHUNK) {
    const n = i / CHUNK + 1;
    const slice = jobs.slice(i, i + CHUNK);
    await sendTelegramMessage(
      [header(n, total), '', ...slice.map((j, k) => jobLine(j, i + k, withDriver)), '', 'กดปุ่มด้านล่างเพื่อจัด/เปลี่ยนคนขับของงานนั้นได้เลยครับ'].join('\n'),
      slice.map((j, k) => [button(j, i + k)])
    );
  }
}

const rangeText = (b: MonthBounds, today: string) =>
  b.from === today ? `ตั้งแต่วันนี้ (${dayLabel(b.from)}) ถึง ${dayLabel(b.to)}` : `${dayLabel(b.from)} – ${dayLabel(b.to)}`;

async function loadJobs(b: MonthBounds, nowMs: number): Promise<MonthJob[]> {
  const [cal, assignments, drivers] = await Promise.all([
    listCalendarEvents(`${b.from}T00:00:00+07:00`, `${b.to}T23:59:59+07:00`),
    listAssignmentsStrict(),
    listDrivers(),
  ]);
  if (!cal.ok || !cal.data) throw new Error('calendar_read_failed');
  return classifyJobs(cal.data, assignments, drivers, { from: b.from, to: b.to, nowMs });
}

const READ_FAILED =
  '⚠️ ดึงงานจากปฏิทินไม่ได้ (Apps Script ช้า/ไม่ตอบ) — ไม่ได้แปลว่าไม่มีงาน ลองพิมพ์คำสั่งอีกครั้งในอีก 1 นาทีครับ';

// ---------------------------------------------------------------- คำสั่ง: งานว่าง [เดือน]

/** งานที่ยังไม่มีคนขับ ของวันที่เหลือในเดือน */
export async function runUnassignedJobs(args?: string, nowMs = Date.now()): Promise<void> {
  try {
    const today = bangkokToday(nowMs);
    const { month, rest } = parseMonthArgs(args, nowMs);
    if (rest) {
      await sendTelegramMessage(`❓ อ่าน "${esc(rest)}" ไม่ออกครับ — พิมพ์เช่น <code>งานว่าง</code>, <code>งานว่าง พ.ย.</code>, <code>งานว่าง เดือนหน้า</code>`);
      return;
    }
    const b = monthBounds(month, today);
    if (b.past) {
      await sendTelegramMessage(`เดือน${monthLabelTh(month)} ผ่านไปแล้ว ไม่มีงานที่กำลังจะมาถึงครับ`);
      return;
    }
    await sendTelegramMessage(`⏳ กำลังดึงงานเดือน${monthLabelTh(month)} (${rangeText(b, today)})... ถ้า Apps Script ช้าอาจใช้เวลาครึ่งนาที`);
    const all = await loadJobs(b, nowMs);
    const jobs = all.filter((j) => !j.driverId && !j.driverName);
    if (jobs.length === 0) {
      await sendTelegramMessage(`✅ เดือน${monthLabelTh(month)} (${rangeText(b, today)}) ทุกงานมีคนขับแล้ว (${all.length} งาน) ครับ`);
      return;
    }
    await sendChunked(
      (n, total) => `⚠️ <b>งานที่ยังไม่มีคนขับ — ${monthLabelTh(month)} (${jobs.length} จาก ${all.length} งาน)</b>${total > 1 ? ` ชุด ${n}/${total}` : ''}\n${rangeText(b, today)}`,
      jobs,
      false,
      (j) => ({ text: `👤 จัดคนขับ ${j.date.slice(5)} ${j.time}`, callback_data: `reassign:${j.eventId}` })
    );
    log.info('driver_jobs.unassigned_sent', { month, count: jobs.length });
  } catch (err) {
    log.error('driver_jobs.unassigned_failed', { err: (err as Error).message });
    await sendTelegramMessage(READ_FAILED);
  }
}

// ---------------------------------------------------------------- คำสั่ง: งานคนขับ [ชื่อ] [เดือน]

/** ไม่ใส่ชื่อ → ปุ่มเลือกคนขับ (+ ทุกคน); ใส่ชื่อ → แสดงงานเลย */
export async function runDriverJobs(args?: string, nowMs = Date.now()): Promise<void> {
  try {
    const { month, rest } = parseMonthArgs(args, nowMs);
    const drivers = await listDrivers();
    if (!rest) {
      const active = drivers.filter((d) => String(d.active).toUpperCase() === 'TRUE');
      const buttons: InlineButton[][] = [];
      for (let i = 0; i < active.length; i += 2) {
        buttons.push(active.slice(i, i + 2).map((d) => ({ text: d.display_name, callback_data: `dj_pick:${d.driver_id}:${month}` })));
      }
      buttons.push([{ text: '👥 ทุกคน', callback_data: `dj_pick:all:${month}` }]);
      await sendTelegramMessage(`📋 <b>ดูงานที่กำลังจะมาถึง — ${monthLabelTh(month)}</b>\nเลือกคนขับครับ (หรือพิมพ์ <code>งานคนขับ ชื่อ เดือน</code>)`, buttons);
      return;
    }
    const m = resolveDriver(rest, drivers);
    if (!m.ok) {
      await sendTelegramMessage(`❓ ${esc(m.error)}`);
      return;
    }
    await runDriverJobsFor(m.driver.driver_id, month, nowMs);
  } catch (err) {
    log.error('driver_jobs.cmd_failed', { err: (err as Error).message });
    await sendTelegramMessage(READ_FAILED);
  }
}

/** แสดงงานของคนขับ 1 คน (driverKey = driver_id) หรือทุกคน (driverKey = 'all') ในเดือนนั้น */
export async function runDriverJobsFor(driverKey: string, month: string, nowMs = Date.now()): Promise<void> {
  try {
    const today = bangkokToday(nowMs);
    const b = monthBounds(month, today);
    if (b.past) {
      await sendTelegramMessage(`เดือน${monthLabelTh(month)} ผ่านไปแล้ว ไม่มีงานที่กำลังจะมาถึงครับ`);
      return;
    }
    const drivers = await listDrivers();
    const who = driverKey === 'all' ? null : drivers.find((d) => d.driver_id === driverKey);
    if (driverKey !== 'all' && !who) {
      await sendTelegramMessage(`❓ ไม่พบคนขับรหัส "${esc(driverKey)}" ครับ`);
      return;
    }
    await sendTelegramMessage(`⏳ กำลังดึงงาน${who ? `ของ ${esc(who.display_name)} ` : 'ของทุกคน '}เดือน${monthLabelTh(month)}... ถ้า Apps Script ช้าอาจใช้เวลาครึ่งนาที`);
    const all = await loadJobs(b, nowMs);
    const assigned = all.filter((j) => j.driverId || j.driverName);
    const jobs = who
      ? assigned.filter((j) => j.driverId === who.driver_id || (!j.driverId && j.driverName?.toLowerCase() === who.display_name.toLowerCase()))
      : assigned.sort((a, c) => (a.driverName ?? '').localeCompare(c.driverName ?? '') || (a.date + a.time).localeCompare(c.date + c.time));

    const title = who ? `งานของ ${esc(who.display_name)}` : 'งานของทุกคน';
    if (jobs.length === 0) {
      await sendTelegramMessage(`✅ ${title} ที่กำลังจะมาถึงใน${monthLabelTh(month)} (${rangeText(b, today)}): ไม่มีงานครับ`);
      return;
    }
    await sendChunked(
      (n, total) => `📋 <b>${title} ที่กำลังจะมาถึง — ${monthLabelTh(month)} (${jobs.length} งาน)</b>${total > 1 ? ` ชุด ${n}/${total}` : ''}\n${rangeText(b, today)}`,
      jobs,
      !who,
      (j, i) => ({ text: `🔄 #${i + 1} ${j.date.slice(5)} ${j.time}${who ? '' : ` ${j.driverName ?? ''}`}`.trim(), callback_data: `reassign:${j.eventId}` })
    );
    log.info('driver_jobs.sent', { month, driver: driverKey, count: jobs.length });
  } catch (err) {
    log.error('driver_jobs.failed', { err: (err as Error).message });
    await sendTelegramMessage(READ_FAILED);
  }
}
