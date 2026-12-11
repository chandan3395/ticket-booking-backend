function invalid(message) {
  throw Object.assign(new Error(message), { status: 422, code: "invalid_scenario" });
}
function object(value, keys, name) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) invalid(`Invalid ${name} fields`);
}
function integer(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) invalid(`${name} must be an integer from ${min} to ${max}`);
}
function validateConfig(config) {
  object(config, ["schemaVersion","fixture","payment","users","seatSelection","arrivals","execution","retry","releasePendingHolds","seed"], "scenario");
  if (![1,2].includes(config.schemaVersion)) invalid("Unsupported schemaVersion");
  if (config.schemaVersion === 1 && Object.keys(config).some(k => !["schemaVersion","fixture","payment"].includes(k))) invalid("Version 1 supports only fixture and payment");
  object(config.fixture, ["capacity","pricePaise"], "fixture");
  integer(config.fixture.capacity,1,1000,"capacity");
  integer(config.fixture.pricePaise,1,2147483647,"pricePaise");
  object(config.payment, config.schemaVersion === 1 ? ["outcome"] : ["enabled","outcome","experiments"], "payment");
  let experiments;
  if(config.payment.experiments!==undefined) {
    try {experiments=require('./paymentExperiments').validate(config.payment.experiments);} catch(error){invalid(error.message);}
  }
  if (!["SUCCESS","FAILURE"].includes(config.payment.outcome)) invalid("Outcome must be SUCCESS or FAILURE");
  if (config.schemaVersion === 1) return config;
  const users = {count:1,requestsPerUser:1,...config.users};
  const arrivals = {mode:"simultaneous",batchSize:10,batchDelayMs:100,intervalMs:100,windowMs:1000,...config.arrivals};
  const execution = {maxConcurrentRequests:5,perUserRequestDelayMs:0,requestTimeoutMs:3000,maxDurationMs:60000,drainTimeoutMs:2000,...config.execution};
  const retry = {onConflict:false,maxRetries:0,intervalMs:100,...config.retry};
  for (const [name, value, keys] of [
    ["users",config.users,["count","requestsPerUser"]],
    ["arrivals",config.arrivals,["mode","batchSize","batchDelayMs","intervalMs","windowMs"]],
    ["execution",config.execution,Object.keys(execution)],
    ["retry",config.retry,["onConflict","maxRetries","intervalMs"]],
  ]) if (value !== undefined) object(value, keys, name);
  // Explicit execution keys: unknown settings must never be silently accepted.
  object(execution,["maxConcurrentRequests","perUserRequestDelayMs","requestTimeoutMs","maxDurationMs","drainTimeoutMs"],"execution");
  integer(users.count,1,1000,"users.count"); integer(users.requestsPerUser,1,100,"requestsPerUser");
  integer(execution.maxConcurrentRequests,1,100,"maxConcurrentRequests");
  integer(execution.perUserRequestDelayMs,0,60000,"perUserRequestDelayMs");
  integer(execution.requestTimeoutMs,10,30000,"requestTimeoutMs");
  integer(execution.maxDurationMs,50,600000,"maxDurationMs");
  integer(execution.drainTimeoutMs,0,120000,"drainTimeoutMs");
  integer(arrivals.batchSize,1,1000,"batchSize");
  for (const name of ["batchDelayMs","intervalMs","windowMs"]) integer(arrivals[name],0,600000,name);
  integer(retry.maxRetries,0,10,"maxRetries"); integer(retry.intervalMs,0,60000,"retry.intervalMs");
  if (typeof retry.onConflict !== "boolean") invalid("onConflict must be boolean");
  if (!["simultaneous","batch","staggered","randomized"].includes(arrivals.mode)) invalid("Invalid arrival mode");
  const seatSelection=config.seatSelection || "same";
  if (!["same","random","sequential","distributed"].includes(seatSelection)) invalid("Invalid seat selection");
  const enabled=config.payment.enabled ?? true, releasePendingHolds=config.releasePendingHolds ?? false;
  if (typeof enabled !== "boolean" || typeof releasePendingHolds !== "boolean") invalid("enabled/releasePendingHolds must be boolean");
  const seed=config.seed ?? "simulation-v1";
  if (typeof seed !== "string" || !seed || seed.length>100) invalid("seed must contain 1–100 characters");
  const extra=experiments?4+((experiments.competingAttempts?3:experiments.eventOrder==='single'?1:2)*(1+(1+experiments.duplicateDeliveries)*(1+experiments.deliveryRetries))):0;
  const budget=5+users.count*users.requestsPerUser*((enabled?7+extra:2)+(releasePendingHolds?2:0)+retry.maxRetries);
  if (budget>10000) invalid("Scenario exceeds the 10000 HTTP request budget");
  return {...config,users,arrivals,execution,retry,seatSelection,seed,releasePendingHolds,payment:{...config.payment,enabled,...(experiments?{experiments}:{})}};
}
function executionConfig(saved) {
  validateConfig(saved);
  return validateConfig({...saved,schemaVersion:2});
}
module.exports={validateConfig,executionConfig};
