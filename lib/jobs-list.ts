// lib/jobs-list.ts — คำสั่ง Telegram "งาน": งาน 7 วันข้างหน้า (รวมงานที่ยังไม่มีคนขับ ติด ❗) เรียงตามวันเวลา อ่านง่ายบนมือถือ
// ยึดปฏิทินเป็นหลัก (classifyJobs) — งานที่ยกเลิก/ลบจากปฏิทินแล้วจะไม่โชว์ แม้ชีต Assignments_Log ยังค้างอยู่

import { listCalendarEvents, type CalendarEventSummary } from './gas-client';
import { listAssignmentsStrict, type AssignmentRow } from './assignments';
import { listDrivers, type Driver } from './drivers';
import { classifyJobs, type MonthJob } from './driver-jobs';
import { sendTelegramMessage, type InlineButton } from './telegram';
import { bangkokToday, addDaysYmd, dayLabel } from './thai-date';

export const JOBS_WINDOW_DAYS = 7;

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** แยกชื่อ event ("รหัส | แขก | ต้นทาง→ปลายทาง | N Pax | ...") เป็นส่วนๆ สำหรับจัดบรรทัด */
export function splitTitle(summary: string): { ref: string; who: string; route: string } {
  let parts = summary.split('|').map((p) => p.trim()).filter(Boolean);
  // "Daytrip AAAA1111: Phuket→Ao Nang | ..." — รหัสกับเส้นทางอยู่ช่องเดียวกัน
  const dt = parts[0]?.match(/^(daytrip\b[^:]*):\s*(.*→.*)$/i);
  if (dt) parts = [dt[1].trim(), dt[2].trim(), ...parts.slice(1)];

  const route = parts.find((p) => p.includes('→')) ?? '';
  // ตัดช่องเวลา วันที่ และประเภทรถ ออก (เวลา/วันโชว์จากปฏิทินอยู่แล้ว)
  const rest = parts.filter(
    (p) => p !== route && !/^\d{1,2}:\d{2}$/.test(p) && !/^\d{1,2}[A-Za-z]{3}\d{2}$/.test(p) && !/^(van|suv|sedan|เก๋ง|รถตู้)$/i.test(p)
  );
  const hasRef = rest.length > 1 && (/\d/.test(rest[0]) || /^daytrip\b/i.test(rest[0]));
  return {
    ref: hasRef ? rest[0] : '',
    who: (hasRef ? rest.slice(1) : rest).join(' · '),
    route: route.replace(/\s*→\s*/g, ' → '),
  };
}

const carIn = (t: string) =>
  /suv/i.test(t) ? 'SUV' : /sedan|เก๋ง|\bcar\b/i.test(t) ? 'เก๋ง' : /\bvan\b|hiace|commuter|minibus|รถตู้/i.test(t) ? 'รถตู้' : '';

/** จำนวนคนรวมเด็ก: บรรทัด "Pax: 2 adults + 3 children" = 5, ชื่อ event "5 Pax"; สองที่ไม่ตรงกันเอาค่ามาก */
function paxCount(summary: string, lines: string[]): number {
  const line = lines.find((l) => /^pax\s*:/i.test(l))?.replace(/\([^)]*\)|\|.*$/g, '') ?? '';
  const inDesc = (line.match(/\d+/g) ?? []).reduce((sum, n) => sum + Number(n), 0);
  return Math.max(inDesc, Number(summary.match(/(\d+)\s*pax/i)?.[1] ?? 0));
}

/**
 * ประเภทรถของงาน — อ่านเฉพาะช่องที่ระบุรถจริง (บรรทัด Vehicle:/รถ:/🚗, ช่องในชื่อ event, บรรทัด Tour:)
 * ห้ามค้นทั้ง description เพราะบรรทัดเตือน ⚠️ พูดถึงรถของงานอื่น; ไม่มีข้อมูล = '' (ไม่เดาจากจำนวนคน)
 */
export function vehicleType(summary: string, description: string): string {
  const lines = description.split('\n').map((l) => l.trim());
  // หลายบรรทัดขึ้นต้นด้วย 🚗 ได้ (หัวข้อ "🚗 งานคนขับ") — เอาบรรทัดแรกที่บอกชนิดรถจริง
  const own = lines.filter((l) => /^(vehicle\s*:|รถ\s*:|🚗)/i.test(l)).map(carIn).find(Boolean);
  const inTitle = summary.split('|').map((p) => p.trim()).find((p) => /^(van|suv|sedan|เก๋ง|รถตู้)$/i.test(p));
  const tour = lines.find((l) => /^tour\s*:/i.test(l))?.match(/\(([^()]*)\)\s*$/)?.[1];
  // งานคู่ค้า WOA/VTL ไม่เกิน 4 คนใช้ได้ทั้ง SUV และรถตู้ (ถ้าใน event ระบุรถไว้ ให้ยึดตาม event)
  // แขกมากกว่า 4 คนต้องใช้รถตู้เสมอ (กฎของ CTT — ชนะค่าใน event ด้วย)
  const partner = /^\W*(WOA|VTL)[-\s]?\d/i.test(summary) ? 'SUV หรือ รถตู้' : '';
  if (partner && paxCount(summary, lines) > 4) return 'รถตู้';
  return own || carIn(inTitle ?? '') || carIn(tour ?? '') || partner;
}

/** คนขับนอก: โชว์ชื่อจริงที่พิมพ์ต่อท้ายไว้ในปฏิทิน เช่น "Driver: Outside (ext) สมชาย" */
function driverLabel(job: MonthJob, ev: CalendarEventSummary | undefined): string {
  if (job.driverId !== 'ext' && !/^outside\b/i.test(job.driverName ?? '')) return job.driverName ?? '';
  const extra = ev?.description.match(/^Driver:\s*Outside\s*\(ext\)[ \t]*(.+)$/im)?.[1]?.trim();
  return extra ? `${extra} (นอก)` : 'คนขับนอก';
}

export function formatJobsList(
  events: CalendarEventSummary[],
  assignments: AssignmentRow[],
  drivers: Driver[],
  now = Date.now()
): { text: string; buttons?: InlineButton[][] }[] {
  const from = bangkokToday(now);
  const to = addDaysYmd(from, JOBS_WINDOW_DAYS - 1);
  // นับงานของวันนี้ทั้งวัน (รวมที่เลยเวลาไปแล้ว)
  const jobs = classifyJobs(events, assignments, drivers, { from, to, nowMs: Date.parse(`${from}T00:00:00+07:00`) });
  const open = jobs.filter((j) => !j.driverName).length;
  const range = `${dayLabel(from)} – ${dayLabel(to)}`;

  if (jobs.length === 0) return [{ text: `📋 ${range}: ไม่มีงานครับ` }];

  const byEvent = new Map(events.map((e) => [e.eventId, e]));
  const latest = new Map(assignments.map((a) => [a.booking_event_id, a]));
  const header = `📋 <b>งาน ${JOBS_WINDOW_DAYS} วัน</b> (${range})\nทั้งหมด ${jobs.length} งาน · ${open ? `❗ <b>ยังไม่มีคนขับ ${open} งาน</b>` : '✅ มีคนขับครบ'}`;

  // Telegram วางปุ่มได้แค่ใต้ข้อความ → ส่งงานละ 1 ข้อความ ให้ปุ่มอยู่ใต้งานของมันเอง
  const cards = jobs.map((job, i) => {
    const ev = byEvent.get(job.eventId);
    const { ref, who, route } = splitTitle(ev?.summary ?? job.summary);
    const driver = driverLabel(job, ev);
    const text = [
      driver
        ? `<b>${i + 1}) ${dayLabel(job.date)} · ${job.time}</b>  🚐 <b>${esc(driver)}</b>`
        : `❗ <b>${i + 1}) ${dayLabel(job.date)} · ${job.time}  ยังไม่มีคนขับ</b>`,
      [who, ref].filter(Boolean).map(esc).join(' · '),
      `🚘 <b>${vehicleType(ev?.summary ?? job.summary, ev?.description ?? '') || 'ไม่ระบุประเภทรถ'}</b>`,
      esc(route),
      job.proposedName ? `⏳ เสนอ ${esc(job.proposedName)} ไว้ รอยืนยัน` : '',
    ]
      .filter(Boolean)
      .join('\n');

    // ยกเลิกได้เฉพาะงานที่มีแถวในชีต — งานที่พิมพ์ชื่อคนขับในปฏิทินเองให้ปุ่ม "เปลี่ยนคนขับ" แทน
    const status = latest.get(job.eventId)?.status;
    const button: InlineButton = !driver
      ? { text: '🙋‍♂️ จัดคนขับ', callback_data: `reassign:${job.eventId}` }
      : status === 'confirmed' || status === 'notified'
        ? { text: '❌ ยกเลิกคนขับ', callback_data: `unassign_ask:${job.eventId}` }
        : { text: '🔄 เปลี่ยนคนขับ', callback_data: `reassign:${job.eventId}` };
    return { text, buttons: [[button]] };
  });

  return [{ text: header }, ...cards];
}

export async function sendJobsList(now = Date.now()): Promise<void> {
  const from = bangkokToday(now);
  const to = addDaysYmd(from, JOBS_WINDOW_DAYS - 1);
  const [cal, assignments, drivers] = await Promise.all([
    listCalendarEvents(`${from}T00:00:00+07:00`, `${to}T23:59:59+07:00`),
    listAssignmentsStrict(),
    listDrivers(),
  ]);
  // อ่านปฏิทินไม่ได้ ≠ ไม่มีงาน — โยน error ให้ผู้เรียกแจ้งแชมป์ว่าดึงไม่ได้
  if (!cal.ok || !cal.data) throw new Error('calendar_read_failed');
  const messages = formatJobsList(cal.data, assignments, drivers, now);
  let failed = 0;
  for (let i = 0; i < messages.length; i++) {
    // ข้อความแรกเด้งแจ้งเตือน ที่เหลือส่งเงียบ ไม่ให้มือถือสั่นรัว
    const { text, buttons } = messages[i];
    if ((await sendTelegramMessage(text, buttons, { silent: i > 0 })) === undefined) failed++;
  }
  if (failed) await sendTelegramMessage(`⚠️ รายการไม่ครบ ส่งไม่สำเร็จ ${failed} ข้อความ — พิมพ์ <b>งาน</b> อีกครั้งครับ`);
}
