import { buddyAllocator } from './buddy-allocator.js';
import { bufferPool } from './buffer-pool.js';
import { consumerGroup } from './consumer-group.js';
import { controlPlaneLabs } from './control-plane.js';
import { dataLabs } from './data.js';
import { diskElevator } from './disk-elevator.js';
import { lsmTree } from './lsm-tree.js';
import { operationsLabs } from './operations.js';
import { recoveryLabs } from './recovery.js';
import { streamLabs } from './streams.js';
import { trafficLabs } from './traffic.js';
import { transactionalOutbox } from './transactional-outbox.js';
import { circuitBreaker } from './circuit-breaker.js';
import { replicatedLog } from './replicated-log.js';
import { apiGateway } from './api-gateway.js';
import type { Lab } from './model.js';

export const labs: Lab[] = [
  ...streamLabs, ...dataLabs, ...operationsLabs, ...recoveryLabs, ...trafficLabs, ...controlPlaneLabs,
  lsmTree, bufferPool, transactionalOutbox, consumerGroup, buddyAllocator, diskElevator, circuitBreaker, replicatedLog, apiGateway,
];
