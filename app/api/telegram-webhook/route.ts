// app/api/telegram-webhook/route.ts — แชมป์'s confirm/approve inbox.
// Receives Telegram `callback_query` updates only (inline-keyboard button taps).
// This is a single-user (แชมป์ only) admin surface — no signature scheme like LINE's,
// Telegram webhooks are instead protected by an unguessable path segment / secret token
// set at registration time (see apps-script/README or the setWebhook call in Phase 0).

import { after } from 'next/server';
import { answerCallbackQuery, sendTelegramMessage, TelegramUpdate } from '@/lib/telegram';
import { routeSideJobMessage, handleSideJobCallback } from '@/lib/sidejob-intake';
import { handleSummaryCommand } from '@/lib/sidejob-daily';
import { runChangeDriver, consumeWaitingDate, handleChangeDriverDay } from '@/lib/change-driver';
import { runDriverJobs, runDriverJobsFor, runUnassignedJobs } from '@/lib/driver-jobs';
import { getRedis } from '@/lib/history';
import { rejectPlace, adoptConflictZone } from '@/lib/place-zones';
import { zoneLabelTh } from '@/lib/prices';
import { confirmAssignment, cancelAssignment, listAssignmentsStrict, confirmStatusLines } from '@/lib/assignments';
import { listCalendarEvents } from '@/lib/gas-client';
import { listDrivers } from '@/lib/drivers';
import { getLeaveRequest, resolveLeaveRequest } from '@/lib/leave';
import { markNeedsReassignment } from '@/lib/assignments';
import { invalidateJobsCache } from '@/lib/job-availability';
import { monthsInRollingRange } from '@/lib/date-range';
import { pauseBot, resumeBot, formatPauseEnd } from '@/lib/pause';
import { log } from '@/lib/log';

export const runtime = 'nodejs';
// งานรับ/อ่านรูปแบบ background (after) ต้องมีเวลาพอสำหรับ Gemini + เขียนชีตหลายงาน
export const maxDuration = 60;

// ไม่รู้ job_date ของ booking ที่ถูกยืนยัน/ปลดจาก callback data ตรงๆ (มีแค่ eventId) — ล้าง cache
// ทุกเดือนที่ picker แสดงอยู่ตอนนี้ไปเลย ปลอดภัยกว่าและถูกกว่าการเสีย round-trip ไปหา job_date จริงก่อน
async function invalidateJobsCacheForVisibleMonths(): Promise<void> {
  await Promise.all(monthsInRollingRange().map((m) => invalidateJobsCache(m)));
}

/** งานที่ลงคนขับแล้ว (confirmed/notified) ตั้งแต่วันนี้เป็นต้นไป เรียงตามวัน พร้อมปุ่ม ❌ ยกเลิกรายงาน */
async function sendJobsList(): Promise<void> {
  const [assignments, drivers] = await Promise.all([listAssignmentsStrict(), listDrivers()]);
  const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10); // วันที่ไทย
  const horizon = new Date(Date.now() + 7 * 3600 * 1000 + 60 * 24 * 3600 * 1000).toISOString().slice(0, 10); // 2 เดือนข้างหน้า
  const jobs = assignments
    .filter((a) => (a.status === 'confirmed' || a.status === 'notified') && a.job_date >= today && a.job_date <= horizon)
    .sort((a, b) => (a.job_date + a.job_start_time).localeCompare(b.job_date + b.job_start_time))
    .slice(0, 50);

  if (jobs.length === 0) {
    await sendTelegramMessage('ตอนนี้ไม่มีงานที่ลงคนขับไว้ (ตั้งแต่วันนี้เป็นต้นไป) ครับ');
    return;
  }

  // ชื่องาน (เลข booking/แขก) จากปฏิทิน — ถ้าอ่านไม่ได้ก็แสดงแค่วัน/เวลา/คนขับ
  const names = new Map<string, string>();
  try {
    const to = new Date(Date.now() + 7 * 3600 * 1000 + 60 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const cal = await listCalendarEvents(`${today}T00:00:00+07:00`, `${to}T23:59:59+07:00`);
    if (cal.ok && cal.data) for (const ev of cal.data) names.set(ev.eventId, ev.summary.split('|').slice(0, 3).join('|').trim());
  } catch {
    /* ไม่มีชื่องานก็ยังใช้งานได้ */
  }

  const driverName = (id: string) => drivers.find((d) => d.driver_id === id)?.display_name ?? id;
  const lines = jobs.map((j, i) => `${i + 1}. ${j.job_date} ${j.job_start_time} — ${driverName(j.driver_id)}${names.get(j.booking_event_id) ? `\n    ${names.get(j.booking_event_id)}` : ''}`);
  const buttons = jobs.map((j, i) => [
    { text: `❌ ยกเลิก #${i + 1} ${j.job_date.slice(5)} ${j.job_start_time} ${driverName(j.driver_id)}`, callback_data: `unassign_ask:${j.booking_event_id}` },
  ]);
  // Telegram จำกัด 4,096 ตัวอักษร/ข้อความ → แบ่งส่งทีละ 10 งาน (แต่ละก้อนมีปุ่มของตัวเอง)
  const CHUNK = 10;
  const total = Math.ceil(jobs.length / CHUNK);
  for (let i = 0; i < jobs.length; i += CHUNK) {
    const n = i / CHUNK + 1;
    await sendTelegramMessage(
      [`📋 <b>งานที่ลงคนขับแล้ว (${jobs.length} งาน ภายใน 2 เดือน)</b>${total > 1 ? ` — ชุด ${n}/${total}` : ''}`, '', ...lines.slice(i, i + CHUNK)].join('\n'),
      buttons.slice(i, i + CHUNK)
    );
  }
}

export async function POST(req: Request) {
  const secretHeader = req.headers.get('x-telegram-bot-api-secret-token');
  if (process.env.TELEGRAM_WEBHOOK_SECRET && secretHeader !== process.env.TELEGRAM_WEBHOOK_SECRET) {
    log.warn('telegram_webhook.bad_secret');
    return new Response('unauthorized', { status: 401 });
  }

  const update = (await req.json()) as TelegramUpdate;

  // ข้อความ/รูป/ไฟล์ที่แชมป์ส่งมา (ตอบเฉพาะแชมป์เท่านั้น — แชทอื่นเพิกเฉย)
  if (update.message) {
    const msg = update.message;
    const champChat = process.env.TELEGRAM_CHAMP_CHAT_ID;
    if (champChat && String(msg.chat.id) === champChat) {
      const text = (msg.text ?? '').trim();
      // คำสั่งต้องเป็นคำเดี่ยวๆ เท่านั้น (ไม่ใช่ข้อความที่ขึ้นต้นด้วยคำว่า "งาน..." เช่น "งานจากชื่อเพื่อน ...")
      // เปลี่ยนคนขับ [วันที่] — ต้องตรวจก่อนระบบ Side Jobs (ไม่งั้นข้อความนี้ถูกอ่านเป็นใบจองของเพื่อน)
      const changeDriver = text.match(/^\/?(?:เปลี่ยนคนขับ|เปลี่ยนคนขับรถ|เปลี่ยนคน|changedriver|driver)(?:\s+([\s\S]+))?$/i);
      // งานคนขับ [ชื่อ] [เดือน] / งานว่าง [เดือน] (แชมป์สั่ง 19 พ.ย. 2026) — อ่านปฏิทินช้าได้ จึงทำเบื้องหลัง (after) ตอบ Telegram 200 ทันที
      const driverJobs = text.match(/^\/?(?:งานคนขับ|เช็คงานคนขับ|เช็คงาน|driverjobs)(?:\s+([\s\S]+))?$/i);
      const unassignedJobs = text.match(/^\/?(?:งานว่าง|งานไม่มีคนขับ|ยังไม่มีคนขับ|งานยังไม่มีคนขับ|unassigned)(?:\s+([\s\S]+))?$/i);
      if (changeDriver) {
        await runChangeDriver(changeDriver[1]);
      } else if (driverJobs) {
        after(() => runDriverJobs(driverJobs[1]));
      } else if (unassignedJobs) {
        after(() => runUnassignedJobs(unassignedJobs[1]));
      } else if (/^(?:\/(?:jobs?|งาน)|jobs?|งาน)\s*$/i.test(text)) {
        // ตอบรับทันที: Apps Script อาจใช้เวลาหลายสิบวินาทีตอนเริ่มทำงาน แชมป์จะได้รู้ว่าคำสั่งเข้าแล้ว
        await sendTelegramMessage('⏳ กำลังดึงรายการงาน... (ถ้า Apps Script ช้าอาจใช้เวลาครึ่งนาที)');
        try {
          await sendJobsList();
        } catch (err) {
          log.error('telegram_webhook.jobs_failed', { err: (err as Error).message });
          // ห้ามบอกว่า "ไม่มีงาน" เมื่อแค่อ่านข้อมูลไม่ได้
          await sendTelegramMessage('⚠️ ดึงรายการงานไม่ได้ (Apps Script ช้า/ไม่ตอบ) ลองพิมพ์ /jobs อีกครั้งในอีก 1 นาทีนะครับ');
        }
      } else if (text && (await consumeWaitingDate(text))) {
        // แชมป์พิมพ์วันที่ตามหลังคำถาม "เปลี่ยนคนขับ — งานวันไหน" — จัดการแล้ว
      } else if (/^\/?(?:สรุป|summary)(?:\s+[\s\S]*)?$/i.test(text)) {
        // /สรุป [เพื่อน] [เดือน] — อ่านชีตช้าได้ จึงทำเบื้องหลัง
        const args = text.replace(/^\/?(?:สรุป|summary)\s*/i, '');
        after(() => handleSummaryCommand(args));
      } else if (text.startsWith('/')) {
        await sendTelegramMessage(
          [
            'คำสั่งที่ใช้ได้:',
            '/jobs (หรือ /job, /งาน) = ดูงานที่ลงคนขับแล้วภายใน 2 เดือน พร้อมปุ่มยกเลิกคนขับ',
            'งานคนขับ [ชื่อ] [เดือน] = งานที่กำลังจะมาถึงของคนขับคนนั้นในเดือนนั้น (ไม่ใส่ชื่อ = ปุ่มเลือกคนขับ/ทุกคน) เช่น งานคนขับ Nes พ.ย.',
            'งานว่าง [เดือน] = งานที่ยังไม่มีคนขับของวันที่เหลือในเดือนนั้น พร้อมปุ่มจัดคนขับ เช่น งานว่าง เดือนหน้า',
            'เปลี่ยนคนขับ [วันที่] = ดึงงานทั้งหมดของวันนั้นให้เลือกงาน แล้วเลือกคนขับใหม่ เช่น "เปลี่ยนคนขับ 15/10" หรือพิมพ์แค่ "เปลี่ยนคนขับ" แล้วเลือกวัน',
            '/สรุป [เพื่อน] [เดือน] = สรุปงานที่ขับให้เพื่อน พร้อมก๊อปส่ง เช่น /สรุป ชื่อเพื่อน ต.ค. (ไม่ใส่ = ทุกคน เดือนนี้)',
            '',
            'ส่งงานที่เพื่อนฝากขับ: ส่งใบจอง PDF / รูปแคปหน้าจอ / ข้อความ ได้เลย ขึ้นต้นชื่อเพื่อน เช่น "จากชื่อเพื่อน:" ระบบจะบันทึกลงสมุดบัญชีให้ทันที',
          ].join('\n')
        );
      } else {
        // Telegram อาจยิง update เดิมซ้ำถ้าตอบช้า → กันบันทึกซ้ำด้วย update_id (ตอบ 200 ทันที แล้วทำงานต่อเบื้องหลัง)
        let duplicate = false;
        if (update.update_id !== undefined) {
          try {
            duplicate = !(await getRedis().set(`sj:upd:${update.update_id}`, '1', { nx: true, ex: 3600 }));
          } catch {
            /* Redis ล่ม = ไม่กันซ้ำ (การกันซ้ำของงานในชีตยังทำงาน) */
          }
        }
        if (!duplicate) after(() => routeSideJobMessage(msg));
      }
    }
    return new Response('ok', { status: 200 });
  }

  const cq = update.callback_query;
  if (!cq) return new Response('ok', { status: 200 });

  // ปุ่มของสมุดบัญชีงานที่ขับให้เพื่อน (sj_*) — ทำเบื้องหลัง ตอบ Telegram ทันที
  if (cq.data.startsWith('sj_')) {
    after(async () => {
      try {
        await handleSideJobCallback(cq);
      } catch (err) {
        log.error('telegram_webhook.sj_callback_failed', { err: (err as Error).message });
      }
    });
    return new Response('ok', { status: 200 });
  }

  const [action, ...rest] = cq.data.split(':');

  try {
    if (action === 'cd_day') {
      await answerCallbackQuery(cq.id);
      await handleChangeDriverDay(rest[0]);
    } else if (action === 'dj_pick') {
      // ปุ่มเลือกคนขับจากคำสั่ง "งานคนขับ" (callback: dj_pick:<driver_id|all>:<YYYY-MM>)
      const [driverKey, month] = rest;
      await answerCallbackQuery(cq.id);
      after(() => runDriverJobsFor(driverKey, month));
    } else if (action === 'confirm_assign') {
      const [bookingEventId, driverId, driverDisplayName] = rest;
      const changed = await confirmAssignment(bookingEventId, driverId, driverDisplayName);
      await invalidateJobsCacheForVisibleMonths(); // คนขับคนอื่นที่เปิด picker ต่อจากนี้ต้องเห็นว่างานนี้มีคนขับแล้วทันที
      await answerCallbackQuery(cq.id, 'ยืนยันแล้ว ✅');
      await sendTelegramMessage(
        [
          `✅ ยืนยันแล้ว: ${driverDisplayName} รับงาน ${bookingEventId}`,
          ...(changed.replacedDriverName
            ? [
                `🔄 เปลี่ยนจาก ${changed.replacedDriverName}`,
                changed.replacedNotified
                  ? `แจ้ง ${changed.replacedDriverName} ทาง LINE แล้วว่ายกเลิก`
                  : `ยังไม่ได้แจ้ง ${changed.replacedDriverName} (ไม่เคยได้รับแจ้งงานนี้)`,
              ]
            : []),
          ...confirmStatusLines(changed, driverDisplayName),
        ].join('\n'),
        [
          [
            { text: '🔄 เปลี่ยนคนขับ', callback_data: `reassign:${bookingEventId}` },
            { text: '❌ ยกเลิกคนขับ', callback_data: `unassign_ask:${bookingEventId}` },
          ],
        ]
      );
    } else if (action === 'reassign') {
      const [bookingEventId] = rest;
      const drivers = await listDrivers();
      const buttons = drivers
        .filter((d) => String(d.active).toUpperCase() === 'TRUE')
        .map((d) => [
          {
            text: d.display_name,
            callback_data: `confirm_assign:${bookingEventId}:${d.driver_id}:${d.display_name}`,
          },
        ]);
      buttons.push([{ text: '❌ ยกเลิกคนขับ (ไม่มีคนขับ)', callback_data: `unassign_ask:${bookingEventId}` }]);
      await answerCallbackQuery(cq.id);
      await sendTelegramMessage('เลือกคนขับแทนครับ:', buttons);
    } else if (action === 'unassign_ask') {
      // ขั้นยืนยันก่อนยกเลิกจริง (กันกดพลาด) — แชมป์เลือกได้ว่าจะจัดเอง หรือให้ระบบหาคนใหม่
      const [bookingEventId] = rest;
      await answerCallbackQuery(cq.id);
      await sendTelegramMessage(
        [
          '❓ <b>ยกเลิกคนขับของงานนี้?</b>',
          `งาน: <code>${bookingEventId}</code>`,
          '• ปฏิทินจะลบบรรทัด Driver ออก',
          '• ถ้าคนขับเคยได้รับแจ้งงานแล้ว ระบบจะส่ง LINE บอกว่ายกเลิก',
        ].join('\n'),
        [
          [{ text: '✅ ยกเลิก (ผมจัดเอง)', callback_data: `unassign_do:${bookingEventId}:m` }],
          [{ text: '🔁 ยกเลิก + ให้ระบบหาคนใหม่', callback_data: `unassign_do:${bookingEventId}:a` }],
          [{ text: '↩️ ไม่ยกเลิก', callback_data: `unassign_no:${bookingEventId}` }],
        ]
      );
    } else if (action === 'unassign_no') {
      await answerCallbackQuery(cq.id, 'ไม่ยกเลิกครับ');
    } else if (action === 'unassign_do') {
      const [bookingEventId, modeCode] = rest;
      const mode = modeCode === 'a' ? 'auto' : 'manual';
      const r = await cancelAssignment(bookingEventId, mode);
      await invalidateJobsCacheForVisibleMonths(); // งานนี้กลับเป็นว่าง — ให้ picker ของคนขับเห็นทันที
      if (!r.found) {
        await answerCallbackQuery(cq.id, 'ไม่พบงานนี้ หรือยกเลิกไปแล้ว');
        return new Response('ok', { status: 200 });
      }
      await answerCallbackQuery(cq.id, 'ยกเลิกคนขับแล้ว ✅');
      await sendTelegramMessage(
        [
          `❌ <b>ยกเลิกคนขับแล้ว</b> — ${r.driverName}`,
          `งาน: <code>${bookingEventId}</code> (${r.jobDate} ${r.jobStartTime})`,
          r.calendarOk ? 'ปฏิทิน: ลบชื่อคนขับแล้ว ✅' : '⚠️ ปฏิทิน: ลบชื่อคนขับไม่สำเร็จ รบกวนลบบรรทัด Driver: ในปฏิทินเอง',
          r.driverNotified ? 'แจ้งคนขับทาง LINE แล้ว' : 'ยังไม่ได้แจ้งคนขับ (คนขับยังไม่เคยได้รับแจ้งงานนี้)',
          mode === 'auto' ? '🔁 ระบบจะเสนอคนขับใหม่ให้กดยืนยันในรอบถัดไป' : 'ระบบจะไม่จับคู่งานนี้อัตโนมัติ — กด "จัดคนขับเอง" เมื่อพร้อม',
        ].join('\n'),
        [[{ text: '👤 จัดคนขับเอง', callback_data: `reassign:${bookingEventId}` }]]
      );
    } else if (action === 'approve_leave' || action === 'reject_leave') {
      const [requestId] = rest;
      const status = action === 'approve_leave' ? 'approved' : 'rejected';
      await resolveLeaveRequest(requestId, status);
      await answerCallbackQuery(cq.id, status === 'approved' ? 'อนุมัติแล้ว' : 'ปฏิเสธแล้ว');

      if (status === 'approved') {
        const request = await getLeaveRequest(requestId);
        if (request?.affected_booking_event_id) {
          await markNeedsReassignment(request.affected_booking_event_id);
          await invalidateJobsCacheForVisibleMonths(); // งานนี้เปิดว่างอีกครั้ง — เคลียร์ cache ให้ picker เห็นทันที
          await sendTelegramMessage(
            `🔁 อนุมัติลาแล้ว — งาน ${request.affected_booking_event_id} ต้องหาคนขับแทน (ระบบจะเสนอในรอบถัดไป)`
          );
        }
      }
    } else if (action === 'pause') {
      // ปุ่ม "พักบอท" จากข้อความแจ้งเตือนลูกค้า — แชมป์เข้ามาตอบเอง บอทเงียบกับลูกค้าคนนี้ 30 นาที
      const [lineUserId] = rest;
      const until = await pauseBot(lineUserId);
      if (until === null) {
        await answerCallbackQuery(cq.id, 'พักบอทไม่สำเร็จ (Redis) ลองใหม่ครับ');
      } else {
        await answerCallbackQuery(cq.id, `พักบอทแล้ว ถึง ${formatPauseEnd(until)} ⏸`);
        await sendTelegramMessage(
          `⏸ พักบอทกับลูกค้าคนนี้แล้ว — บอทจะกลับมาตอบเองตอน ${formatPauseEnd(until)} น.\nUserID: <code>${lineUserId}</code>`,
          [[{ text: '▶️ เปิดบอทกลับเลย', callback_data: `resume:${lineUserId}` }]]
        );
      }
    } else if (action === 'resume') {
      const [lineUserId] = rest;
      await resumeBot(lineUserId);
      await answerCallbackQuery(cq.id, 'เปิดบอทกลับแล้ว ▶️');
      await sendTelegramMessage(`▶️ เปิดบอทกับลูกค้าคนนี้กลับแล้ว\nUserID: <code>${lineUserId}</code>`);
    } else if (action === 'pz_rej') {
      const p = await rejectPlace(rest[0]);
      await answerCallbackQuery(cq.id, p ? 'ลบแล้ว' : 'ไม่พบรายการนี้');
      if (p) await sendTelegramMessage(`🗑️ ลบ "${p.name}" ออกจากย่านที่บอทจำไว้แล้ว — ครั้งหน้าบอทจะถามย่านใหม่`);
    } else if (action === 'pz_use') {
      const p = await adoptConflictZone(rest[0]);
      await answerCallbackQuery(cq.id, p ? 'เปลี่ยนย่านแล้ว' : 'ไม่พบรายการนี้');
      if (p) await sendTelegramMessage(`🔁 "${p.name}" ใช้ย่าน ${zoneLabelTh(p.zone)} แล้ว`);
    } else {
      log.warn('telegram_webhook.unknown_action', { action });
      await answerCallbackQuery(cq.id);
    }
  } catch (err) {
    log.error('telegram_webhook.error', { err: (err as Error).message });
    await answerCallbackQuery(cq.id, 'เกิดข้อผิดพลาด ลองใหม่ครับ');
  }

  return new Response('ok', { status: 200 });
}
