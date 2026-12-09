// scripts/pay-driver-unit.mts — unit test ทางเลือก "จ่ายเงินสดกับคนขับ" (ไม่ใช้ Gemini/Redis/บริการภายนอก)
// รัน: npx tsx scripts/pay-driver-unit.mts
import assert from 'node:assert/strict';
import { parseBookingConfirmation } from '../lib/calendar';
import { customerDriverPayText, customerPaidText } from '../lib/payment-messages';
import { driverPayAlertLines, driverPayDedupeKey } from '../lib/pay-driver';
import { buildSystemPrompt } from '../lib/prompts';

const block = (extra: string) =>
  `[BOOKING_CONFIRMED]\ndate=22/12/2026\ntime=10:20\npickup=Krabi Airport\ndropoff=Ao Nang\npax=2\namount=700\nname=Somchai Jaidee\nphone=0812345678\nflight=FD3230\n${extra}[/BOOKING_CONFIRMED]`;

// parse: payment=driver → 'driver'; ไม่มี = undefined (ทางลิงก์เดิม)
assert.equal(parseBookingConfirmation(block('payment=driver\n'), 'U1')?.payment, 'driver');
assert.equal(parseBookingConfirmation(block('payment=Driver\n'), 'U1')?.payment, 'driver');
assert.equal(parseBookingConfirmation(block(''), 'U1')?.payment, undefined);

const base = { date: '22/12/2026', time: '10:20', pickup: 'Krabi Airport', dropoff: 'Ao Nang', pax: '2', userId: 'U1', amount: '700', guestName: 'Somchai Jaidee', flight: 'FD3230' };

// ข้อความไทย: ไม่มี "รับเงินเรียบร้อย" บอกเก็บเงินสดกับคนขับ + ยอด + ยังมี Meeting Point 2
const th = customerDriverPayText(base, 'thai');
assert.ok(!th.includes('รับเงินเรียบร้อย') && th.includes('รับการจองเรียบร้อย'));
assert.ok(th.includes('เงินสด 700 บาท กับคนขับตอนรับ') && th.includes('ไม่ต้องจ่ายล่วงหน้า'));
assert.ok(th.includes('Meeting Point 2') && th.includes('Somchai Jaidee') && th.includes('FD3230'));

// อังกฤษ: ไม่มีตัวไทย, ไม่มี "Payment received"
const en = customerDriverPayText(base, 'english');
assert.ok(!/[฀-๿]/.test(en) && !en.includes('Payment received') && en.includes('700 THB in cash') && en.includes('driver'));
assert.equal(customerDriverPayText(base, 'other'), en);

// ข้อความจ่ายแล้วเดิมต้องไม่เปลี่ยน
assert.ok(customerPaidText(base, 'thai').includes('รับเงินเรียบร้อยแล้วครับ') && customerPaidText(base, 'thai').includes('💰 700 บาท'));

// ข้อความแจ้งแชมป์: บอกชัดว่ายังไม่ได้รับเงิน + ให้คนขับเก็บ + รหัส + Calendar
const alert = driverPayAlertLines({ ...base, phone: '0812345678' }, 'CTT-261209-AB12', false).join('\n');
assert.ok(alert.includes('ยังไม่ได้รับเงิน') && alert.includes('เก็บเงินสด 700 บาท') && alert.includes('CTT-261209-AB12') && alert.includes('ล้มเหลว'));
assert.ok(driverPayAlertLines(base, 'X', true, true).join('\n').includes('ไม่ลงงานซ้ำ'));

// dedupe key ต่างกันเมื่อวัน/เวลา/เส้นทางต่าง, เท่ากันเมื่อเหมือนกัน
assert.equal(driverPayDedupeKey(base), driverPayDedupeKey({ ...base }));
assert.notEqual(driverPayDedupeKey(base), driverPayDedupeKey({ ...base, time: '11:00' }));

// prompt: ต้องมีทางเลือกจ่ายคนขับ และต้องไม่เหลือคำสั่งเก่าที่ห้ามรับเงินสด
const prompt = buildSystemPrompt('', 'default');
assert.ok(prompt.includes('payment=driver') && prompt.includes('จ่ายเงินสดกับคนขับ'));
assert.ok(!prompt.includes('ไม่รับเงินสด และไม่เก็บเงินกับคนขับ') && !prompt.includes('ห้ามสัญญายกเว้น'));

console.log('ALL OK');
