// app/api/line-webhook/route.ts — Production webhook handler
// v4: Redis-backed 48h conversation history — bot จำบทสนทนาไม่ลืมแม้ Vercel cold start

import { after } from 'next/server';
import { Client, validateSignature, WebhookEvent } from '@line/bot-sdk';
import { generateReply, DEFAULT_REPLY, DEFAULT_REPLY_EN } from '@/lib/gemini';
import { shouldHandoff, notifyAdmin } from '@/lib/handoff';
import { detectLanguage } from '@/lib/language';
import { parseBookingConfirmation, cleanReply } from '@/lib/calendar';
import { createCheckoutSession } from '@/lib/stripe';
import { confirmPayToDriver } from '@/lib/pay-driver';
import { lookupPrice } from '@/lib/prices';
import { newBookingRef, savePendingBooking } from '@/lib/bookings';
import { getHistory, appendHistory } from '@/lib/history';
import { isLaughterOnly } from '@/lib/chat-filters';
import { missingBookingInfo } from '@/lib/calendar';
import { wantsCarPhotos, carPhotoMessages } from '@/lib/car-photos';
import { findDriverByLineId, driverRosterUnavailable } from '@/lib/drivers';
import { handleDriverMessage, handleDriverPostback } from '@/lib/driver-flow';
import { log } from '@/lib/log';
import { linkFailureCustomerText, linkFailureAdminText } from '@/lib/bank';
import { sendTelegramMessage } from '@/lib/telegram';
import { isBotPaused } from '@/lib/pause';

export const runtime = 'nodejs';
// bumped from 30s — the avail:submit handler's after() now runs runDispatchMatch() over a much
// wider Calendar window (rollingDateRange(), ~2 months instead of 14 days), which can take longer
// than 30s given Apps Script's cold-start latency on each call; the LINE reply itself is already
// sent long before this, so raising this only extends how long the background work gets to finish
export const maxDuration = 60;

function getLineClient() {
  return new Client({
    channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN!,
    channelSecret: process.env.LINE_CHANNEL_SECRET!,
  });
}

export async function POST(req: Request) {
  const signature = req.headers.get('x-line-signature') || '';
  const body = await req.text();

  if (!validateSignature(body, process.env.LINE_CHANNEL_SECRET!, signature)) {
    log.warn('webhook.invalid_signature');
    return new Response('invalid signature', { status: 401 });
  }

  const events: WebhookEvent[] = JSON.parse(body).events;

  await Promise.all(
    events.map(async (event) => {
      const userId = event.source.userId || 'unknown';

      // --- Driver routing: checked FIRST, before anything Gemini/customer-related.
      // Known drivers (Sheet "Drivers", cached) never touch the sales AI at all —
      // this is a deliberate structural separation, not just a keyword filter, so
      // there's no risk of driver traffic ever mixing with customer chat handling.
      if (event.type === 'postback') {
        const driver = await findDriverByLineId(userId);
        if (driver) await handleDriverPostback(driver, event.postback.data, event.replyToken);
        return; // postbacks from non-drivers are ignored entirely (none are sent to customers today)
      }

      // ลูกค้าส่งรูป (ส่วนใหญ่คือสลิปโอนเงิน): บอทดูรูปไม่ได้ → แจ้งแชมป์ให้ตรวจสลิปใน LINE OA Manager และตอบรับลูกค้า ไม่ปล่อยเงียบ
      // คนขับ (ที่อยู่ในชีต) ส่งรูปมาไม่เกี่ยวกับลูกค้า ข้ามไป
      if (event.type === 'message' && event.message.type === 'image') {
        if (await findDriverByLineId(userId)) return;
        // แชมป์กดพักบอทลูกค้าคนนี้อยู่ (กำลังตอบเอง) → ไม่ตอบ/ไม่แจ้งซ้ำ รูปนี้แชมป์เห็นในแชทอยู่แล้ว
        if (await isBotPaused(userId)) {
          log.info('bot_pause.skipped_image', { userId });
          return;
        }
        await notifyAdmin(userId, '[ลูกค้าส่งรูปภาพ]', 'ลูกค้าส่งรูป (น่าจะเป็นสลิปโอนเงิน) — ตรวจสลิปและยืนยันการจองใน LINE OA Manager');
        await replyWithRetry(
          event.replyToken!,
          'ได้รับรูปแล้วครับ พี่แชมป์จะตรวจสอบและยืนยันให้นะครับ 🙏\nWe received your picture. Champ will check it and confirm shortly 🙏',
          3
        );
        return;
      }

      if (event.type !== 'message' || event.message.type !== 'text') return;

      const userMessage = event.message.text;

      const driver = await findDriverByLineId(userId);
      if (driver) {
        await handleDriverMessage(driver, userMessage, event.replyToken!);
        return;
      }

      // แชมป์กดพักบอทลูกค้าคนนี้ (เข้ามาตอบเอง) → บอทเงียบ ไม่เรียก Gemini ไม่บันทึกประวัติ (lib/pause.ts)
      if (await isBotPaused(userId)) {
        log.info('bot_pause.skipped', { userId });
        return;
      }

      // อ่านรายชื่อคนขับไม่ได้เลย (Apps Script ล่ม/ช้า และไม่มีสำเนา) ทั้งที่ข้อความมีคำสั่งของคนขับ → อย่าส่งเข้าบอทลูกค้า
      // (เคยเกิด 2026-10-07: แชมป์พิมพ์ "วันว่าง" แล้วได้ข้อความ "ขอเวลาเช็ค" ของลูกค้า) ให้บอกให้ส่งใหม่แทน
      if (driverRosterUnavailable() && /วันว่าง|เช็คงาน|ขอลา/.test(userMessage)) {
        log.warn('driver.roster_unavailable_keyword', { userId });
        await replyWithRetry(event.replyToken!, 'ระบบกำลังโหลดข้อมูลคนขับ ขอเวลาสักครู่ แล้วส่งข้อความนี้อีกครั้งนะครับ 🙏', 3);
        return;
      }

      // เสียงหัวเราะล้วนๆ (55 / 555 / ฮ่าๆ / 😂) ไม่ใช่คำถาม → ไม่ตอบ ไม่เข้า Gemini ไม่บันทึกประวัติ (แชมป์สั่ง 8 ต.ค. 2026)
      if (isLaughterOnly(userMessage)) {
        log.info('webhook.laughter_ignored', { userId });
        return;
      }

      // ลูกค้าขอดูรูปรถ → ส่งรูปจริงในแชท (ตั้งรูปใน lib/car-photos.ts) ถ้ายังไม่ได้ตั้ง ปล่อยให้บอทตอบจาก FAQ + ส่งต่อพี่แชมป์
      if (wantsCarPhotos(userMessage)) {
        const photos = carPhotoMessages();
        if (photos.length > 0) {
          const th = detectLanguage(userMessage) === 'thai';
          const intro = th ? 'นี่คือรูปรถของ CTT ครับ 🚐 สนใจจองหรือสอบถามเพิ่มเติมได้เลยครับ' : 'Here are photos of our vehicles 🚐 Feel free to ask or book anytime.';
          try {
            await getLineClient().replyMessage(event.replyToken!, [{ type: 'text', text: intro }, ...photos]);
            log.info('car_photos.sent', { userId, count: photos.length });
            after(() => appendHistory(userId, userMessage, intro).catch(() => {}));
            return;
          } catch (err) {
            log.error('car_photos.failed', { userId, err: (err as Error).message }); // รูปส่งไม่ได้ → ตกไปให้บอทตอบตามปกติ
          }
        }
      }

      const startTime = Date.now();

      try {
        if (shouldHandoff(userMessage)) {
          await notifyAdmin(userId, userMessage, 'ลูกค้าขอคุยกับคน / คืนเงิน / ยกเลิก / ย้ายวัน / ร้องเรียน');
          const handoffText =
            detectLanguage(userMessage) === 'thai'
              ? 'ขอแจ้งพี่แชมป์ติดต่อกลับนะครับ 🙏'
              : "I'll let Champ know and we'll get back to you shortly 🙏";
          await replyWithRetry(event.replyToken!, handoffText, 3);
          log.info('handoff.routed', { userId, latencyMs: Date.now() - startTime });
          return;
        }

        // FAQ ไม่ถูกดึงทั้งชีตมาใส่ prompt แล้ว — Gemini ค้นเฉพาะแถวที่ต้องใช้ผ่าน tool search_faq (lib/faq.ts)
        const history = await getHistory(userId);

        const rawReply = await Promise.race([
          generateReply(userMessage, '', history),
          new Promise<string>((_, reject) =>
            setTimeout(() => reject(new Error('gemini_timeout')), 18000)
          ),
        ]).catch((err) => {
          log.error('gemini.failed', { err: err.message, userId });
          // ลูกค้าได้ข้อความ "ขอเวลาเช็ค" — ต้องแจ้งแชมป์ (LINE + Telegram) ให้ตอบเอง ไม่ปล่อยให้ลูกค้าถูกทิ้งเงียบๆ
          after(() =>
            notifyAdmin(
              userId,
              userMessage,
              'บอทตอบไม่ได้ (Gemini ล้มเหลว/ช้า/ตอบว่าง) — ลูกค้าได้ข้อความ "ขอเวลาเช็ค" โปรดตอบลูกค้าเอง'
            ).catch(() => {})
          );
          return detectLanguage(userMessage) === 'thai' ? DEFAULT_REPLY : DEFAULT_REPLY_EN;
        });

        // Gemini ใส่ [HANDOFF] เมื่อหาราคาไม่ได้/เกิน 8 คน → แจ้งแชมป์ (ลูกค้าไม่เห็น marker เพราะ cleanReply ตัดออก)
        if (rawReply.includes('[HANDOFF]')) {
          await notifyAdmin(userId, userMessage, 'บอทส่งต่อ: ตอบเองไม่ได้ (ไม่มีราคา/ไม่มีใน FAQ/ต้องให้คนตัดสินใจ)');
        }

        const booking = parseBookingConfirmation(rawReply, userId);
        let finalReply = cleanReply(rawReply);

        // Gemini พิมพ์ block จองแต่ข้อมูลไม่ครบ (เช่น ไม่มีวันที่) → อ่านไม่ได้ จึงไม่มีลิงก์ชำระเงิน
        // ลบ block ที่เสียออก แล้วขอข้อมูลที่ขาดแทน ไม่ปล่อยให้ลูกค้ารอลิงก์ที่ไม่มีวันมา
        if (!booking && rawReply.includes('[BOOKING_CONFIRMED]')) {
          log.warn('booking.incomplete_block', { userId });
          finalReply = finalReply
            .replace(/\[BOOKING_CONFIRMED\][\s\S]*?(\[\/BOOKING_CONFIRMED\]|$)/g, '')
            .trim();
          finalReply = [
            finalReply,
            '',
            'รบกวนแจ้งวันที่ เวลารับ จุดรับ จุดส่ง และจำนวนคนให้ครบอีกครั้งนะครับ 🙏',
            'Please send the date, pick-up time, pick-up/drop-off places and number of passengers.',
          ].join('\n').trim();
        }

        // ก่อนออกลิงก์ชำระเงินต้องมีเบอร์โทรลูกค้า (+ หมายเลขเที่ยวบินถ้ารับจากสนามบิน) — แชมป์สั่ง 8 ต.ค. 2026
        // Gemini ไม่ขอหรือใส่ไม่ครบ → ไม่สร้างลิงก์ ขอข้อมูลที่ขาดแทน
        const missingInfo = booking ? missingBookingInfo(booking) : [];
        if (booking && missingInfo.length > 0) {
          log.warn('booking.missing_contact_info', { userId, missing: missingInfo });
          const th = detectLanguage(userMessage) === 'thai';
          const label = { name: th ? 'ชื่อ-นามสกุลผู้โดยสาร (ไว้เขียนป้ายรับ)' : 'passenger full name (for the pickup name board)', phone: th ? 'เบอร์โทรติดต่อ' : 'contact phone number', flight: th ? 'หมายเลขเที่ยวบิน' : 'flight number' } as const;
          const names = missingInfo.map((m) => label[m]);
          finalReply = finalReply
            .split('\n')
            .filter((l) => !/ลิงก์|payment link/i.test(l))
            .join('\n')
            .trim();
          finalReply = [
            finalReply,
            '',
            th ? `ก่อนยืนยันการจอง รบกวนแจ้ง${names.join(' และ ')}ด้วยนะครับ 🙏` : `Before we confirm your booking, please send us your ${names.join(' and ')}.`,
          ].join('\n').trim();
        }

        if (booking && missingInfo.length === 0) {
          booking.lang = detectLanguage(userMessage, history); // เก็บภาษาลูกค้าไว้เลือกภาษาข้อความยืนยันหลังจ่ายเงิน
          log.info('booking.confirmed', {
            userId, date: booking.date, time: booking.time,
            pickup: booking.pickup, dropoff: booking.dropoff,
            pax: booking.pax, amount: booking.amount,
          });

          let failAmount: number | undefined; // ยอดที่ลูกค้าต้องจ่าย (ใช้ในข้อความตอนลิงก์ล้ม)
          let failRef: string | undefined;
          try {
            // ราคาให้เซิร์ฟเวอร์ค้นเองจากชีต ไม่เชื่อตัวเลขที่ Gemini เขียนมาในบล็อก (เดิมไม่มีราคา = เก็บ 600)
            const priced = await lookupPrice(booking.pickup, booking.dropoff, Number(booking.pax));
            if (priced.status !== 'ok') {
              log.warn('booking.no_price', { userId, status: priced.status, pickup: booking.pickup, dropoff: booking.dropoff });
              await notifyAdmin(
                userId,
                `ลูกค้ายืนยันจองแต่หาราคาไม่ได้: ${booking.pickup} → ${booking.dropoff}, ${booking.pax} คน, ${booking.date} ${booking.time}`,
                'ลูกค้ายืนยันจองแต่ไม่มีราคาเส้นทางนี้ — ต้องยืนยันราคา'
              );
              finalReply = [finalReply, '', 'ขอให้พี่แชมป์ยืนยันราคาให้ก่อนนะครับ แล้วจะส่งลิงก์ชำระเงินให้เลยครับ 🙏'].join('\n');
            } else {
              const amount = priced.price;
              failAmount = amount;
              let paymentUrl = '';
              let footer = '';
              if (booking.payment === 'driver') {
                // ลูกค้าเลือกจ่ายเงินสดกับคนขับ (แชมป์สั่ง 9 ธ.ค. 2026) — ไม่มีลิงก์/Stripe: ลงงานเองแล้วยืนยันทันที (ไม่ throw)
                finalReply = await confirmPayToDriver(booking, amount, booking.lang ?? 'thai');
              } else if (priced.paymentLink) {
                // Stripe Payment Link ประจำเส้นทาง (ราคาถูกล็อกไว้ที่ลิงก์) — เก็บรายละเอียดจองไว้ฝั่งเรา
                // แล้วให้ webhook ค้นกลับด้วย client_reference_id
                const ref = newBookingRef();
                failRef = ref;
                await savePendingBooking({ ...booking, amount: String(amount), ref });
                paymentUrl = `${priced.paymentLink}?client_reference_id=${ref}`;
                footer = '📝 กรอกชื่อและเบอร์โทรในหน้าชำระเงินด้วยนะครับ';
                log.info('stripe.payment_link_used', { userId, ref, amount });
              } else {
                // ลิงก์ที่สร้างเอง: เก็บรายละเอียดจอง (เบอร์/เที่ยวบิน/รหัสอ้างอิง) ไว้ใน Redis ด้วย แล้วผูกกับ Stripe ผ่าน client_reference_id
                // Redis ล่ม → ยังสร้างลิงก์ได้ (ข้อมูลทั้งหมดอยู่ใน metadata ของ session)
                const ref = newBookingRef();
                failRef = ref;
                try {
                  await savePendingBooking({ ...booking, amount: String(amount), ref });
                } catch (err) {
                  log.warn('booking.pending_save_failed', { userId, ref, err: (err as Error).message });
                }
                paymentUrl = await createCheckoutSession({
                  amount, date: booking.date, time: booking.time,
                  pickup: booking.pickup, dropoff: booking.dropoff,
                  pax: booking.pax, lineUserId: userId,
                  ref, phone: booking.phone, flight: booking.flight,
                  guestName: booking.guestName, lang: booking.lang,
                });
                footer = '⏱ ลิงก์หมดอายุใน 1 ชั่วโมง';
                log.info('stripe.link_created', { userId, amount });
              }
              if (booking.payment !== 'driver') {
                finalReply = [
                  finalReply, '',
                  '💳 ชำระเงินได้ที่ลิงก์นี้เลยครับ:',
                  paymentUrl, '',
                  footer,
                  'หลังชำระแล้วจะได้รับการยืนยันทาง LINE ทันทีเลยครับ',
                ].join('\n');
              }
            }
          } catch (err) {
            log.error('stripe.link_failed', { err: (err as Error).message, userId });
            // ข้อความลูกค้า = ภาษาของลูกค้า + ข้อมูลโอนจาก env + ขอสลิป (ตัดประโยค "กำลังสร้างลิงก์…" ที่ Gemini เขียนไว้ก่อนหน้าออก ไม่ให้ขัดกัน)
            const failLang = detectLanguage(userMessage, history);
            const kept = finalReply
              .split('\n')
              .filter((l) => !/ลิงก์|payment link|generating/i.test(l))
              .join('\n')
              .trim();
            finalReply = [kept, kept ? '' : null, linkFailureCustomerText(failLang, failAmount)].filter((x) => x !== null).join('\n');
            // แจ้งแชมป์ทาง Telegram ทันที — ลูกค้ากำลังรอ (เดิมไม่มีใครรู้ว่าลิงก์ล้ม)
            try {
              await sendTelegramMessage(
                linkFailureAdminText({ lang: failLang, amount: failAmount, err: (err as Error).message, booking, ref: failRef, userId })
              );
            } catch { /* non-critical: sendTelegramMessage ไม่ throw อยู่แล้ว */ }
          }
        }

        await replyWithRetry(event.replyToken!, finalReply, 3);

        // บันทึก history หลังตอบลูกค้าเรียบร้อย — ใช้ after() เพื่อให้ทำงานจนจบ
        // ก่อน Vercel จะ freeze function (fire-and-forget เฉยๆ จะโดนตัดก่อนเขียน Redis เสร็จ)
        after(() => appendHistory(userId, userMessage, finalReply).catch(() => {}));

        log.info('reply.sent', {
          userId,
          latencyMs: Date.now() - startTime,
          replyLength: finalReply.length,
          hasBooking: !!booking,
          historyTurns: history.length / 2,
        });
      } catch (err) {
        log.error('webhook.error', { err: (err as Error).message, userId });
        try {
          await getLineClient().replyMessage(event.replyToken!, { type: 'text', text: DEFAULT_REPLY });
        } catch { /* replyToken expired */ }
      }
    })
  );

  return new Response('ok', { status: 200 });
}

async function replyWithRetry(replyToken: string, text: string, attempts: number): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      await getLineClient().replyMessage(replyToken, { type: 'text', text });
      return;
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
}
