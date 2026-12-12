export type RunStatus='CREATED'|'PREPARING'|'RUNNING'|'STOPPING'|'STOPPED'|'INTERRUPTED'|'FAILED'|'COMPLETED';
export type Verdict='PASS'|'FAIL'|'WARNING';
export interface PaymentExperiments {successProbability:number|null;providerDelayMs:number;providerMode:'normal'|'timeout'|'accepted_response_lost';providerTimeoutMs:number;outcomeDelayMs:number;webhookDelayMs:number;duplicateDeliveries:number;eventOrder:'single'|'failure_then_success'|'success_then_failure';invalidSignature:boolean;temporaryFailures:number;deliveryRetries:number;deliveryIntervalMs:number;deliveryTimeoutMs:number;acknowledgementDelayMs:number;holdTtlMs:number;bookingAction:'none'|'cancel'|'expire';cancelAfterMs:number;competingAttempts:boolean;recoverAmbiguous:boolean}
export interface Config {
  schemaVersion:1|2;fixture:{capacity:number;pricePaise:number};payment:{enabled?:boolean;outcome:'SUCCESS'|'FAILURE';experiments?:PaymentExperiments};
  users?:{count:number;requestsPerUser:number};seatSelection?:'same'|'random'|'sequential'|'distributed';
  arrivals?:{mode:'simultaneous'|'batch'|'staggered'|'randomized';batchSize:number;batchDelayMs:number;intervalMs:number;windowMs:number};
  execution?:{maxConcurrentRequests:number;perUserRequestDelayMs:number;requestTimeoutMs:number;maxDurationMs:number;drainTimeoutMs:number};
  retry?:{onConflict:boolean;maxRetries:number;intervalMs:number};releasePendingHolds?:boolean;seed?:string;
}
export interface Scenario {id:string;name:string;description:string;category:string;config:Config;created_at:string}
export interface Run {id:string;scenario_id:string;scenario_name?:string;status:RunStatus;created_at:string;started_at:string|null;finished_at:string|null;config_snapshot:Config;execution_config:Config|null;finish_reason:string|null;user_count?:number;confirmed_bookings?:number;verification_status?:string|null}
export interface Page<T> {items:T[];nextCursor:number|null}
export interface OffsetPage<T> {items:T[];total:number;limit:number;offset:number}
export interface Progress {id:string;status:RunStatus;started_at:string|null;finished_at:string|null;observed_at:string;configured_users:number;
  users:{total:number;completed:number;failed:number;interrupted:number;running:number;scheduled:number};
  requests:{dispatched:number;completed:number;successful:number;failed:number;unresolved:number};
  bookings:{total:number;confirmed:number;pending:number;cancelled:number;expired:number};payments?:Record<string,number>}
export interface VirtualUser {id:string;ordinal:number;status:string;selected_seat_id:number|null;booking_id:number|null;payment_id:number|null;final_result:string|null;failure_reason:string|null;request_count:number;retry_count:number;current_activity:string|null;results:Record<string,unknown>[]}
export interface RequestTrace {id:string;user_id:string|null;sequence:number;journey:number|null;method:string;endpoint:string;status:string;http_status:number|null;retry_count:number;dispatched_at:string|null;completed_at:string|null;failure_reason:string|null;booking_id:number|null;payment_id:number|null;response_summary:Record<string,unknown>}
export interface Seat {id:number;seat_number:string;status:'AVAILABLE'|'HELD'|'BOOKED';hold_expires_at:string|null}
export interface DomainEvent {id:string;run_id:string;stream_position:string;event_id:string;type:string;source:string;entity_type:string;entity_id:string;user_id:string|null;request_attempt_id:string|null;occurred_at:string;old_status:string|null;new_status:string|null;payload:Record<string,unknown>|null}
export interface Check {check_id:string;name:string;status:Verdict;explanation:string;relevant_ids:Record<string,unknown>;evidence:Record<string,unknown>[];verified_at:string}
export interface Summary {experiments?:Record<string,number>;total_virtual_users:number;completed_users:number;failed_users:number;interrupted_users:number;total_http_requests:number;successful_http_requests:number;failed_http_requests:number;unresolved_http_requests:number;retry_count:number;confirmed_bookings:number;failed_bookings:number;expired_bookings:number;cancelled_bookings:number;pending_bookings:number;successful_payments:number;failed_payments:number;pending_or_unresolved_payments:number;refund_required_payments:number;response_time_ms:{samples:number;min:number|null;max:number|null;mean:number|null;p50:number|null;p95:number|null;p99:number|null};correctness_check_totals:Record<Verdict,number>;execution:{status:RunStatus;success:boolean};business:{confirmed_bookings:number;confirmed_journeys:number;total_journeys:number};correctness:{status:Verdict;success:boolean};overall_outcome:string}
export interface Report {id:string;run_id:string;snapshot_at:string;created_at:string;verifier_version:number;summary:Summary;checks?:Check[];evidence?:Record<string,unknown>}
export interface Overview {totals:{total:number;completed:number;failed:number;active:number};scenarios:Scenario[];runs:Run[];findings:{run_id:string;verification_id:string;created_at:string;check:Check}[]}
export interface Session {authenticated:boolean;csrfToken?:string;environment?:string}
export interface Capabilities {schemaVersion:number;engine:boolean;verification:boolean;sse:boolean;frontend:boolean}
export interface Metric {value:number|string|null;unit:string;reason:string|null;samples?:number}
export interface ComparisonRun {run_id:string;scenario_id:string;scenario_name:string;status:RunStatus;created_at:string;snapshot_at:string;verification_id:string|null;verifier_version:number|null;configuration:Config;metrics:Record<string,Metric>;failure_categories:Record<string,number>;checks:(Check&{evidence_total:number})[];timeline:{id:string;type:string;entity_type:string;entity_id:string;old_status:string|null;new_status:string|null;occurred_at:string}[];timeline_total:number;limitations:string[]}
export interface Comparison {schema_version:number;generated_at:string;runs:ComparisonRun[];definitions:{key:string;group:string;label:string;unit:string}[];configuration_differences:{key:string;values:unknown[]}[];warnings:string[]}
export interface ExportReport {id:string;created_at?:string;document:Comparison}
export interface RunSelection {run_id:string;verification_id?:string|null}
