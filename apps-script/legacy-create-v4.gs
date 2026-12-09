// ============================================================
// handleLegacyCreate_ เวอร์ชัน v4 — วางแทนฟังก์ชัน handleLegacyCreate_ เดิมใน Apps Script (script.google.com)
// แล้ว Deploy → Manage deployments → Edit → New version (URL เดิม ไม่ต้องเปลี่ยน env)
//
// ต่างจาก v3 อย่างเดียว (9 ธ.ค. 2026): รับ payment='driver' (ลูกค้าเลือกจ่ายเงินสดกับคนขับ) แล้วเขียนใน description ว่า
// "ยังไม่ชำระ — เก็บเงินสดจากลูกค้า X บาท ตอนรับ" แทนข้อความ "ชำระเงินแล้ว" (ไม่มี payment = ข้อความเดิมทุกตัวอักษร)
// **ต้อง deploy v4 ก่อนเปิดใช้บอทเวอร์ชันที่มีตัวเลือกจ่ายกับคนขับ** ไม่งั้นปฏิทินจะเขียนว่าชำระแล้วทั้งที่ยังไม่ได้รับเงิน
//
// (ประวัติ v3, 8 ต.ค. 2026): รับฟิลด์ flight (หมายเลขเที่ยวบิน ที่บอทขอจากลูกค้าก่อนจ่ายเงินเมื่อรับจากสนามบิน)
// แล้วเขียนบรรทัด "Flight No: ..." ต่อท้าย "Booking No:" ใน description (ไม่มีเที่ยวบิน = ไม่มีบรรทัดนี้)
// ชื่อ event / รูปแบบ description เดิม / สี / ระยะเวลา ไม่เปลี่ยน — make-bill และระบบคนขับอ่านเหมือนเดิม
// ============================================================
function handleLegacyCreate_(data) {
  try {
    var date = data.date;
    var time = data.time;
    var pickup = data.pickup;
    var dropoff = data.dropoff;
    var pax = data.pax || '1';
    var userId = data.userId || 'LINE User';

    var parts = date.split('/');
    var timeParts = time.split(':');
    var day = parseInt(parts[0]);
    var month = parseInt(parts[1]) - 1;
    var year = parseInt(parts[2]);
    var hour = parseInt(timeParts[0]);
    var minute = parseInt(timeParts[1] || '0');

    var startTime = new Date(year, month, day, hour, minute);
    var endTime = new Date(startTime.getTime() + 90 * 60 * 1000);

    var ref = data.bookingRef || 'LINE';
    var guest = data.guestName || 'ลูกค้า LINE';
    var phone = data.phone || '';
    var flight = data.flight || '';
    var payDriver = data.payment === 'driver';
    var amountTxt = data.amount ? String(data.amount).replace(/\B(?=(\d{3})+(?!\d))/g, ',') : '';
    var hhmm = ('0' + hour).slice(-2) + ':' + ('0' + minute).slice(-2);

    var title = [ref, guest, pickup + '→' + dropoff, pax + ' Pax', hhmm, phone]
      .filter(function (x) { return x !== ''; })
      .join(' | ');

    var lines = [
      'Guest: ' + guest,
      'From: ' + pickup,
      'To: ' + dropoff,
      'Pax: ' + pax,
      'Contact: ' + (phone || 'LINE User ' + userId),
      'Boat/Flight time: ' + hhmm,
      'Booking No: ' + ref,
      (flight ? 'Flight No: ' + flight : ''),
      '',
      payDriver
        ? 'จองผ่าน LINE Bot อัตโนมัติ (ยังไม่ชำระ — คนขับเก็บเงินสดจากลูกค้า' + (amountTxt ? ' ' + amountTxt + ' บาท' : '') + ' ตอนรับ)'
        : 'จองผ่าน LINE Bot อัตโนมัติ (ชำระเงินแล้ว)'
    ];
    // จ่ายกับคนขับ: เพิ่มบรรทัด Payment ก่อนบรรทัดว่างท้าย (ไม่จ่ายกับคนขับ = description เหมือน v3 ทุกตัวอักษร)
    if (payDriver) lines.splice(lines.length - 2, 0, 'Payment: CASH TO DRIVER' + (amountTxt ? ' ' + amountTxt + ' THB' : ''));
    var description = lines.join('\n');

    var calendar = CalendarApp.getCalendarById(CALENDAR_ID);
    var event = calendar.createEvent(title, startTime, endTime, {
      description: description,
      color: CalendarApp.EventColor.ORANGE
    });

    Logger.log('Event created: ' + event.getId());

    return ContentService
      .createTextOutput(JSON.stringify({ success: true, eventId: event.getId() }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    Logger.log('Error: ' + err.message);
    return ContentService
      .createTextOutput(JSON.stringify({ success: false, error: err.message }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
