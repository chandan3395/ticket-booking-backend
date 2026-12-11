import {render,screen,fireEvent} from '@testing-library/react';
import {it,expect,vi} from 'vitest';
import {PaymentExperiments,experimentDefaults,experimentErrors} from './PaymentExperiments';
import {EventTimeline} from '../components/EventTimeline';
import {ReportView} from './Results';
import {report} from '../test/fixtures';
import type {DomainEvent} from '../api/contracts';
it('enables actual experiment configuration and changes probabilities',()=>{
  const change=vi.fn();const {rerender}=render(<PaymentExperiments onChange={change}/>);
  fireEvent.click(screen.getByLabelText('Enable advanced payment experiments'));expect(change).toHaveBeenCalledWith(experimentDefaults);
  rerender(<PaymentExperiments value={{...experimentDefaults,successProbability:0.7}} onChange={change}/>);
  expect(screen.getByLabelText(/Failure probability/)).toHaveValue(0.3);
  fireEvent.change(screen.getByLabelText('Success probability (0–1)'),{target:{value:'0.2'}});expect(change.mock.lastCall?.[0].successProbability).toBe(0.2);
});
it('validates bounds and incompatible competing modes',()=>{
  expect(experimentErrors({...experimentDefaults,deliveryRetries:6,providerDelayMs:10001,successProbability:2})).toHaveProperty('deliveryRetries');
  expect(experimentErrors({...experimentDefaults,competingAttempts:true,providerMode:'timeout'})).toHaveProperty('competingAttempts');
  expect(experimentErrors(experimentDefaults)).toEqual({});
});
it('filters actual delivery and recovery events without invented activity',()=>{
  const event:DomainEvent={id:'1',run_id:'run',request_attempt_id:null,old_status:null,new_status:null,event_id:'run:1',stream_position:'1',type:'WEBHOOK_DELIVERY_FAILED',occurred_at:new Date().toISOString(),source:'engine',entity_type:'simulation_user',entity_id:'u',payload:{http_status:503},user_id:'u'};
  render(<EventTimeline events={[event,{...event,event_id:'run:2',type:'PAYMENT_RECOVERY_OBSERVED'},{...event,event_id:'run:3',type:'USER_STARTED'}]}/>);
  fireEvent.change(screen.getByLabelText('Event type filter'),{target:{value:'Experiments'}});
  expect(screen.getByText('WEBHOOK DELIVERY FAILED')).toBeInTheDocument();expect(screen.getByText('PAYMENT RECOVERY OBSERVED')).toBeInTheDocument();expect(screen.queryByText('USER STARTED')).not.toBeInTheDocument();
});
it('renders archived experiment metrics separately from correctness',()=>{
  render(<ReportView report={{...report,summary:{...report.summary,experiments:{delivery_retries:2,duplicate_acknowledgements:1}}}}/>);
  expect(screen.getByText('delivery retries')).toBeInTheDocument();expect(screen.getByText('duplicate acknowledgements')).toBeInTheDocument();expect(screen.getByText('INCONCLUSIVE')).toBeInTheDocument();
});
