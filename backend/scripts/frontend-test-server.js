// Test-only entry point. Never used by normal or simulation startup scripts.
require('dotenv').config({path:require('node:path').join(require('../src/config/paths').projectRoot,'.env.test'),override:true,quiet:true});
process.env.NODE_ENV='test';process.env.APP_PROFILE='test';
if(process.env.PGDATABASE!=='ticket_booking_test')throw new Error('Browser tests require ticket_booking_test');
process.env.SIMULATION_OPERATOR_PASSWORD='frontend-test-operator-password';
process.env.SIMULATION_CONTROL_TOKEN='frontend-test-control';
process.env.MOCK_PAYMENT_SIMULATION_ENABLED='true';process.env.MOCK_PAYMENT_SIMULATION_TOKEN='frontend-test-provider';process.env.MOCK_PAYMENT_WEBHOOK_SECRET='frontend-test-signature';
const pool=require('../src/db'),app=require('../src/server').createApp({simulation:true});
let server;
pool.verifyDatabase().then(()=>{server=app.listen(3187,'127.0.0.1',()=>console.log('Frontend integration server ready'));}).catch(()=>{process.exitCode=1;});
async function close(){await app.locals.simulationEngine.shutdown();await app.locals.eventStream.shutdown();server.closeIdleConnections();server.close(async()=>{await pool.end();process.exit(0);});}
process.on('SIGTERM',close);process.on('SIGINT',close);
