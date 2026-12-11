import {describe,it,expect} from 'vitest';
import {defaults,normalize,budget,validateScenario} from './scenarioModel';
describe('Scenario configuration validation',()=>{
  it('accepts supported defaults and estimates actual HTTP budget',()=>{expect(validateScenario('Test',defaults)).toEqual({});expect(budget(defaults)).toBe(173);});
  it('rejects missing names and out-of-range concurrency',()=>{const c=structuredClone(defaults);c.execution.maxConcurrentRequests=101;expect(validateScenario('',c)).toHaveProperty('name');expect(validateScenario('Test',c)).toHaveProperty('execution.maxConcurrentRequests');});
  it('rejects over-budget workloads',()=>{const c=structuredClone(defaults);c.users.count=1000;c.users.requestsPerUser=100;expect(validateScenario('Test',c)).toHaveProperty('budget');});
  it('rejects invalid seed and non-integer prices',()=>{const c=structuredClone(defaults);c.seed='';c.fixture.pricePaise=10.5;expect(validateScenario('Test',c)).toHaveProperty('seed');expect(validateScenario('Test',c)).toHaveProperty('fixture.pricePaise');});
  it('normalizes legacy scenarios using backend defaults without changing original',()=>{const c={schemaVersion:1 as const,fixture:{capacity:1,pricePaise:10000},payment:{outcome:'FAILURE' as const}};expect(normalize(c).payment).toEqual({enabled:true,outcome:'FAILURE'});expect(normalize(c).users.count).toBe(1);expect(normalize(c).seatSelection).toBe('same');expect(normalize(c).execution.maxConcurrentRequests).toBe(5);expect(c.schemaVersion).toBe(1);});
  it.each(['same','random','sequential','distributed'] as const)('accepts %s selection',seatSelection=>expect(validateScenario('Test',{...defaults,seatSelection})).toEqual({}));
});
