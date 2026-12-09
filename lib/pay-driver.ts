// lib/pay-driver.ts — ลูกค้าเลือก "จ่ายเงินสดกับคนขับตอนรับ" (แชมป์สั่ง 9 ธ.ค. 2026)
//
// ต่างจากทางลิงก์/โอน: ไม่มีเงินเข้าก่อน จึงไม่มี Stripe webhook มาลงงาน — บอทต้องลงงานเองทันทีที่ลูกค้าเลือก:
//   Redis (รหัสจอง) → Google Calendar (บอกใน description ว่ายังไม่ชำระ/เก็บเงินสด) → Telegram แชมป์ → ข้อความยืนยันถึงลูกค้า
// ฟังก์ชันนี้ไม่ throw — ล้มตรงไหนก็แจ้งแชมป์ แต่ลูกค้าได้ข้อความยืนยันเสมอ (เหมือนฝั่ง Stripe)

import { createCalendarEvent } from './calendar';
import type { BookingDetails } from './calendar';
import { newBookingRef, savePendingBooking } from './bookings';
import { customerDriverPayText } from './payment-messages';
import type { MsgLang } from './payment-messages';
import { getRedis } from './history';
import { sendTelegramMessage } from './telegram';
import { notifyAdmin } from './handoff';
import { log } from './log';

const DEDUPE_TTL_SECONDS = 48 * 60 * 60;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** แจ้งแชมป์ว่ามีงานจ่ายกับคนขับ — ต้องบอกชัดว่า "ยังไม่ได้รับเงิน" ให้คนขับเก็บ */
export function driverPayAlertLines(b: BookingDetails, ref: string, calendarOk: boolean, repeat = false): string[] {
  return [
    `<b>${esc(repeat ? '🔁 ลูกค้ากดจ่ายกับคนขับซ้ำ (ไม่ลงงานซ้ำ)' : '💵 มีการจองใหม่ — จ่ายเงินสดกับคนขับ (ยังไม่ได้รับเงิน)')}</b>`,
    '',
    ...[
      `📅 ${b.date} เวลา ${b.time} น.`,
      `📍 ${b.pickup} → ${b.dropoff}`,
      `👥 ${b.pax} คน | เก็บเงินสด ${Number(b.amount).toLocaleString()} บาท ตอนรับ`,
      ...(b.guestName ? [`👤 ชื่อ (เขียนป้ายรับ): ${b.guestName}`] : []),
      ...(b.phone ? [`📞 เบอร์ลูกค้า: ${b.phone}`] : []),
      ...(b.flight ? [`✈️ เที่ยวบิน: ${b.flight}`] : []),
      `🔖 รหัส: ${ref}`,
      `📆 Calendar: ${calendarOk ? 'สร้างแล้ว ✅' : 'ล้มเหลว ❌ — ลงปฏิทินเอง'}`,
      '⚠️ แจ้งคนขับให้เก็บเงินสดจากลูกค้าตามยอดนี้',
    ].map(esc),
  ];
}

/** กันลูกค้าพิมพ์ "จ่ายกับคนขับ" ซ้ำแล้วลงปฏิทินซ้ำ — คืน ref เดิมถ้าเคยลงแล้ว, null ถ้าเป็นครั้งแรก (Redis ล่ม = ถือเป็นครั้งแรก) */
async function findExisting(key: string, ref: string): Promise<string | null> {
  try {
    const first = await getRedis().set(key, ref, { nx: true, ex: DEDUPE_TTL_SECONDS });
    if (first) return null;
    return (await getRedis().get<string>(key)) ?? null;
  } catch (err) {
    log.warn('pay_driver.dedupe_failed', { err: (err as Error).message });
    return null;
  }
}

export function driverPayDedupeKey(b: BookingDetails): string {
  return ['paydriver', b.userId, b.date, b.time, b.pickup, b.dropoff].join(':').slice(0, 180);
}

/** ลงงานจ่ายกับคนขับ แล้วคืนข้อความยืนยันที่จะส่งให้ลูกค้า (amount = ราคาจากเซิร์ฟเวอร์ ไม่ใช่ตัวเลขที่ Gemini เขียน) */
export async function confirmPayToDriver(booking: BookingDetails, amount: number, lang: MsgLang): Promise<string> {
  const ref = newBookingRef();
  const full: BookingDetails = { ...booking, amount: String(amount), bookingRef: ref, payment: 'driver', lang };

  const existingRef = await findExisting(driverPayDedupeKey(booking), ref);
  if (existingRef) {
    log.info('pay_driver.duplicate', { userId: booking.userId, ref: existingRef });
    await sendTelegramMessage(driverPayAlertLines(full, existingRef, true, true).join('\n')).catch(() => undefined);
    return customerDriverPayText({ ...full, bookingRef: existingRef }, lang);
  }

  try {
    await savePendingBooking({ ...full, amount: String(amount), ref });
  } catch (err) {
    log.warn('pay_driver.pending_save_failed', { ref, err: (err as Error).message });
  }

  const calendarOk = await createCalendarEvent(full);
  log.info('pay_driver.confirmed', { userId: booking.userId, ref, amount, calendarOk });

  await sendTelegramMessage(driverPayAlertLines(full, ref, calendarOk).join('\n')).catch(() => undefined);
  if (!calendarOk) {
    // ลงปฏิทินไม่สำเร็จ + ยังไม่มีเงินเข้า = ถ้าไม่มีใครรู้ งานหายเงียบ → แจ้งเข้า LINE แอดมินอีกทาง
    await notifyAdmin(
      booking.userId,
      `จองจ่ายกับคนขับ ${ref}: ${booking.pickup} → ${booking.dropoff}, ${booking.pax} คน, ${booking.date} ${booking.time}`,
      'ลูกค้าเลือกจ่ายกับคนขับ แต่ลงปฏิทินไม่สำเร็จ — ต้องลงงานเอง'
    ).catch(() => undefined);
  }

  return customerDriverPayText(full, lang);
}
