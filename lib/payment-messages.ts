// lib/payment-messages.ts — ข้อความยืนยันถึงลูกค้าใน LINE หลังชำระเงินสำเร็จ (ภาษาของลูกค้า)
//
// แชมป์สั่ง 20 ต.ค. 2026: ต้องมีชื่อลูกค้าเพื่อเขียนป้ายรับ และบอกลูกค้าหลังจ่ายเงินว่า
// "คนขับจะเขียนชื่อลงป้ายและยืนถือป้ายรอที่ประตูทาง 15" (เฉพาะรับจากสนามบินกระบี่)

import type { BookingDetails } from './calendar';

export type MsgLang = 'thai' | 'english' | 'other';

/** รับจากสนามบินกระบี่ → มีจุดนัดรับ Meeting Point 2 ใกล้ประตูทาง 15 */
export function isKrabiAirportPickup(pickup: string): boolean {
  return /สนามบินกระบี่|krabi\s*airport|KBV/i.test(pickup);
}

/** paid = จ่ายแล้วผ่านลิงก์/โอน · driver = ลูกค้าเลือกจ่ายเงินสดกับคนขับตอนรับ (แชมป์สั่ง 9 ธ.ค. 2026) */
type PayMode = 'paid' | 'driver';

export function customerPaidText(b: BookingDetails, lang: MsgLang = 'thai'): string {
  return bookingText(b, lang, 'paid');
}

/** ข้อความยืนยันการจองที่จ่ายกับคนขับ — บอกยอด + ให้เตรียมเงินสดบาทตอนรับ (ไม่มีคำว่ารับเงินแล้ว) */
export function customerDriverPayText(b: BookingDetails, lang: MsgLang = 'thai'): string {
  return bookingText(b, lang, 'driver');
}

function bookingText(b: BookingDetails, lang: MsgLang, mode: PayMode): string {
  const name = (b.guestName ?? '').trim();
  const amount = Number(b.amount).toLocaleString('en-US');
  const gate = isKrabiAirportPickup(b.pickup);
  const driver = mode === 'driver';

  if (lang === 'thai') {
    return [
      driver ? '✅ รับการจองเรียบร้อยแล้วครับ!' : '✅ รับเงินเรียบร้อยแล้วครับ!',
      '',
      `📅 ${b.date} เวลา ${b.time} น.`,
      `📍 ${b.pickup} → ${b.dropoff}`,
      `👥 ${b.pax} คน`,
      ...(name ? [`👤 ชื่อผู้โดยสาร: ${name}`] : []),
      driver ? `💵 ชำระเงินสด ${amount} บาท กับคนขับตอนรับครับ (รบกวนเตรียมเงินสดเป็นเงินบาทตามยอดนี้ ไม่ต้องจ่ายล่วงหน้า)` : `💰 ${amount} บาท`,
      ...(b.flight ? [`✈️ เที่ยวบิน: ${b.flight}`] : []),
      ...(gate
        ? [
            '',
            '📍 จุดนัดรับ: จุดนัดพบ 2 (Meeting Point 2) ใกล้ประตูทาง 15 สนามบินกระบี่ ในอาคารผู้โดยสารขาเข้า',
            name
              ? `🪧 คนขับจะเขียนชื่อ "${name}" ลงป้าย และยืนถือป้ายชื่อรอท่านที่จุดนัดพบ 2 (Meeting Point 2) ใกล้ประตูทาง 15 ออกมาแล้วมองหาป้ายชื่อของท่านได้เลยครับ`
              : '🪧 คนขับจะเขียนชื่อท่านลงป้าย และยืนถือป้ายชื่อรอท่านที่จุดนัดพบ 2 (Meeting Point 2) ใกล้ประตูทาง 15 ออกมาแล้วมองหาป้ายชื่อของท่านได้เลยครับ',
          ]
        : []),
      '',
      'พี่แชมป์จะรับท่านตรงเวลานะครับ 🚐',
      'หากต้องการเปลี่ยนแปลง LINE มาได้เลยครับ',
    ].join('\n');
  }

  return [
    driver ? '✅ Booking confirmed — thank you!' : '✅ Payment received — thank you!',
    '',
    `📅 ${b.date} at ${b.time}`,
    `📍 ${b.pickup} → ${b.dropoff}`,
    `👥 ${b.pax} passenger${b.pax === '1' ? '' : 's'}`,
    ...(name ? [`👤 Passenger name: ${name}`] : []),
    driver ? `💵 Please pay ${amount} THB in cash (Thai baht) to the driver at pickup. No prepayment needed.` : `💰 ${amount} THB`,
    ...(b.flight ? [`✈️ Flight: ${b.flight}`] : []),
    ...(gate
      ? [
          '',
          '📍 Meeting point: Meeting Point 2, near Exit 15, Krabi Airport arrivals hall',
          name
            ? `🪧 Your driver will write "${name}" on a name board and wait for you at Meeting Point 2 (near Exit 15) holding the sign. After you exit, just look for the board with your name.`
            : '🪧 Your driver will write your name on a name board and wait for you at Meeting Point 2 (near Exit 15) holding the sign. After you exit, just look for the board with your name.',
        ]
      : []),
    '',
    'Champ will pick you up on time 🚐',
    'If you need to change anything, just message us here.',
  ].join('\n');
}
