const crypto=require('node:crypto');
const {verifySimulationToken}=require('../services/mockPaymentProvider');
function createOperatorSessions() {
  const sessions=new Map(),attempts=new Map(),cookieName='simulation_operator';
  function trusted(req) {return new Set([`http://127.0.0.1:${req.socket.localPort}`,`http://localhost:${req.socket.localPort}`,
    process.env.SIMULATION_UI_ORIGIN||process.env.RENDER_EXTERNAL_URL||'http://127.0.0.1:5173']).has(req.get('origin'));}
  function lookup(req) {
    for(const [id,s] of sessions) if(s.expires<Date.now()) sessions.delete(id);
    const token=(req.get('cookie')||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(`${cookieName}=`))?.slice(cookieName.length+1);
    const session=token&&sessions.get(token);return session?{token,...session}:null;
  }
  function authenticate(req,res,next) {
    const operator=lookup(req);
    if(!operator) return res.status(401).json({error:'Operator sign-in required'});
    if(req.get('sec-fetch-site')==='cross-site') return res.status(403).json({error:'Cross-site access refused'});
    if(!['GET','HEAD'].includes(req.method)&&(!trusted(req)||!verifySimulationToken(req.get('x-csrf-token'),operator.csrf))) return res.status(403).json({error:'Invalid origin or CSRF token'});
    req.operator=operator;next();
  }
  function routes() {
    const router=require('express').Router();
    router.use((req,res,next)=>{require('./runService').assertEnabled();res.set('Cache-Control','no-store');next();});
    router.post('/',(req,res)=>{
      if(!trusted(req)) return res.status(403).json({error:'Untrusted dashboard origin'});
      const password=process.env.SIMULATION_OPERATOR_PASSWORD;
      if(!password||password.length<16||password.startsWith('replace_')) return res.status(503).json({error:'Configure SIMULATION_OPERATOR_PASSWORD (at least 16 characters) on the backend'});
      const key=req.socket.remoteAddress,now=Date.now();
      for(const [ip,value] of attempts) if(value.until<now) attempts.delete(ip);
      if(attempts.size>=1000&&!attempts.has(key)) return res.status(429).json({error:'Sign-in temporarily limited'});
      const attempt=attempts.get(key)||{count:0,until:now+60000};attempt.count++;attempts.set(key,attempt);
      if(attempt.count>10) return res.status(429).json({error:'Too many sign-in attempts; retry in one minute'});
      if(!verifySimulationToken(req.body?.password,password)) return res.status(401).json({error:'Invalid operator password'});
      attempts.delete(key);const old=lookup(req);if(old)sessions.delete(old.token);
      if(sessions.size>=100) return res.status(429).json({error:'Operator session limit reached'});
      const token=crypto.randomBytes(32).toString('hex'),csrf=crypto.randomBytes(32).toString('hex');
      sessions.set(token,{csrf,expires:now+28800000,runs:new Map()});
      res.set('Set-Cookie',`${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`);
      res.json({authenticated:true,csrfToken:csrf,environment:'simulation'});
    });
    router.get('/',(req,res)=>{const s=lookup(req);res.json(s?{authenticated:true,csrfToken:s.csrf,environment:'simulation'}:{authenticated:false});});
    router.delete('/',authenticate,(req,res)=>{sessions.delete(req.operator.token);res.set('Set-Cookie',`${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);res.json({authenticated:false});});
    return router;
  }
  return {authenticate,routes,isActive:token=>!!sessions.get(token)&&sessions.get(token).expires>Date.now()};
}
module.exports={createOperatorSessions};
