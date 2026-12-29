const pool=require('../../src/db');
async function cleanup(runs,scenarios){
  if(pool.runtime.database!=='ticket_booking_test')throw new Error('Test fixture cleanup requires ticket_booking_test');
  const client=await pool.connect();try{await client.query('BEGIN');await client.query('ALTER TABLE simulation_verifications DISABLE TRIGGER immutable_verification_report');
    await client.query('ALTER TABLE simulation_reports DISABLE TRIGGER immutable_export_report');
    await client.query('DELETE FROM simulation_reports WHERE run_ids && $1::uuid[]',[runs]);
    await client.query('ALTER TABLE simulation_reports ENABLE TRIGGER immutable_export_report');
    for(const id of runs){
      await client.query('DELETE FROM simulation_verifications WHERE run_id=$1',[id]);
      await client.query(`DELETE FROM payment_webhook_events WHERE payment_id IN (SELECT p.id FROM payments p JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)`,[id]);
      await client.query('DELETE FROM mock_provider_events WHERE order_id IN (SELECT id FROM mock_provider_orders WHERE run_id=$1)',[id]);
      await client.query('DELETE FROM mock_provider_orders WHERE run_id=$1',[id]);
      await client.query('DELETE FROM payments WHERE booking_id IN (SELECT b.id FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)',[id]);
      await client.query('DELETE FROM bookings WHERE seat_id IN (SELECT s.id FROM seats s JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)',[id]);
      await client.query('DELETE FROM events WHERE simulation_run_id=$1',[id]);await client.query('DELETE FROM domain_event_outbox WHERE run_id=$1',[id]);await client.query('DELETE FROM simulation_runs WHERE id=$1',[id]);
    }
    for(const id of scenarios)await client.query('DELETE FROM simulation_scenarios WHERE id=$1',[id]);
    await client.query('ALTER TABLE simulation_verifications ENABLE TRIGGER immutable_verification_report');await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}
module.exports={cleanup};
