const crypto = require('node:crypto');
const pool = require('../src/db');
const payments = require('../src/services/paymentService');
const provider = require('../src/services/mockProviderStore');

describe('Payment-backed booking confirmation', () => {
  let eventId, seatId, bookingId, notification;
  beforeEach(async () => {
    process.env.MOCK_PAYMENT_WEBHOOK_SECRET = 'confirmation-test-signing-secret';
    eventId = (await pool.query("INSERT INTO events(name,venue,starts_at,capacity) VALUES('Confirmation audit','Test',now()+interval '1 day',1) RETURNING id")).rows[0].id;
    seatId = (await pool.query("INSERT INTO seats(event_id,seat_number,status,hold_expires_at) VALUES($1,'S1','HELD',now()+interval '5 minutes') RETURNING id",[eventId])).rows[0].id;
    bookingId = (await pool.query("INSERT INTO bookings(seat_id,user_email,hold_expires_at) SELECT id,'test@example.test',hold_expires_at FROM seats WHERE id=$1 RETURNING id",[seatId])).rows[0].id;
  });
  async function prepare() {
    const created=await payments.createPaymentIntent({bookingId,idempotencyKey:crypto.randomUUID()});
    expect(created.outcome).toBe('created');
    notification=await provider.createOutcomeEvent({orderId:created.payment.provider_order_id,outcome:'SUCCESS',secret:process.env.MOCK_PAYMENT_WEBHOOK_SECRET});
  }
  afterEach(async () => {
    await pool.query('DELETE FROM payment_webhook_events WHERE payment_id IN(SELECT id FROM payments WHERE booking_id=$1)',[bookingId]);
    await pool.query('DELETE FROM mock_provider_events WHERE order_id IN(SELECT provider_order_id FROM payments WHERE booking_id=$1)',[bookingId]);
    await pool.query('DELETE FROM mock_provider_orders WHERE id IN(SELECT provider_order_id FROM payments WHERE booking_id=$1)',[bookingId]);
    await pool.query('DELETE FROM payments WHERE booking_id=$1',[bookingId]);
    await pool.query('DELETE FROM bookings WHERE id=$1',[bookingId]);
    await pool.query('DELETE FROM events WHERE id=$1',[eventId]);
    delete process.env.MOCK_PAYMENT_WEBHOOK_SECRET;
  });
  test('confirms a valid booking and books its seat only after a verified event',async()=>{
    await prepare();
    expect((await pool.query('SELECT status FROM bookings WHERE id=$1',[bookingId])).rows[0].status).toBe('PENDING');
    expect((await payments.receivePaymentEvent(notification)).outcome).toBe('confirmed');
    expect((await pool.query('SELECT status,hold_expires_at FROM seats WHERE id=$1',[seatId])).rows[0]).toEqual({status:'BOOKED',hold_expires_at:null});
  });
  test('expired capture requires refund and releases the expired hold',async()=>{
    await prepare();
    await pool.query("UPDATE seats SET hold_expires_at=now()-interval '1 minute' WHERE id=$1",[seatId]);
    await pool.query("UPDATE bookings SET hold_expires_at=now()-interval '1 minute' WHERE id=$1",[bookingId]);
    expect((await payments.receivePaymentEvent(notification)).outcome).toBe('refund_required');
    expect((await pool.query('SELECT status FROM bookings WHERE id=$1',[bookingId])).rows[0].status).toBe('EXPIRED');
    expect((await pool.query('SELECT status FROM seats WHERE id=$1',[seatId])).rows[0].status).toBe('AVAILABLE');
  });
  test('does not confirm the same event twice',async()=>{
    await prepare();expect((await payments.receivePaymentEvent(notification)).outcome).toBe('confirmed');
    expect((await payments.receivePaymentEvent(notification)).outcome).toBe('duplicate_event');
  });
  test('returns booking_not_found for a nonexistent booking',async()=>{
    expect((await payments.createPaymentIntent({bookingId:2147483647,idempotencyKey:crypto.randomUUID()})).outcome).toBe('booking_not_found');
  });
  test('allows only one concurrent verified confirmation',async()=>{
    await prepare();const results=await Promise.all([payments.receivePaymentEvent(notification),payments.receivePaymentEvent(notification)]);
    expect(results.map(r=>r.outcome).sort()).toEqual(['confirmed','duplicate_event']);
  });
  test('exports no payment-free booking confirmation bypass',()=>{
    expect(require('../src/services/bookingService').confirmBooking).toBeUndefined();
    expect(require('../src/services/bookingService').confirmBookingTransaction).toBeUndefined();
  });
});
